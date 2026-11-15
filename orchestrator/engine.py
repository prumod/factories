"""The run state machine.

RECEIVED -> TRIAGE -> PLAN -> IMPLEMENT -> VERIFY -> OPEN_PR, plus NEEDS_INFO,
REJECTED, AWAIT_PLAN_APPROVAL and ESCALATED. One scheduler thread owns every
transition; step threads only write their own step row. All state is in Postgres,
so a restarted orchestrator resumes each run from its last completed state.
"""
from __future__ import annotations

import json
import logging
import secrets
import threading
import time
from datetime import timedelta

import jsonschema

from orchestrator import db
from orchestrator.config import STATE_AGENT
from orchestrator.steps import Ctx, execute

log = logging.getLogger("factory.engine")

STEP_STATES = ("TRIAGE", "PLAN", "IMPLEMENT", "VERIFY", "OPEN_PR")
AGENT_STATES = ("TRIAGE", "PLAN", "IMPLEMENT", "VERIFY")
WAIT_STATES = ("NEEDS_INFO", "AWAIT_PLAN_APPROVAL")
TERMINAL = ("REJECTED", "ESCALATED")
DISPATCH_GRACE = timedelta(minutes=4)
MAX_DISPATCHES = 3


class Engine:
    def __init__(self, ctx: Ctx):
        self.ctx = ctx
        self.last_intake = 0.0
        with open(ctx.cfg.schema_path("ticket.schema.json")) as f:
            self.ticket_schema = json.load(f)

    # ---- lifecycle ----

    def recover(self) -> None:
        """After a restart: steps that were running died with the old process."""
        for s in db.running_steps():
            db.update_step(s["id"], status="interrupted", error="orchestrator restarted", finished_at=db.now())
            log.info("step %s interrupted by restart; it will run again", s["id"])
        try:
            for sb in self.ctx.sandboxes.list():
                if (sb.get("metadata") or {}).get("factory") == "1":
                    self.ctx.sandboxes.delete(sb["id"])
                    log.info("deleted leftover sandbox %s", sb["id"])
        except Exception as e:  # noqa: BLE001
            log.warning("could not list leftover sandboxes: %s", e)

    def start_step_thread(self, step_id: str) -> None:
        threading.Thread(target=execute, args=(self.ctx, step_id), name=f"step-{step_id}", daemon=True).start()

    def loop(self) -> None:
        while True:
            try:
                self.tick()
            except Exception:  # noqa: BLE001
                log.exception("scheduler tick failed")
            time.sleep(5)

    def tick(self) -> None:
        if time.time() - self.last_intake >= self.ctx.cfg.poll_interval_s:
            self.last_intake = time.time()
            self.intake()
        for run in db.open_runs():
            try:
                self.advance(run)
            except Exception:  # noqa: BLE001
                log.exception("advancing run %s failed", run["id"])

    # ---- intake ----

    def intake(self) -> None:
        tickets = self.ctx.intake.poll()
        open_refs = {t["ref"] for t in tickets}
        for t in tickets:
            if db.run_for_issue(t["ref"]):
                continue
            jsonschema.validate(t, self.ticket_schema)
            run_id = f"run-{db.now():%Y%m%d}-{secrets.token_hex(3)}"
            run = db.create_run(run_id, t, self.ctx.cfg.version)
            if run:
                log.info("new run %s for %s", run_id, t["ref"])
                self.ensure_work_order(run)
        for run in db.open_runs():
            if run["state"] == "OPEN_PR":
                continue
            if run["issue_ref"] not in open_refs:
                t = self.ctx.intake.get(run["issue_ref"])
                if t["state"] == "closed":
                    self.finish(run, "REJECTED", "issue closed by a person", close_issue=False)
                    continue
            if run["state"] in WAIT_STATES:
                self.check_waiting(run)

    def check_waiting(self, run: dict) -> None:
        t = self.ctx.intake.get(run["issue_ref"])
        since = run["waiting_since"].isoformat() if run["waiting_since"] else ""
        human = [c for c in t["comments"] if not c["from_factory"] and c["created_at"] > since[:19]]
        if run["state"] == "NEEDS_INFO" and human:
            db.update_run(run["id"], ticket=t)
            self.move(run, "TRIAGE", "the author answered")
        elif run["state"] == "AWAIT_PLAN_APPROVAL" and any("/factory approve" in c["body"] for c in human):
            self.move(run, "IMPLEMENT", "plan approved", attempt=1)

    # ---- transitions ----

    def move(self, run: dict, state: str, reason: str, attempt: int | None = None, **fields) -> None:
        log.info("run %s: %s -> %s (%s)", run["id"], run["state"], state, reason)
        db.transition(run["id"], state, reason, attempt, **fields)
        self.mirror_comment(run, f"{run['state']} → {state}: {reason}")

    def active_runs(self) -> int:
        return sum(1 for r in db.open_runs() if r["state"] in AGENT_STATES)

    def advance(self, run: dict) -> None:
        state = run["state"]
        age = db.now() - run["state_entered_at"]
        limit = self.ctx.cfg.timeout_s(state)
        if state != "RECEIVED" and age.total_seconds() > limit:
            self.escalate(run, f"{state} timed out after {limit // 60} minutes")
            return
        if state == "RECEIVED":
            if self.active_runs() < self.ctx.cfg.limit("max_concurrent_runs"):
                self.move(run, "TRIAGE", "picked from the queue")
        elif state in STEP_STATES:
            self.drive_step(run)

    def drive_step(self, run: dict) -> None:
        step = db.current_step(run)
        if step is None:
            if run["state"] in STATE_AGENT:
                step = db.create_step(run, STATE_AGENT[run["state"]][1], self.ctx.cfg.agent_for_state(run["state"]).model, 1)
            else:
                step = db.create_step(run, None, None, 1)
        st = step["status"]
        if st == "pending":
            self.dispatch(run, step)
        elif st == "dispatched":
            if db.now() - step["dispatched_at"] > DISPATCH_GRACE:
                if step["dispatches"] < MAX_DISPATCHES:
                    log.warning("step %s not started by SuperPlane; dispatching again", step["id"])
                    self.dispatch(run, step)
                else:
                    db.update_step(step["id"], status="failed", finished_at=db.now(),
                                   error="SuperPlane did not start the step after %d dispatches" % MAX_DISPATCHES)
        elif st == "interrupted":
            self.retry(run, step, count=False)
        elif st == "failed":
            tries = [s for s in db.steps_for_run(run["id"]) if s["state_seq"] == run["state_seq"] and s["status"] == "failed"]
            if len(tries) <= self.ctx.cfg.limit("max_step_retries"):
                self.retry(run, step, count=True)
            else:
                self.escalate(run, f"{run['state']} step failed: {step['error']}")
        elif st == "succeeded":
            self.on_success(run, step)

    def retry(self, run: dict, step: dict, count: bool) -> None:
        new = db.create_step(run, step["role"], step["model"], step["try"] + 1)
        log.info("run %s: %s step retry %s (%s)", run["id"], run["state"], new["id"], "counted" if count else "after interruption")
        self.dispatch(run, new)

    def dispatch(self, run: dict, step: dict) -> None:
        """Every step runs through SuperPlane: the state's line starts it by calling back (api.py)."""
        wo = self.ensure_work_order(run)
        if not wo:
            return
        try:
            self.ctx.superplane.dispatch(wo, run["state"])
        except Exception as e:  # noqa: BLE001
            log.warning("dispatch of %s to SuperPlane failed: %s", step["id"], e)
            return
        db.q("UPDATE steps SET status = CASE WHEN status = 'pending' THEN 'dispatched' ELSE status END, "
             "dispatched_at = now(), dispatches = dispatches + 1 WHERE id = %s", step["id"])

    # SuperPlane calls back here (api.py) when the line's app starts the step.
    def start_from_superplane(self, work_order_id: str, state: str) -> tuple[int, dict]:
        run = db.run_for_work_order(work_order_id)
        if not run:
            return 404, {"error": "unknown work order"}
        step = db.current_step(run)
        if not step or run["state"] != state:
            return 409, {"error": f"run is in {run['state']}, not {state}"}
        if db.claim_step(step["id"]):
            self.start_step_thread(step["id"])
            return 202, {"step_id": step["id"], "status": "running"}
        return 202, {"step_id": step["id"], "status": step["status"]}

    def step_status(self, work_order_id: str, state: str) -> tuple[int, dict]:
        run = db.run_for_work_order(work_order_id)
        if not run:
            return 404, {"error": "unknown work order"}
        steps = [s for s in db.steps_for_run(run["id"]) if s["state"] == state]
        if not steps:
            return 202, {"status": "none"}
        s = steps[-1]
        done = s["status"] in ("succeeded", "failed", "interrupted") and not (
            s["status"] == "interrupted" and run["state"] == state and s["state_seq"] == run["state_seq"])
        body = {"step_id": s["id"], "status": s["status"], "run_state": run["state"]}
        return (200 if done else 202), body

    # ---- outcomes ----

    def on_success(self, run: dict, step: dict) -> None:
        out = step["outcome"]
        s = run["state"]
        if s == "TRIAGE":
            if out["decision"] == "accept":
                # The foreman's restatement goes on the issue before any coding starts.
                self.comment(run, f"{run['id']}:deliverable:{run['state_seq']}",
                                        f"**Deliverable:** {out['deliverable']}\n\n**Verification:** {out['verification']}\n\n"
                                        f"The factory is working on this issue (run `{run['id']}`).")
                self.move(run, "PLAN", out["summary"])
            elif out["decision"] == "needs_info":
                qs = "\n".join(f"- {q}" for q in out["questions"])
                self.comment(run, f"{run['id']}:needs_info:{run['state_seq']}",
                                        f"The factory needs more information before it can work on this issue:\n\n{qs}\n\n"
                                        f"Reply in a comment and the run (`{run['id']}`) continues.")
                self.notify(run, "NEEDS_INFO", f"needs information: {out['questions'][0]}", key=str(run["state_seq"]))
                self.move(run, "NEEDS_INFO", out["summary"], waiting_since=db.now())
            else:
                self.finish(run, "REJECTED", out["reason"], close_issue=True)
        elif s == "PLAN":
            db.update_run(run["id"], plan=out)
            self.mirror_artifact(run, "Plan", plan_markdown(out))
            if out["risk"] in self.ctx.cfg.plan_approval_risks:
                self.comment(run, f"{run['id']}:approval:{run['state_seq']}",
                                        f"The factory's plan for this issue is rated **{out['risk']}** risk "
                                        f"({out.get('risk_reason', '')}).\n\n{plan_markdown(out)}\n\n"
                                        "Comment `/factory approve` to let the factory implement it.")
                self.move(run, "AWAIT_PLAN_APPROVAL", f"{out['risk']} risk plan", waiting_since=db.now())
            else:
                self.move(run, "IMPLEMENT", "plan ready", attempt=1, fix_attempts=0, feedback=None)
        elif s == "IMPLEMENT":
            if out.get("ok"):
                self.move(run, "VERIFY", f"candidate commit {out['head_sha'][:12]}")
            else:
                self.fix_or_escalate(run, {"source": "implement", "reason": out.get("reason"),
                                           "implement": out.get("implement")}, f"implement: {out.get('reason')}")
        elif s == "VERIFY":
            hist = (run["verdict_history"] or []) + [out]
            db.update_run(run["id"], verdict=out, verdict_history=hist)
            self.mirror_artifact(run, f"Verdict ({out['verdict']})", verdict_markdown(out))
            if out["verdict"] == "pass":
                self.move(run, "OPEN_PR", f"verifier passed {out['commit_sha'][:12]}")
            else:
                self.fix_or_escalate(run, {"source": "verifier", "verdict": out},
                                     f"verifier failed (tamper_check {out['tamper_check']}): {out['summary']}")
        elif s == "OPEN_PR":
            if out.get("invalidated"):
                self.reverify_or_escalate(run, out)
            elif out["ci"] == "failure":
                self.fix_or_escalate(run, {"source": "ci", "checks": out["ci_detail"]}, "CI failed on the PR")
            else:
                pr = dict(run["pr"] or {})
                pr.update({"ci": out["ci"], "done": True})
                db.update_run(run["id"], pr=pr)
                log.info("run %s finished: PR %s, CI %s", run["id"], pr.get("url"), out["ci"])

    def reverify_or_escalate(self, run: dict, out: dict) -> None:
        """A new commit on the run branch invalidated the verdict. Verify that commit; each
        re-verification counts as a fix attempt, so the loop is bounded by max_fix_attempts.
        A deleted branch goes back to IMPLEMENT through the normal fix loop."""
        remote, reason = out.get("remote_sha"), f"verdict invalidated: {out['reason']}"
        if not remote:
            self.fix_or_escalate(run, {"source": "open_pr", "reason": out["reason"]}, reason)
        elif run["fix_attempts"] < self.ctx.cfg.limit("max_fix_attempts"):
            self.move(run, "VERIFY", reason[:500], head_sha=remote, fix_attempts=run["fix_attempts"] + 1)
        else:
            self.escalate(run, f"{reason} (after {run['fix_attempts']} fix attempts)")

    def fix_or_escalate(self, run: dict, feedback: dict, reason: str) -> None:
        if run["fix_attempts"] < self.ctx.cfg.limit("max_fix_attempts"):
            n = run["fix_attempts"] + 1
            self.move(run, "IMPLEMENT", f"fix attempt {n}: {reason}"[:500], attempt=n + 1, fix_attempts=n, feedback=feedback)
        else:
            self.escalate(run, f"{reason} (after {run['fix_attempts']} fix attempts)")

    def escalate(self, run: dict, reason: str) -> None:
        self.comment(run, f"{run['id']}:escalated",
                                f"The factory stopped run `{run['id']}` and needs a person: {reason}")
        self.notify(run, "ESCALATED", reason)
        self.kill_current_sandbox(run)
        self.move(run, "ESCALATED", reason[:1000])
        self.close_work_order(run, "failed")

    def finish(self, run: dict, state: str, reason: str, close_issue: bool) -> None:
        if close_issue:
            self.comment(run, f"{run['id']}:rejected",
                                    f"The factory will not work on this issue (run `{run['id']}`): {reason}")
            self.ctx.intake.close(run["issue_ref"], "not_planned")
        self.kill_current_sandbox(run)
        self.move(run, state, reason[:1000])
        self.close_work_order(run, "rejected")

    def kill_current_sandbox(self, run: dict) -> None:
        step = db.current_step(run)
        if step and step["status"] in ("running", "dispatched", "pending"):
            if step["sandbox_id"]:
                self.ctx.sandboxes.delete(step["sandbox_id"])
            db.update_step(step["id"], status="interrupted", error="run left the state", finished_at=db.now())

    # ---- side channels (idempotent) ----

    def notify(self, run: dict, event: str, message: str, key: str = "") -> None:
        if event not in self.ctx.cfg.notify_events:
            return
        k = f"{run['id']}:notify:{event}:{key}"
        if db.effect(k):
            return
        message = self.ctx.redactor.text(message)
        try:
            self.ctx.notifier.notify(event, run["id"], run["issue_ref"], run["ticket"]["url"], message)
            db.record_effect(k, run["id"], "notification", {"event": event, "message": message, "at": db.now().isoformat()})
        except Exception as e:  # noqa: BLE001 - a failed notice must not block the run
            log.warning("notification %s for %s failed: %s", event, run["id"], e)

    def ensure_work_order(self, run: dict) -> str | None:
        if run.get("work_order_id"):
            return run["work_order_id"]
        try:
            t = run["ticket"]
            wo = self.ctx.superplane.create_work_order(f"{t['ref']}: {t['title']}"[:200],
                                                       f"{t['url']}\n\nFactory run `{run['id']}`.\n\n{t['body']}"[:8000])
        except Exception as e:  # noqa: BLE001
            log.warning("could not create SuperPlane work order for %s: %s", run["id"], e)
            return None
        db.update_run(run["id"], work_order_id=wo)
        run["work_order_id"] = wo
        return wo

    def comment(self, run: dict, key: str, body: str) -> None:
        """Post on the issue once per key. Agent text is redacted before it leaves the factory."""
        self.ctx.intake.comment(run["issue_ref"], key, self.ctx.redactor.text(body))

    def mirror_comment(self, run: dict, body: str) -> None:
        if run.get("work_order_id"):
            try:
                self.ctx.superplane.comment(run["work_order_id"], self.ctx.redactor.text(body))
            except Exception as e:  # noqa: BLE001
                log.debug("SuperPlane comment failed: %s", e)

    def mirror_artifact(self, run: dict, title: str, body: str) -> None:
        if run.get("work_order_id"):
            try:
                self.ctx.superplane.artifact(run["work_order_id"], "markdown",
                                             {"title": title, "body": self.ctx.redactor.text(body)})
            except Exception as e:  # noqa: BLE001
                log.debug("SuperPlane artifact failed: %s", e)

    def close_work_order(self, run: dict, result: str) -> None:
        if run.get("work_order_id"):
            try:
                self.ctx.superplane.close(run["work_order_id"], result)
            except Exception as e:  # noqa: BLE001
                log.debug("SuperPlane close failed: %s", e)


def plan_markdown(p: dict) -> str:
    steps = "\n".join(f"{i}. {s}" for i, s in enumerate(p.get("steps", []), 1))
    return f"{p.get('summary', '')}\n\n{steps}\n\nFiles: {', '.join(p.get('files', []))}\n\nRisk: {p.get('risk')}"


def verdict_markdown(v: dict) -> str:
    checks = "\n".join(f"- {c['name']}: {c['result']} {c.get('detail', '')}" for c in v.get("checks", []))
    return (f"**{v['verdict']}** on `{v['commit_sha']}` (tamper_check: {v['tamper_check']})\n\n"
            f"{v['summary']}\n\n{checks}")
