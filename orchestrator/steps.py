"""Step handlers. Each run state with work is one step; agent steps run in a fresh
OpenSandbox sandbox that is destroyed when the step ends."""
from __future__ import annotations

import io
import json
import logging
import os
import tarfile
import time
from dataclasses import dataclass

import jsonschema

from adapters.github import GitHub, GitHubIntake
from adapters.notify import Notifier
from orchestrator import db, gitops, tamper
from orchestrator.config import DATA_DIR, STATE_AGENT, Config
from orchestrator.redact import Redactor
from orchestrator.superplane import SuperPlane
from orchestrator import claude
from orchestrator.opensandbox import SANDBOX_HOME, OpenSandbox, SandboxError

log = logging.getLogger("factory.steps")

class StepFailure(RuntimeError):
    """The step could not produce a valid result (infrastructure or invalid output)."""


class Superseded(RuntimeError):
    """The run moved on while this step ran; drop its effects."""


@dataclass
class Ctx:
    cfg: Config
    gh: GitHub
    intake: GitHubIntake
    sandboxes: OpenSandbox
    redactor: Redactor
    notifier: Notifier
    superplane: SuperPlane


def run_dir(run_id: str, *parts: str) -> str:
    p = os.path.join(DATA_DIR, "runs", run_id, *parts)
    os.makedirs(os.path.dirname(p) if parts and "." in parts[-1] else p, exist_ok=True)
    return p


def ensure_current(step: dict) -> None:
    run = db.get_run(step["run_id"])
    if run["state_seq"] != step["state_seq"] or run["state"] != step["state"]:
        raise Superseded(f"run {run['id']} moved to {run['state']}")


def workspace(ctx: Ctx, run: dict) -> gitops.Workspace:
    t = run["ticket"]
    return gitops.Workspace(run["id"], ctx.cfg.target_repo, ctx.cfg.base_branch,
                            gitops.issue_branch(t["number"], t["title"]), ctx.cfg.protected_paths)


def deliverable(run: dict) -> dict:
    """The foreman's restated deliverable: the latest accepted TRIAGE outcome."""
    for s in reversed(db.steps_for_run(run["id"])):
        if s["state"] == "TRIAGE" and s["status"] == "succeeded" and (s["outcome"] or {}).get("decision") == "accept":
            return {"deliverable": s["outcome"]["deliverable"], "verification": s["outcome"]["verification"]}
    return {}


