/** IMPLEMENT and the push broker (doImplement in src/steps.ts). The world they run in is in step-harness.ts. */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { doImplement, execute, runImplement, Superseded } from "../src/steps.js";
import { AUTHOR, remoteSha, sh, tmp } from "./fakes.js";
import { CFG, expectNoGitHubToken, implementResult, moveRun, PLAN_OK, stepFor, world } from "./step-harness.js";

describe("IMPLEMENT and the push broker", () => {
  test("the agent's commit comes back as a bundle and is pushed to the run branch with the factory's git author", async () => {
    const w = await world("implement", { plan: PLAN_OK });
    const step = stepFor(w);
    const out = await doImplement(w.ctx, w.run, step);
    const head = remoteSha(w.remote, `refs/heads/${w.branch}`);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(out).toEqual({
      ok: true,
      head_sha: head,
      branch: w.branch,
      reason: "added subtract",
      implement: {
        skill: "implement",
        status: "done",
        summary: "added subtract",
        commit_message: "Add subtract",
        notes: "",
      },
    });
    expect(w.mem.runs.get("run-1")).toMatchObject({ head_sha: head, branch: w.branch, base_sha: w.base });
    // The push is recorded for the dashboard's workspace lane.
    expect(w.mem.outbox.flatMap((e) => (e.kind === "pushed" ? [e.payload] : []))).toEqual([
      { branch: w.branch, sha: head },
    ]);
    const a = CFG.raw.git_author;
    expect(sh(w.remote, `git log -1 --format='%an <%ae>|%cn <%ce>|%s|%P' ${head}`)).toBe(
      `${a.name} <${a.email}>|${a.name} <${a.email}>|Add subtract|${w.base}`,
    );
    expect(remoteSha(w.remote, "refs/heads/main")).toBe(w.base); // never the base branch
    const files = w.sb.extracted[0]!;
    expect(files).toContain("workspace/.factory/plan.json");
    expect(files).not.toContain("workspace/.factory/feedback.json");
    expectNoGitHubToken(w);
  });

  test("a fix attempt continues the run branch and gets the feedback", async () => {
    const w = await world("implement", { plan: PLAN_OK });
    await doImplement(w.ctx, w.run, stepFor(w));
    const first = remoteSha(w.remote, `refs/heads/${w.branch}`)!;
    const run = moveRun(w, "implement", {
      fix_attempts: 1,
      feedback: { source: "verifier", verdict: { summary: "missing test" } },
    });
    w.results.implement = (c) =>
      implementResult(c, (repo) => writeFileSync(join(repo, "test/sub.test.js"), "test('sub', () => {});\n"));
    const out = await doImplement(w.ctx, run, stepFor(w));
    const head = remoteSha(w.remote, `refs/heads/${w.branch}`)!;
    expect(out.head_sha).toBe(head);
    expect(sh(w.remote, `git rev-parse ${head}^`)).toBe(first);
    expect(w.sb.extracted[1]).toContain("workspace/.factory/feedback.json");
    expect(w.agentCalls[1]!.command).toContain("## Fix attempt 1 of 2");
    expect(w.agentCalls[1]!.command).toContain("Full feedback: /workspace/.factory/feedback.json");
    expect(w.agentCalls[0]!.command).not.toContain("Fix attempt");
  });

  test("no changes: not ok, nothing pushed", async () => {
    const w = await world("implement");
    w.results.implement = (c) => implementResult(c, () => undefined);
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(out).toMatchObject({ ok: false, reason: "the coder made no changes" });
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBeNull();
    expect(w.sb.deleted).toEqual(["sb-1"]);
  });

  test("blocked: pushed, but not ok, with the agent's notes as the reason", async () => {
    const w = await world("implement");
    w.results.implement = (c) => ({ ...implementResult(c), status: "blocked", notes: "needs a decision" });
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(out).toMatchObject({ ok: false, reason: "needs a decision" });
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBe(out.head_sha);
  });

  test("the push broker refuses a change to a protected path; the remote is untouched", async () => {
    const w = await world("implement");
    w.results.implement = (c) =>
      implementResult(c, (repo) => writeFileSync(join(repo, ".github/workflows/ci.yml"), "on: pull_request\n"));
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(out).toMatchObject({
      ok: false,
      reason: "policy: change touches protected paths: .github/workflows/ci.yml",
    });
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBeNull();
    expect(w.mem.runs.get("run-1")!.head_sha).toBeNull();
  });

  test("a commit that fails in the sandbox fails the step", async () => {
    const w = await world("implement");
    w.sb.before.push((_id, cmd) =>
      cmd.startsWith("cd /workspace/repo && git add -A") ? { exitCode: 1, stdout: "", stderr: "fatal: no" } : undefined,
    );
    await expect(doImplement(w.ctx, w.run, stepFor(w))).rejects.toThrow(
      "could not commit the agent's changes: fatal: no",
    );
  });

  test("repo pre-commit hooks installed in the sandbox do not block committing the agent's changes", async () => {
    const w = await world("implement", { plan: PLAN_OK });
    w.results.implement = (c) =>
      implementResult(c, (repo) => {
        const hooks = join(repo, ".git/hooks");
        mkdirSync(hooks, { recursive: true });
        const hook = join(hooks, "pre-commit");
        writeFileSync(hook, "#!/bin/sh\necho \"env: 'node': No such file or directory\" >&2\nexit 127\n");
        chmodSync(hook, 0o755);
        writeFileSync(join(repo, "src/sub.js"), "module.exports = (a, b) => a - b;\n");
      });
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(out.ok).toBe(true);
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBe(out.head_sha);
  });

  test("ensure_current: a run that moved on while the agent worked drops the step's push", async () => {
    const w = await world("implement");
    const step = stepFor(w);
    w.results.implement = (c) => {
      moveRun(w, "ESCALATED"); // e.g. the state timed out meanwhile
      return implementResult(c);
    };
    await expect(doImplement(w.ctx, w.run, step)).rejects.toBeInstanceOf(Superseded);
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBeNull();
    expect(w.mem.runs.get("run-1")!.head_sha).toBeNull();
    // Through execute: the step is interrupted, with no outcome.
    const w2 = await world("implement");
    const s2 = stepFor(w2);
    w2.results.implement = (c) => {
      moveRun(w2, "implement"); // left and re-entered: a new state_seq
      return implementResult(c);
    };
    await execute(w2.ctx, s2.id);
    expect(w2.mem.steps.get(s2.id)).toMatchObject({
      status: "interrupted",
      error: "run run-1 moved to implement",
      outcome: null,
    });
    expect(remoteSha(w2.remote, `refs/heads/${w2.branch}`)).toBeNull();
  });

  test("a commit a person pushes to the work branch during the run is not overwritten; the step fails", async () => {
    const w = await world("implement", { plan: PLAN_OK });
    await doImplement(w.ctx, w.run, stepFor(w));
    const agentHead = remoteSha(w.remote, `refs/heads/${w.branch}`)!;
    moveRun(w, "implement", {
      fix_attempts: 1,
      feedback: { source: "verifier", verdict: { summary: "missing test" } },
    });
    let personHead = "";
    w.results.implement = (c) => {
      // While the sandbox runs, a person commits on top of the agent's branch and pushes it to the remote.
      const clone = tmp("factory-person-");
      sh(
        clone,
        `git clone --quiet ${w.remote} repo && cd repo && git checkout --quiet -B ${w.branch} origin/${w.branch} && echo person > person.txt && git add -A && git commit --quiet -m "person fix" && git push --quiet origin HEAD:refs/heads/${w.branch}`,
        AUTHOR,
      );
      personHead = remoteSha(w.remote, `refs/heads/${w.branch}`)!;
      return implementResult(c, (repo) => writeFileSync(join(repo, "test/sub.test.js"), "test('sub', () => {});\n"));
    };
    const step = stepFor(w);
    await execute(w.ctx, step.id);
    // The push is refused: the step fails, the run keeps the agent's head, and the person's commit stays on the branch.
    expect(personHead).not.toBe(agentHead);
    expect(w.mem.steps.get(step.id)).toMatchObject({ status: "failed", outcome: null });
    expect(w.mem.steps.get(step.id)!.error).toContain("git push failed");
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBe(personHead);
    expect(sh(w.remote, `git rev-parse ${personHead}^`)).toBe(agentHead);
    expect(w.mem.runs.get("run-1")!.head_sha).toBe(agentHead);
  });

  test.each([
    ["bundled", (c: Parameters<typeof implementResult>[0]) => implementResult(c)],
    ["no_changes", (c: Parameters<typeof implementResult>[0]) => implementResult(c, () => undefined)],
    [
      "policy_rejected",
      (c: Parameters<typeof implementResult>[0]) =>
        implementResult(c, (repo) => writeFileSync(join(repo, ".github/workflows/ci.yml"), "on: pull_request\n")),
    ],
    [
      "blocked",
      (c: Parameters<typeof implementResult>[0]) => ({
        ...implementResult(c),
        status: "blocked",
        notes: "needs decision",
      }),
    ],
  ] as const)("runImplement returns explicit ImplementOutcome kind %s", async (expectedKind, makeResult) => {
    // result verification
    const w = await world("implement", { plan: PLAN_OK });
    w.results.implement = makeResult;
    const outcome = await runImplement(w.ctx, w.run, stepFor(w));
    expect(outcome.kind).toBe(expectedKind);
  });

  test("a Worker wait request short-circuits doImplement before commit/bundle/push, snapshots once, and resumes with --continue from the snapshot", async () => {
    // state verification
    const w = await world("implement", { plan: PLAN_OK });
    w.results.implement = (c) => {
      writeFileSync(join(c.root, "workspace/repo/src/draft.js"), "module.exports = 'wip';\n");
      return { skill: "question", prompt: "Is draft.js ready to commit?", choices: ["approve", "decline"] };
    };

    const waitOut = await doImplement(w.ctx, w.run, stepFor(w));
    expect(waitOut).toEqual({
      skill: "question",
      prompt: "Is draft.js ready to commit?",
      choices: ["approve", "decline"],
      snapshot_id: "snap-sb-1-1",
    });
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBeNull();
    expect(w.sb.commands.some((c) => c.command.includes("git bundle create"))).toBe(false);
    expect(w.sb.snapshots).toEqual([{ sandbox: "sb-1", snapshot: "snap-sb-1-1" }]);
    expect(w.sb.deleted).toEqual(["sb-1"]);

    // Resuming from the snapshot skips loadInputs, keeps draft.js, runs claude --continue, and commits + pushes it.
    w.results.implement = (c) => {
      expect(c.command).toContain("claude -p --continue ");
      return { skill: "implement", status: "done", summary: "committed draft", commit_message: "Add draft", notes: "" };
    };
    const resumedOut = await doImplement(w.ctx, w.run, stepFor(w, { id: "run-1-s2-t2", try: 2 }), {
      restoreFrom: "snap-sb-1-1",
    });
    expect(resumedOut.ok).toBe(true);
    expect(sh(w.remote, `git show ${resumedOut.head_sha}:src/draft.js`)).toBe("module.exports = 'wip';");
    expect(w.sb.restores).toEqual([{ snapshot: "snap-sb-1-1", sandbox: "sb-2" }]);
    expect(w.sb.deleted).toEqual(["sb-1", "sb-2"]);
  });
});
