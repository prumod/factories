/**
 * The step that resumes a Stage after a Question's answer (spec #178 ticket #189, ADR 0002): it runs in the sandbox the engine
 * restored from the wait's snapshot (or restores one itself on a retry), and its Worker continues its session with
 * `claude --continue` and the answer. LocalSandboxes and the canned agent stand in for OpenSandbox and Claude Code.
 */
import { describe, expect, test } from "vitest";

import { sandboxStart } from "../src/sandbox-runner.js";
import { doTriage, sandboxEntry } from "../src/steps.js";
import { moveRun, OAUTH, stepFor, TRIAGE_OK, world } from "./step-harness.js";

const QUESTION = { skill: "question", prompt: "Which API version should the change target?", choices: ["v1", "v2"] };

/** The Worker asks; its step snapshots and releases its sandbox, and the operator's answer moves the run back to triage. */
async function answered() {
  const w = await world("triage");
  w.results.triage = () => QUESTION;
  const asked = await doTriage(w.ctx, w.run, stepFor(w));
  expect(asked).toEqual({ ...QUESTION, snapshot_id: "snap-sb-1-1" });
  w.results.triage = () => TRIAGE_OK;
  const feedback = {
    source: "wait",
    wait: "AWAIT_ANSWER",
    stage: "triage",
    request: "Which API version should the change target?\n\nChoices: v1; v2",
    reply: "v2",
  };
  const run = moveRun(w, "triage", { wait_snapshot_id: asked.snapshot_id, feedback });
  return { w, run, snapshot: asked.snapshot_id as string };
}

describe("the step a Question's answer resumes", () => {
  test("adopts the sandbox the engine restored, and its Worker continues its session with the answer", async () => {
    // communication verification
    const { w, run, snapshot } = await answered();
    const pending = stepFor(w, { id: "run-1-s2-t1" });
    const sid = await w.sb.restore(snapshot, sandboxStart(w.ctx.cfg, run, pending));
    const step = stepFor(w, { id: "run-1-s2-t1", sandbox_id: sid });

    const out = await doTriage(w.ctx, run, step, sandboxEntry(run, step));

    expect(out).toEqual(TRIAGE_OK);
    expect(w.sb.created).toHaveLength(2);
    const call = w.agentCalls.at(-1)!;
    expect(call.sandbox).toBe(sid);
    expect(call.command).toContain("claude -p --continue ");
    expect(call.command).toContain("Their reply:");
    expect(call.command).toContain("v2");
    expect(call.envs.CLAUDE_CODE_OAUTH_TOKEN).toBe(OAUTH);
    expect(JSON.stringify(w.sb.restoreOpts)).not.toContain(OAUTH);
    expect(w.sb.deleted).toContain(sid);
  });

  test("a retry with no sandbox restores from the wait's snapshot itself", async () => {
    // communication verification
    const { w, run, snapshot } = await answered();
    const step = stepFor(w, { id: "run-1-s2-t2", try: 2 });

    expect(sandboxEntry(run, step)).toEqual({ restoreFrom: snapshot });
    await doTriage(w.ctx, run, step, sandboxEntry(run, step));

    expect(w.sb.restores).toEqual([{ snapshot, sandbox: "sb-2" }]);
    expect(w.agentCalls.at(-1)!.command).toContain("claude -p --continue ");
  });

  test("an Orchestrator restart re-attaches the resumed step as restored only while the wait's snapshot is held", async () => {
    // state verification
    const { w, run } = await answered();
    const step = stepFor(w, { id: "run-1-s2-t1", sandbox_id: "sb-9", reattaches: [new Date()] });

    expect(sandboxEntry(run, step)).toEqual({ reattach: { sandbox: "sb-9", restored: true } });
    expect(sandboxEntry({ ...run, wait_snapshot_id: null }, step)).toEqual({
      reattach: { sandbox: "sb-9", restored: false },
    });
  });

  test("a step of another Stage does not restore the wait's snapshot", async () => {
    // state verification
    const { w, run } = await answered();
    expect(sandboxEntry({ ...run, state: "spec" }, stepFor(w, { id: "run-1-s3-t1", state: "plan" }))).toEqual({});
  });
});