def _tar(entries: dict[str, bytes], dirs: dict[str, str]) -> bytes:
    """Build the sandbox input tarball. entries: path -> bytes; dirs: arcname -> local dir."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for arc, local in dirs.items():
            tar.add(local, arcname=arc)
        for arc, data in entries.items():
            info = tarfile.TarInfo(arc)
            info.size = len(data)
            info.mode = 0o644
            info.mtime = int(time.time())
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


class AgentSandbox:
    """One fresh sandbox for one agent step. Use as a context manager."""

    def __init__(self, ctx: Ctx, run: dict, step: dict):
        self.ctx, self.run, self.step = ctx, run, step
        self.sid: str | None = None
        self.agent = ctx.cfg.agent_for_state(step["state"])
        self.spec = ctx.cfg.runner(self.agent.runner)
        self.uid, self.gid = ctx.cfg.sandbox_user

    def __enter__(self) -> "AgentSandbox":
        sb = self.spec
        self.sid = self.ctx.sandboxes.create(
            image=sb["image"], env={}, uid=self.uid, gid=self.gid, home=SANDBOX_HOME,
            metadata={"factory": "1", "factory-run": self.run["id"], "factory-step": self.step["id"]},
            egress_allow=sb["egress"], cpu=sb["cpu"], memory=sb["memory"],
            timeout_s=self.ctx.cfg.timeout_s(self.step["state"]) + 600,
        )
        db.update_step(self.step["id"], sandbox_id=self.sid)
        return self

    def __exit__(self, *exc) -> None:
        if self.sid:
            self.ctx.sandboxes.delete(self.sid)

    def sh(self, command: str, envs: dict | None = None, timeout_s: int = 600):
        return self.ctx.sandboxes.run(self.sid, command, uid=self.uid, gid=self.gid, envs=envs, timeout_s=timeout_s)

    def load_inputs(self, ws: gitops.Workspace | None, inputs: dict[str, object]) -> None:
        entries = {f"workspace/.factory/{k}": json.dumps(v, indent=2).encode() for k, v in inputs.items()}
        # Repo-wide skills, then the agent's own skills (agents/<name>/skills), as Claude Code skills.
        skills = SANDBOX_HOME.lstrip("/") + "/.claude/skills"
        dirs = {"workspace/schemas": os.path.join(self.ctx.cfg.core_dir, "schemas"),
                skills: self.ctx.cfg.definition_path("skills")}
        if os.path.isdir(self.agent.skills_dir):
            for name in sorted(os.listdir(self.agent.skills_dir)):
                dirs[f"{skills}/{name}"] = os.path.join(self.agent.skills_dir, name)
        if ws is not None:
            dirs["workspace/repo"] = ws.path
        # execd writes the upload as root; /workspace belongs to the sandbox user and is not
        # sticky (unlike /tmp), so that user can remove the archive after extracting it.
        self.ctx.sandboxes.upload(self.sid, "/workspace/.factory-input.tgz", _tar(entries, dirs))
        r = self.sh("tar -xzf /workspace/.factory-input.tgz -C / --no-same-owner && rm -f /workspace/.factory-input.tgz && "
                    "mkdir -p /workspace/.factory/evidence && git config --global --add safe.directory '*'")
        if r.exit_code != 0:
            raise StepFailure(f"could not load inputs into sandbox: {r.stderr[-400:]}")
        for cmd in self.spec["setup"]:  # runners/<name>.yaml setupCommands
            r = self.sh(f"cd /workspace/repo 2>/dev/null || cd /workspace; {cmd}", timeout_s=900)
            if r.exit_code != 0:
                raise StepFailure(f"runner {self.agent.runner} setup command failed ({r.exit_code}): {r.stderr[-400:]}")

    def fetch(self, path: str) -> bytes | None:
        r = self.sh(f"test -f {path}")
        return self.ctx.sandboxes.download(self.sid, path) if r.exit_code == 0 else None

    def claude(self, extra: str = "") -> dict:
        """Run the step's agent in Claude Code; store the redacted transcript; return the validated result."""
        _, role, skill = STATE_AGENT[self.step["state"]]
        model = self.agent.model
        token = os.environ.get("CLAUDE_CODE_OAUTH_TOKEN", "")
        if not token:
            raise StepFailure("CLAUDE_CODE_OAUTH_TOKEN is not set")
        timeout = self.ctx.cfg.timeout_s(self.step["state"]) - 120
        r = self.sh(claude.command(claude.prompt(self.agent.prompt, skill, extra), model), envs=claude.env(token), timeout_s=max(300, timeout))
        transcript = self.ctx.redactor.bytes(self.fetch(claude.TRANSCRIPT_FILE) or b"")
        stderr = self.ctx.redactor.bytes(self.fetch(claude.STDERR_FILE) or b"")
        tpath = run_dir(self.run["id"], "transcripts", f"{self.step['id']}-{role}.jsonl")
        with open(tpath, "wb") as f:
            f.write(transcript)
        paths = [tpath]
        if stderr.strip():
            spath = run_dir(self.run["id"], "transcripts", f"{self.step['id']}-{role}.stderr.txt")
            with open(spath, "wb") as f:
                f.write(stderr)
            paths.append(spath)
        text = transcript.decode("utf-8", "replace")
        db.update_step(self.step["id"], transcripts=paths, models_used=claude.models_used(text))
        raw = self.fetch(claude.RESULT_FILE)
        if raw is None:
            fr = claude.final_result(text) or {}
            raise StepFailure(f"{skill}: no result file (claude exit {r.exit_code}; "
                              f"{fr.get('subtype', '')} {str(fr.get('result', ''))[:200]}; stderr: {stderr.decode('utf-8', 'replace')[-300:]})")
        try:
            result = json.loads(raw)
        except json.JSONDecodeError as e:
            raise StepFailure(f"{skill}: result file is not JSON: {e}")
        with open(self.ctx.cfg.schema_path(f"{skill}.result.schema.json")) as f:
            schema = json.load(f)
        errors = sorted(jsonschema.Draft202012Validator(schema).iter_errors(result), key=lambda e: list(e.path))
        if errors:
            raise StepFailure(f"{skill}: result does not match its schema: "
                              + "; ".join(f"{'/'.join(map(str, e.path)) or '(root)'}: {e.message}" for e in errors[:5]))
        return result


def ticket(ctx: Ctx, run: dict) -> dict:
    t = ctx.intake.get(run["issue_ref"])
    db.update_run(run["id"], ticket=t)
    return t


# ---- handlers: each returns the step outcome (a dict) ----

