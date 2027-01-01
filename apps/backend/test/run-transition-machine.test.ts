import { describe, expect, it } from "vitest";
import { createActor, getMachineSerializationDiagnostics, setup } from "xstate";
import { standardSchemaValidator } from "xstate/validation";
import { z } from "zod";

import {
  createInitialRunSnapshot,
  createRunTransitionActor,
  restoreRunTransitionActor,
  runTransitionMachine,
  stepRunTransition,
} from "../src/run-transition-machine.js";
import type { RunTransitionEffect } from "../src/run-transition-machine.js";

const BASE_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OTHER_SHA = "cccccccccccccccccccccccccccccccccccccccc";

describe("runTransitionMachine (XState v6 PoC)", () => {
  it("enforces delivery guardrails via evaluatingDelivery choice state", () => {
    const initial = createInitialRunSnapshot({ baseSha: BASE_SHA, headSha: BASE_SHA, maxFixAttempts: 2 });
    const started = stepRunTransition(initial, { type: "START", stage: "triage", reason: "picked" });
    const noChange = stepRunTransition(started.snapshot, { type: "DELIVER", reason: "done" });

    expect(noChange.snapshot.matches("escalated")).toBe(true);
    expect(noChange.snapshot.context.escalationReason).toContain("no change to deliver");
    expect(noChange.effects).toEqual([{ type: "openThread", state: "ESCALATED" }]);
  });

  it("rejects delivery when verdict commit SHA does not match head SHA", () => {
    const initial = createInitialRunSnapshot({ baseSha: BASE_SHA, headSha: BASE_SHA, maxFixAttempts: 2 });
    const started = stepRunTransition(initial, { type: "START", stage: "implement", reason: "picked" });
    const verified = stepRunTransition(started.snapshot, {
      type: "ENTER_STAGE",
      stage: "verify",
      stageIsImplement: false,
      stageLineage: ["verify"],
      headSha: HEAD_SHA,
      verdict: { verdict: "pass", commitSha: OTHER_SHA },
      reason: "verified",
    });
    const delivered = stepRunTransition(verified.snapshot, { type: "DELIVER", reason: "ship" });

    expect(delivered.snapshot.matches("escalated")).toBe(true);
    expect(delivered.snapshot.context.escalationReason).toContain(OTHER_SHA);
  });

  it("routes verified delivery through GRADE when unaided attachments exist, then OPEN_PR to DONE", () => {
    const initial = createInitialRunSnapshot({
      baseSha: BASE_SHA,
      headSha: BASE_SHA,
      hasUnaidedAttachments: true,
    });
    const started = stepRunTransition(initial, { type: "START", stage: "implement", reason: "picked" });
    const verified = stepRunTransition(started.snapshot, {
      type: "ENTER_STAGE",
      stage: "verify",
      stageIsImplement: false,
      stageLineage: ["verify"],
      headSha: HEAD_SHA,
      verdict: { verdict: "pass", commitSha: HEAD_SHA },
      reason: "verified",
    });
    const delivered = stepRunTransition(verified.snapshot, { type: "DELIVER", reason: "ship" });
    const graded = stepRunTransition(delivered.snapshot, { type: "GRADE_PASSED", reason: "graded 1" });
    const merged = stepRunTransition(graded.snapshot, {
      type: "OPEN_PR_OUTCOME",
      outcome: { kind: "merged", commitSha: HEAD_SHA },
    });

    expect(delivered.snapshot.matches("grade")).toBe(true);
    expect(graded.snapshot.matches("openPr")).toBe(true);
    expect(graded.snapshot.context.hasUngradedUnaided).toBe(false);
    expect(merged.snapshot.matches("done")).toBe(true);
    expect(merged.snapshot.status).toBe("done");
  });

  it("grants a free implement entry inside a credited nested Scope and enforces rework/fix budgets", () => {
    const initial = createInitialRunSnapshot({ baseSha: BASE_SHA, headSha: HEAD_SHA, maxFixAttempts: 1 });
    const started = stepRunTransition(initial, { type: "START", stage: "review", reason: "picked" });
    const sentToScope = stepRunTransition(started.snapshot, {
      type: "SEND_BACK",
      request: {
        targetStage: "build_scope",
        targetIsImplement: false,
        targetIsScope: true,
        targetLineage: ["build_scope"],
        reworkStage: null,
        reworkLimit: null,
        reason: "needs scope fix",
      },
    });
    const freeImplement = stepRunTransition(sentToScope.snapshot, {
      type: "SEND_BACK",
      request: {
        targetStage: "code_inner",
        targetIsImplement: true,
        targetIsScope: false,
        targetLineage: ["code_inner", "build_scope"],
        reworkStage: null,
        reworkLimit: null,
        reason: "inner implement",
      },
    });
    const exhausted = stepRunTransition(freeImplement.snapshot, {
      type: "SEND_BACK",
      request: {
        targetStage: "code_inner",
        targetIsImplement: true,
        targetIsScope: false,
        targetLineage: ["code_inner", "build_scope"],
        reworkStage: null,
        reworkLimit: null,
        reason: "second fix attempt",
      },
    });

    expect(sentToScope.snapshot.matches("stage")).toBe(true);
    expect(sentToScope.snapshot.context.fixAttempts).toBe(1);
    expect(sentToScope.snapshot.context.fixCreditScope).toBe("build_scope");
    expect(freeImplement.snapshot.matches("stage")).toBe(true);
    expect(freeImplement.snapshot.context.fixAttempts).toBe(1);
    expect(freeImplement.snapshot.context.fixCreditScope).toBeNull();
    expect(exhausted.snapshot.matches("escalated")).toBe(true);
    expect(exhausted.snapshot.context.escalationReason).toContain("after 1 fix attempts");
  });

  it("preserves wait snapshot across STOP/CONTINUE and discards it on SPEND_WAIT_SNAPSHOT or wait TIMEOUT", () => {
    const initial = createInitialRunSnapshot({ baseSha: BASE_SHA, headSha: HEAD_SHA });
    const started = stepRunTransition(initial, { type: "START", stage: "plan", reason: "picked" });
    const waiting = stepRunTransition(started.snapshot, {
      type: "REQUEST_WAIT",
      waitKind: "gate",
      snapshotId: "snap-1",
      reason: "gate opened",
    });
    const stopped = stepRunTransition(waiting.snapshot, { type: "STOP", reason: "operator stop" });
    const resumed = stepRunTransition(stopped.snapshot, { type: "CONTINUE", reason: "operator continue" });
    const replied = stepRunTransition(resumed.snapshot, { type: "REPLY_WAIT", reason: "approved" });
    const spent = stepRunTransition(replied.snapshot, { type: "SPEND_WAIT_SNAPSHOT" });

    expect(waiting.snapshot.matches("waiting")).toBe(true);
    expect(waiting.effects).toEqual([{ type: "openThread", state: "AWAIT_GATE" }]);
    expect(stopped.snapshot.matches("stopped")).toBe(true);
    expect(stopped.snapshot.context.waitSnapshotId).toBe("snap-1");
    expect(stopped.effects).toEqual([{ type: "killSandbox", reason: "operator stop" }]);
    expect(resumed.snapshot.matches("waiting")).toBe(true);
    expect(resumed.snapshot.context.waitSnapshotId).toBe("snap-1");
    expect(replied.snapshot.matches("stage")).toBe(true);
    expect(replied.snapshot.context.activeStage).toBe("plan");
    expect(spent.snapshot.context.waitSnapshotId).toBeNull();
    expect(spent.effects).toEqual([{ type: "discardSnapshot", snapshotId: "snap-1" }]);
  });

  it("clears resumeState and discards snapshot on wait TIMEOUT so CONTINUE is refused", () => {
    const initial = createInitialRunSnapshot({ baseSha: BASE_SHA, headSha: HEAD_SHA });
    const started = stepRunTransition(initial, { type: "START", stage: "plan", reason: "picked" });
    const waiting = stepRunTransition(started.snapshot, {
      type: "REQUEST_WAIT",
      waitKind: "question",
      snapshotId: "snap-2",
      reason: "question asked",
    });
    const timedOut = stepRunTransition(waiting.snapshot, { type: "TIMEOUT", reason: "timed out" });
    const ignoredContinue = stepRunTransition(timedOut.snapshot, { type: "CONTINUE", reason: "try resume" });

    expect(timedOut.snapshot.matches("escalated")).toBe(true);
    expect(timedOut.snapshot.context.resumeState).toBeNull();
    expect(timedOut.snapshot.context.waitSnapshotId).toBeNull();
    expect(timedOut.effects).toEqual([
      { type: "discardSnapshot", snapshotId: "snap-2" },
      { type: "killSandbox", reason: "timed out" },
      { type: "openThread", state: "ESCALATED" },
    ]);
    expect(ignoredContinue.snapshot.matches("escalated")).toBe(true);
  });

  it("redirects RERUN targeting openPr through grade when unaided attachments are ungraded", () => {
    const initial = createInitialRunSnapshot({
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      hasUnaidedAttachments: true,
      hasUngradedUnaided: true,
    });
    const started = stepRunTransition(initial, { type: "START", stage: "implement", reason: "picked" });
    const rerun = stepRunTransition(started.snapshot, {
      type: "RERUN",
      target: { kind: "openPr" },
      reason: "operator rerun",
    });

    expect(rerun.snapshot.matches("grade")).toBe(true);
    expect(rerun.snapshot.context.fixAttempts).toBe(0);
    expect(rerun.snapshot.context.fixCreditScope).toBeNull();
  });

  it("routes invalidated OPEN_PR with remoteSha to verify stage and increments fixAttempts", () => {
    const initial = createInitialRunSnapshot({ baseSha: BASE_SHA, headSha: HEAD_SHA, maxFixAttempts: 2 });
    const started = stepRunTransition(initial, { type: "START", stage: "verify", reason: "picked" });
    const verified = stepRunTransition(started.snapshot, {
      type: "ENTER_STAGE",
      stage: "verify",
      stageIsImplement: false,
      stageLineage: ["verify"],
      headSha: HEAD_SHA,
      verdict: { verdict: "pass", commitSha: HEAD_SHA },
      reason: "verified",
    });
    const delivered = stepRunTransition(verified.snapshot, { type: "DELIVER", reason: "ship" });
    const invalidated = stepRunTransition(delivered.snapshot, {
      type: "OPEN_PR_OUTCOME",
      outcome: {
        kind: "invalidated",
        remoteSha: OTHER_SHA,
        verifyStage: "verify",
        implementStage: "implement",
        reason: "base merged",
      },
    });

    expect(invalidated.snapshot.matches("stage")).toBe(true);
    expect(invalidated.snapshot.context.activeStage).toBe("verify");
    expect(invalidated.snapshot.context.headSha).toBe(OTHER_SHA);
    expect(invalidated.snapshot.context.fixAttempts).toBe(1);
  });

  it("round-trips persisted snapshots across JSON serialization and restoreActor", () => {
    const actor = createRunTransitionActor({ baseSha: BASE_SHA, headSha: HEAD_SHA });
    const emitted: Array<RunTransitionEffect> = [];
    actor.on("openThread", (event) => emitted.push(event));
    actor.start();
    actor.send({ type: "START", stage: "triage", reason: "picked" });
    actor.send({ type: "REQUEST_WAIT", waitKind: "gate", snapshotId: "snap-persist", reason: "gate" });

    const rawJson = JSON.stringify(actor.getPersistedSnapshot());
    actor.stop();

    const restored = restoreRunTransitionActor(JSON.parse(rawJson));
    const restoredEmitted: Array<RunTransitionEffect> = [];
    restored.on("discardSnapshot", (event) => restoredEmitted.push(event));
    restored.start();
    restored.send({ type: "REPLY_WAIT", reason: "looks good" });
    restored.send({ type: "SPEND_WAIT_SNAPSHOT" });
    const finalSnapshot = restored.getSnapshot();
    restored.stop();

    expect(emitted).toEqual([{ type: "openThread", state: "AWAIT_GATE" }]);
    expect(finalSnapshot.matches("stage")).toBe(true);
    expect(finalSnapshot.context.activeStage).toBe("triage");
    expect(finalSnapshot.context.waitSnapshotId).toBeNull();
    expect(restoredEmitted).toEqual([{ type: "discardSnapshot", snapshotId: "snap-persist" }]);
  });

  it("supports Zod 4 Standard Schema runtime validation via xstate/validation", () => {
    const validatedMachine = setup({
      validator: standardSchemaValidator(),
      schemas: {
        context: z.object({ count: z.number().int().nonnegative() }),
        events: {
          SET: z.object({ value: z.number().int() }),
        },
      },
    }).createMachine({
      context: { count: 0 },
      initial: "ready",
      states: {
        ready: {
          on: {
            SET: ({ event }) => ({ context: { count: event.value } }),
          },
        },
      },
    });

    const actor = createActor(validatedMachine).start();
    actor.send({ type: "SET", value: 3 });
    const validCount = actor.getSnapshot().context.count;
    actor.stop();

    expect(validCount).toBe(3);
  });

  it("reports serialization diagnostics when inline TS transition functions are used", () => {
    const diagnostics = getMachineSerializationDiagnostics(runTransitionMachine);

    expect(diagnostics.length).toBeGreaterThan(0);
  });
});
