/** IMPLEMENT's goal loop on a verification command (doImplement in src/steps.ts). The world they run in is in step-harness.ts. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { doImplement, doVerify, runImplement, serializeImplementOutcome } from "../src/steps.js";
import { remoteSha, sh } from "./fakes.js";
import { CFG, implementResult, moveRun, PLAN_OK, stepFor, world } from "./step-harness.js";
import type { World } from "./step-harness.js";

describe("IMPLEMENT: the goal loop on a verification command", () => {
  /** An accepted TRIAGE whose verification is `command`. */
  function withCheck(w: World, command: string): void {
    const old = { ...w.run, state: "triage", state_seq: 0 };
    w.mem.addStep(old, {
      id: "run-1-s0-t1",
      state: "triage",
      role: "triage",
      status: "succeeded",
      outcome: { decision: "accept", deliverable: "subtract", verification: { run: command } },
    });
  }
  const DONE = (repo: string) => writeFileSync(join(repo, "done.txt"), "ok\n");

  test("a failing check gets a --continue round with its output; the step is ok once it passes", async () => {
    const w = await world("implement", { plan: PLAN_OK });
    withCheck(w, "test -f done.txt || { echo 'done.txt is missing'; exit 3; }");
    let calls = 0;
    w.results.implement = (c) => (++calls === 1 ? implementResult(c) : implementResult(c, DONE));
    const step = stepFor(w);
    const out = await doImplement(w.ctx, w.run, step);
    expect(w.agentCalls.map((c) => c.command.includes("claude -p --continue "))).toEqual([false, true]);
    expect(w.agentCalls[0]!.command).toContain("## Done check");
    expect(w.agentCalls[1]!.command).toContain("## Done check failed: round 2 of 3");
    expect(w.agentCalls[1]!.command).toContain("It exited 3.");
    expect(w.agentCalls[1]!.command).toContain("done.txt is missing");
    expect(out).toMatchObject({
      ok: true,
      done_check: {
        command: "test -f done.txt || { echo 'done.txt is missing'; exit 3; }",
        rounds: [
          { round: 1, exit_code: 3 },
          { round: 2, exit_code: 0 },
        ],
      },
    });
    expect(sh(w.remote, `git show ${out.head_sha}:done.txt`)).toBe("ok");
    // Both sessions are in the step's one transcript, in order.
    const transcripts = w.mem.steps.get(step.id)!.transcripts ?? [];
    expect(transcripts.map((p) => p.split("/").pop())).toEqual([`${step.id}-coder.jsonl`]);
    expect(
      readFileSync(transcripts[0]!, "utf8")
        .split("\n")
        .filter((l) => l.includes('"type":"result"')),
    ).toHaveLength(2);
    expect(w.sb.created).toHaveLength(1); // one sandbox for every round
  });

  test("a check that still fails after max_goal_rounds sessions: not ok, with the check as the reason", async () => {
    const w = await world("implement", { plan: PLAN_OK });
    withCheck(w, "test -f done.txt");
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(w.agentCalls).toHaveLength(CFG.limit("max_goal_rounds"));
    expect(out.ok).toBe(false);
    expect(out.reason).toBe(
      `done check \`test -f done.txt\` still exits 1 after ${CFG.limit("max_goal_rounds")} round(s): `,
    );
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBe(out.head_sha); // the work is kept for the fix attempt
  });

  test("a blocked agent gets no --continue round", async () => {
    const w = await world("implement", { plan: PLAN_OK });
    withCheck(w, "test -f done.txt");
    w.results.implement = (c) => ({ ...implementResult(c), status: "blocked", notes: "needs a decision" });
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(w.agentCalls).toHaveLength(1);
    expect(out).toMatchObject({
      ok: false,
      reason: "needs a decision",
      done_check: { rounds: [{ round: 1, exit_code: 1 }] },
    });
  });

  test("a blocked agent with a failing done check preserves the failing check output", async () => {
    // result verification
    const w = await world("implement", { plan: PLAN_OK });
    withCheck(w, "test -f done.txt || { echo 'missing done.txt fixture' >&2; exit 2; }");
    w.results.implement = (c) => ({ ...implementResult(c), status: "blocked", notes: "needs a decision" });
    const typed = await runImplement(w.ctx, w.run, stepFor(w));
    expect(w.agentCalls).toHaveLength(1);
    expect(typed.kind).toBe("blocked");
    if (typed.kind === "blocked") {
      expect(typed.doneCheck?.failing).toMatchObject({ exitCode: 2 });
      expect(typed.doneCheck?.failing?.output).toContain("missing done.txt fixture");
    }
    expect(serializeImplementOutcome(typed)).toMatchObject({
      ok: false,
      reason: "needs a decision",
      done_check: { rounds: [{ round: 1, exit_code: 2 }], output: "missing done.txt fixture" },
    });
  });

  test("a Worker wait request on goal-loop round 2 short-circuits before commit and snapshots once", async () => {
    // state verification
    const w = await world("implement", { plan: PLAN_OK });
    withCheck(w, "test -f done.txt");
    let calls = 0;
    w.results.implement = (c) =>
      ++calls === 1 ? implementResult(c) : { skill: "question", prompt: "Should done.txt be created?" };
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(out).toEqual({
      skill: "question",
      prompt: "Should done.txt be created?",
      snapshot_id: "snap-sb-1-1",
    });
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBeNull();
    expect(w.sb.snapshots).toEqual([{ sandbox: "sb-1", snapshot: "snap-sb-1-1" }]);
    expect(w.sb.deleted).toEqual(["sb-1"]);
  });

  test("no round starts when too little of the state's timeout is left", async () => {
    const w = await world("implement", { plan: PLAN_OK });
    withCheck(w, "test -f done.txt");
    w.results.implement = (c) => {
      w.clock.t += (CFG.timeoutS("implement") - 60) * 1000;
      return implementResult(c);
    };
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(w.agentCalls).toHaveLength(1);
    expect(out.ok).toBe(false);
  });

  test("a criterion as verification: one session, no check", async () => {
    const w = await world("implement", { plan: PLAN_OK });
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(w.agentCalls).toHaveLength(1);
    expect(w.agentCalls[0]!.command).not.toContain("Done check");
    expect(out).not.toHaveProperty("done_check");
  });

  test("VERIFY runs the check too: a failing check fails the verdict whatever the reviewer says", async () => {
    const w = await world("implement", { plan: PLAN_OK });
    withCheck(w, "test -f src/sub.js && echo present");
    await doImplement(w.ctx, w.run, stepFor(w));
    moveRun(w, "verify", { head_sha: w.mem.runs.get("run-1")!.head_sha });
    const step = stepFor(w);
    const v = await doVerify(w.ctx, structuredClone(w.mem.runs.get("run-1")!), step);
    expect(v.verdict).toBe("pass");
    expect(v.checks).toContainEqual({
      name: "factory done check",
      result: "pass",
      detail: "`test -f src/sub.js && echo present` exited 0",
    });
    expect(
      readFileSync(join(w.ctx.dataDir!, "runs", "run-1", "evidence", step.id, "done-check-output.txt"), "utf8"),
    ).toBe("present\n");

    w.sb.before.push((_id, cmd) =>
      cmd.includes("(test -f src/sub.js && echo present)") ? { exitCode: 1, stdout: "", stderr: "" } : undefined,
    );
    moveRun(w, "verify");
    const v2 = await doVerify(w.ctx, structuredClone(w.mem.runs.get("run-1")!), stepFor(w));
    expect(v2.verdict).toBe("fail");
    expect(v2.checks).toContainEqual({
      name: "factory done check",
      result: "fail",
      detail: "`test -f src/sub.js && echo present` exited 1",
    });
  });
});