def do_triage(ctx: Ctx, run: dict, step: dict) -> dict:
    ws = workspace(ctx, run)
    ws.checkout(_fresh_base(ws))
    with AgentSandbox(ctx, run, step) as sb:
        sb.load_inputs(ws, {"ticket.json": ticket(ctx, run)})
        return sb.claude(ctx.cfg.message("triage-task", instruction=ctx.cfg.issue_trigger(run["automation"])["instruction"]))


def do_plan(ctx: Ctx, run: dict, step: dict) -> dict:
    ws = workspace(ctx, run)
    ws.checkout(_fresh_base(ws))
    with AgentSandbox(ctx, run, step) as sb:
        sb.load_inputs(ws, {"ticket.json": ticket(ctx, run), "deliverable.json": deliverable(run)})
        return sb.claude()


def _fresh_base(ws: gitops.Workspace) -> str:
    ws.sync()
    return ws.base_sha()


COMMIT_AND_BUNDLE = (
    "cd /workspace/repo && git add -A && "
    "(git diff --cached --quiet || git commit -q -m \"$STEP_COMMIT_MESSAGE\") && "
    "if [ \"$(git rev-parse HEAD)\" = \"$STEP_START_SHA\" ]; then echo NO_CHANGES; else "
    "git bundle create /workspace/.factory/out.bundle \"$STEP_START_SHA..HEAD\" && echo BUNDLED; fi"
)


def do_implement(ctx: Ctx, run: dict, step: dict) -> dict:
    ws = workspace(ctx, run)
    start = ws.checkout_work_branch()
    inputs = {"ticket.json": ticket(ctx, run), "deliverable.json": deliverable(run), "plan.json": run["plan"] or {}}
    if run["feedback"]:
        inputs["feedback.json"] = run["feedback"]
    with AgentSandbox(ctx, run, step) as sb:
        sb.load_inputs(ws, inputs)
        result = sb.claude("This is fix attempt %d; read /workspace/.factory/feedback.json first." % run["fix_attempts"]
                           if run["feedback"] else "")
        r = sb.sh(COMMIT_AND_BUNDLE, envs={"STEP_COMMIT_MESSAGE": result["commit_message"][:500],
                                          "STEP_START_SHA": start, **ctx.cfg.git_author_env})
        if r.exit_code != 0:
            raise StepFailure(f"could not commit the agent's changes: {r.stderr[-400:]}")
        if "NO_CHANGES" in r.stdout:
            return {"ok": False, "reason": "the coder made no changes", "implement": result}
        bundle = sb.fetch("/workspace/.factory/out.bundle")
    if not bundle:
        raise StepFailure("bundle missing after commit")
    ensure_current(step)
    try:
        head = ws.apply_bundle(bundle, start)
        ws.push(head)
    except gitops.PolicyError as e:
        return {"ok": False, "reason": f"policy: {e}", "implement": result}
    db.update_run(run["id"], head_sha=head, branch=ws.branch)
    return {"ok": result["status"] == "done", "head_sha": head, "branch": ws.branch,
            "reason": result.get("notes") or result["summary"], "implement": result}


