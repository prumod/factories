/**
 * features/waits/approval-requests.feature (spec #178) as application tests, one per scenario. Red until AWAIT_APPROVAL exists: each
 * test fails at the first assertion of the missing behavior, after its setup has run. Needs FACTORY_TEST_DATABASE_URL
 * (test/with-postgres.sh).
 */
import { afterEach, describe, expect, vi } from "vitest";

import { RunActionError } from "../src/engine-actions.js";
import { usePostgres } from "./step-harness.js";
import { atStateSeq, DAY_MS, enterWait, startWaits, tickedHourly } from "./waits-harness.js";

const { dbTest, freshDb } = usePostgres("approval-requests.test.ts");

const IMPLEMENT_DONE = {
  skill: "implement",
  status: "done",
  summary: "added subtract",
  commit_message: "Add subtract",
  notes: "",
};

describe("Approval requests (features/waits/approval-requests.feature)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  dbTest("Worker submits an approval request and releases the sandbox", async () => {
    // state verification
    const { db } = await freshDb();
    const w = await startWaits(db, "implement");

    await w.startWorker();
    await w.submit({ skill: "approval", kind: "content", text: "Review this text" });

    expect((await w.run()).state).toBe("AWAIT_APPROVAL");
    expect(w.sb.snapshots).toEqual([{ sandbox: w.sandboxId, snapshot: expect.any(String) }]);
    expect(w.sb.deleted).toContain(w.sandboxId);
    expect(await w.prompt()).toMatchObject({ kind: "approval_request" });
    expect(JSON.stringify(await w.prompt())).toContain("Review this text");
  });

  dbTest("Owner or Member approves a request and follows the per-kind blueprint route", async () => {
    // communication verification
    const { db } = await freshDb();
    const w = await startWaits(db, "implement");
    await enterWait(w, "AWAIT_APPROVAL", { skill: "approval", kind: "content", text: "Review this text" });
    await atStateSeq(w, "AWAIT_APPROVAL", 4);
    const snapshot = w.sb.snapshots[0]!.snapshot;

    await w.actions.approveRun(w.runId, 4);

    expect((await w.run()).state).toBe("implement");
    expect(w.sb.restores).toEqual([{ snapshot, sandbox: expect.any(String) }]);
    await w.engine.tick();
    await w.submit(IMPLEMENT_DONE);
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });

  dbTest("Owner or Member declines a request and sends work back to the same Stage", async () => {
    // result verification
    const { db } = await freshDb();
    const w = await startWaits(db, "spec");
    await enterWait(w, "AWAIT_APPROVAL", { skill: "approval", kind: "stage move", text: "Move on to implement?" });
    await atStateSeq(w, "AWAIT_APPROVAL", 4);

    await w.actions.declineRun(w.runId, 4, "Narrow the scope first");

    expect((await w.run()).state).toBe("spec");
    expect((await w.lastTransition()).reason).toContain("Narrow the scope first");
  });

  dbTest("Declining at the Stage's Rework limit escalates the run", async () => {
    // state verification
    const { db } = await freshDb();
    const w = await startWaits(db, "spec");
    await enterWait(w, "AWAIT_APPROVAL", { skill: "approval", kind: "stage move", text: "Move on to implement?" });
    await atStateSeq(w, "AWAIT_APPROVAL", 4);
    await w.actions.declineRun(w.runId, 4, "first note");
    await enterWait(w, "AWAIT_APPROVAL", { skill: "approval", kind: "content", text: "Review this text again" });
    await atStateSeq(w, "AWAIT_APPROVAL", 6);
    const snapshot = w.sb.snapshots.at(-1)!.snapshot;

    await w.actions.declineRun(w.runId, 6, "second note");

    expect((await w.run()).state).toBe("ESCALATED");
    expect(w.sb.snapshotsDeleted).toContain(snapshot);
  });

  dbTest("Stale stateSeq on an approval decision is refused", async () => {
    // state verification
    const { db } = await freshDb();
    const w = await startWaits(db, "implement");
    await enterWait(w, "AWAIT_APPROVAL", { skill: "approval", kind: "content", text: "Review this text" });
    await atStateSeq(w, "AWAIT_APPROVAL", 5);

    await expect(w.actions.approveRun(w.runId, 4)).rejects.toBeInstanceOf(RunActionError);
    expect((await w.run()).state).toBe("AWAIT_APPROVAL");
  });

  dbTest("Unanswered approval request escalates after 7 days", async () => {
    // state verification
    const { db } = await freshDb();
    const entered = Date.parse("2026-11-01T09:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(entered);
    const w = await startWaits(db, "implement");
    await enterWait(w, "AWAIT_APPROVAL", { skill: "approval", kind: "content", text: "Review this text" });
    const snapshot = w.sb.snapshots[0]!.snapshot;
    await tickedHourly(db, entered, entered + 7 * DAY_MS);
    vi.setSystemTime(entered + 7 * DAY_MS + 60_000);

    await w.engine.tick();

    expect((await w.run()).state).toBe("ESCALATED");
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });
});