def do_verify(ctx: Ctx, run: dict, step: dict) -> dict:
    ws = workspace(ctx, run)
    head = run["head_sha"]
    ws.checkout(head)
    base = ws.merge_base(head)
    name_status = ws.name_status(base, head)
    found = tamper.findings(name_status, ws.diff(base, head))
    context = {"base_sha": base, "head_sha": head, "changed_files": [{"status": s, "path": p} for s, p in name_status],
               "factory_tamper_findings": found, "test_command": ctx.cfg.test_command}
    evidence_dir = run_dir(run["id"], "evidence", step["id"])
    with AgentSandbox(ctx, run, step) as sb:
        sb.load_inputs(ws, {"ticket.json": ticket(ctx, run), "deliverable.json": deliverable(run),
                            "plan.json": run["plan"] or {}, "verify-context.json": context})
        test_exit = None
        if ctx.cfg.test_command:
            t = sb.sh(f"cd /workspace/repo && ({ctx.cfg.test_command}) > /workspace/.factory/evidence/test-command-output.txt 2>&1",
                      timeout_s=900)
            test_exit = t.exit_code
        verdict = sb.claude()
        files = {"test-command-output.txt": "/workspace/.factory/evidence/test-command-output.txt"}
        for ev in verdict.get("evidence", []):
            files[os.path.basename(ev["path"])] = "/workspace/" + ev["path"]
        stored = []
        for name, path in files.items():
            data = sb.fetch(path)
            if data is None:
                continue
            if not name.lower().endswith((".png", ".jpg", ".jpeg", ".webm", ".mp4")):
                data = ctx.redactor.bytes(data)
            local = os.path.join(evidence_dir, name)
            with open(local, "wb") as f:
                f.write(data)
            stored.append(local)
    db.update_step(step["id"], evidence=stored)
    # The factory's facts override the agent where they disagree.
    reasons = list(verdict.get("tamper_reasons") or [])
    if found:
        verdict["tamper_check"] = "suspicious"
        reasons += [f"factory: {f}" for f in found]
    verdict["tamper_reasons"] = reasons
    checks = verdict["checks"]
    if test_exit is not None:
        checks.append({"name": "factory test command", "result": "pass" if test_exit == 0 else "fail",
                       "detail": f"`{ctx.cfg.test_command}` exited {test_exit}"})
        if test_exit != 0:
            verdict["verdict"] = "fail"
    if verdict["commit_sha"] != head:
        checks.append({"name": "commit", "result": "fail", "detail": f"verdict names {verdict['commit_sha']}, head is {head}"})
        verdict["verdict"] = "fail"
        verdict["commit_sha"] = head
    if verdict["tamper_check"] == "suspicious":
        verdict["verdict"] = "fail"
    verdict["model"] = ctx.cfg.agent_for_state("VERIFY").model
    verdict["step_id"] = step["id"]
    verdict["evidence_files"] = stored
    return verdict


def _pr_body(ctx: Ctx, run: dict, evidence_branch: str | None, evidence_names: list[str]) -> str:
    plan, v = run["plan"] or {}, run["verdict"] or {}
    repo = ctx.cfg.target_repo
    lines = [
        f"Factory run `{run['id']}` for #{run['ticket']['number']}. Closes #{run['ticket']['number']}.",
        "",
        "## Plan",
        "",
        plan.get("summary", ""),
        "",
        *[f"{i}. {s}" for i, s in enumerate(plan.get("steps", []), 1)],
        "",
        f"Risk: **{plan.get('risk', '?')}**. {plan.get('risk_reason', '')}",
        "",
        "## Verifier verdict",
        "",
        f"**{v.get('verdict', '?').upper()}** on `{v.get('commit_sha', '?')}` by `{v.get('model', '?')}` "
        f"(coder: `{ctx.cfg.agent_for_state('IMPLEMENT').model}`). Tamper check: **{v.get('tamper_check', '?')}**.",
        "",
        v.get("summary", ""),
        "",
        "| Check | Result | Detail |",
        "|---|---|---|",
        *[f"| {c['name']} | {c['result']} | {(c.get('detail') or '').replace('|', '/')[:200]} |" for c in v.get("checks", [])],
        "",
        "## Evidence",
        "",
    ]
    for name in evidence_names:
        url = f"https://github.com/{repo}/blob/{evidence_branch}/{name}"
        if name.lower().endswith((".png", ".jpg", ".jpeg")):
            lines += [f"![{name}]({url}?raw=true)", ""]
        else:
            lines.append(f"- [{name}]({url})")
    test_out = next((p for p in v.get("evidence_files", []) if p.endswith("test-command-output.txt")), None)
    if test_out and os.path.isfile(test_out):
        tail = open(test_out, encoding="utf-8", errors="replace").read()[-2500:]
        lines += ["", "<details><summary>Test output (tail)</summary>", "", "```", tail, "```", "</details>"]
    lines += ["", "A human reviews and merges this PR. The factory never merges.", ""]
    return ctx.redactor.text("\n".join(lines))


def do_open_pr(ctx: Ctx, run: dict, step: dict) -> dict:
    ws = workspace(ctx, run)
    ws.sync()
    remote = ws.remote_branch_sha()
    v = run["verdict"] or {}
    if v.get("verdict") != "pass" or v.get("commit_sha") != run["head_sha"] or remote != run["head_sha"]:
        return {"invalidated": True, "remote_sha": remote,
                "reason": f"verdict is for {v.get('commit_sha')}, branch head is {remote}"}
    ensure_current(step)
    evidence = {os.path.basename(p): open(p, "rb").read() for p in v.get("evidence_files", []) if os.path.isfile(p)}
    evidence_branch = ws.push_evidence(evidence)
    body = _pr_body(ctx, run, evidence_branch, sorted(evidence))
    repo, owner = ctx.cfg.target_repo, ctx.cfg.target_repo.split("/")[0]
    title = f"{run['ticket']['title']} (factory #{run['ticket']['number']})"
    existing = ctx.gh.json("GET", f"/repos/{repo}/pulls", params={"head": f"{owner}:{ws.branch}", "state": "all"})
    if existing:
        pr = ctx.gh.json("PATCH", f"/repos/{repo}/pulls/{existing[0]['number']}", json={"body": body, "title": title})
    else:
        pr = ctx.gh.json("POST", f"/repos/{repo}/pulls", json={"title": title, "head": ws.branch,
                                                             "base": ctx.cfg.base_branch, "body": body})
    # The PR carries the routing label(s) that started the run: the issue's labels that are in
    # the automation's `labels` filter (adding a label the PR already has is a no-op).
    routing = [x for x in run["ticket"].get("labels", []) if x in ctx.cfg.issue_trigger(run["automation"])["filter"]["labels"]]
    if routing:
        ctx.gh.json("POST", f"/repos/{repo}/issues/{pr['number']}/labels", json={"labels": routing})
    if not existing:
        # GitHub timestamps have one-second resolution; post the link comment in a later second
        # than the PR so the issue's history orders them correctly.
        time.sleep(1.5)
    info = {"url": pr["html_url"], "number": pr["number"], "branch": ws.branch, "head_sha": run["head_sha"],
            "merged_at": pr.get("merged_at"), "ci": "pending", "done": False}
    db.update_run(run["id"], pr=info)
    ctx.intake.comment(run["issue_ref"], f"{run['id']}:pr",
                       ctx.cfg.message("pr-opened", run_id=run["id"], pr_url=pr["html_url"]))
    if run["work_order_id"]:
        try:
            ctx.superplane.pull_request(run["work_order_id"], repo, pr["number"], pr["html_url"], title)
        except Exception as e:  # mirroring must not fail the step
            log.warning("SuperPlane PR mirror failed: %s", e)
    ci, detail = wait_for_checks(ctx, run["head_sha"]) if ctx.cfg.wait_for_checks else ("none", [])
    return {"pr_url": pr["html_url"], "pr_number": pr["number"], "ci": ci, "ci_detail": detail}


def wait_for_checks(ctx: Ctx, sha: str) -> tuple[str, list]:
    repo = ctx.cfg.target_repo
    deadline = time.time() + max(300, ctx.cfg.timeout_s("OPEN_PR") - 300)
    first_seen = time.time() + 180
    while time.time() < deadline:
        runs = ctx.gh.json("GET", f"/repos/{repo}/commits/{sha}/check-runs", params={"per_page": 100})["check_runs"]
        if not runs and time.time() > first_seen:
            return "none", []
        if runs and all(r["status"] == "completed" for r in runs):
            bad = [r for r in runs if r["conclusion"] not in ("success", "neutral", "skipped")]
            detail = [{"name": r["name"], "conclusion": r["conclusion"], "url": r["html_url"],
                       "summary": ((r.get("output") or {}).get("summary") or "")[:1000]} for r in bad]
            return ("failure" if bad else "success"), detail
        time.sleep(20)
    return "timeout", []


HANDLERS = {"TRIAGE": do_triage, "PLAN": do_plan, "IMPLEMENT": do_implement, "VERIFY": do_verify, "OPEN_PR": do_open_pr}


def execute(ctx: Ctx, step_id: str) -> None:
    """Run one claimed step to completion and record its outcome. Never raises."""
    step = db.get_step(step_id)
    run = db.get_run(step["run_id"])
    log.info("step %s (%s) started", step_id, step["state"])
    try:
        outcome = HANDLERS[step["state"]](ctx, run, step)
        outcome = json.loads(ctx.redactor.text(json.dumps(outcome)))  # agent text is stored redacted
        db.update_step(step_id, status="succeeded", outcome=outcome, finished_at=db.now())
        log.info("step %s succeeded", step_id)
    except Superseded as e:
        db.update_step(step_id, status="interrupted", error=str(e), finished_at=db.now())
    except (StepFailure, SandboxError, gitops.GitError) as e:
        db.update_step(step_id, status="failed", error=ctx.redactor.text(str(e))[:2000], finished_at=db.now())
        log.warning("step %s failed: %s", step_id, ctx.redactor.text(str(e))[:500])
    except Exception as e:  # noqa: BLE001 - every failure must be recorded, not crash the thread
        log.exception("step %s crashed", step_id)
        db.update_step(step_id, status="failed", error=ctx.redactor.text(f"{type(e).__name__}: {e}")[:2000],
                       finished_at=db.now())
