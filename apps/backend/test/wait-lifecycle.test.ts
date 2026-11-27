/**
 * The lifecycle of a waiting run's snapshot (ADR 0002, spec #178, issue #190) as application tests on a real Postgres: Stop and
 * Continue keep the one snapshot, every run control that leaves a wait deletes it once, a run that ends deletes it, and the 7-day
 * timeout counts downtime the way every other timeout does. Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh).
 *
 * Sparse heartbeats stand in for the engine's ticks. The engine ticks every TICK_INTERVAL_MS and an interval longer than
 * DOWNTIME_GAP_S is stored as downtime, so a test that jumps the clock with one tick records the whole jump as downtime (see
 * the 7-day scenarios in questions.test.ts and approval-requests.test.ts). `tickedHourly` writes the heartbeats of a running
 * factory with a threshold above the test's whole span, so they count as running time.
 */
import { afterEach, describe, expect, vi } from "vitest";

import { DOWNTIME_GAP_S } from "../src/engine.js";
import type { PgDb } from "../src/db.js";
import { usePostgres } from "./step-harness.js";
import { DAY_MS, enterWait, makeTicket, startWaits } from "./waits-harness.js";
import type { Waits } from "./waits-harness.js";

const { dbTest, freshDb } = usePostgres("wait-lifecycle.test.ts");

const HOUR_MS = 60 * 60 * 1000;
const RUNNING_GAP_S = 30 * DAY_MS / 1000;
const ENTERED = Date.parse("2026-11-01T09:00:00Z");

const QUESTION = { skill: "question", prompt: "Which API version should the change target?", choices: ["v1", "v2"] };
const APPROVAL = { skill: "approval", kind: "content", text: "Review this text" };
const TRIAGE_ACCEPT = { skill: "triage", decision: "accept", summary: "clear", deliverable: "A subtract function", verification: "unit test" };
const IMPLEMENT_DONE = { skill: "implement", status: "done", summary: "added subtract", commit_message: "Add subtract", notes: "" };

/** A run waiting in `state` at `stage`, with the one snapshot its wait holds. */
async function waitingAt(db: PgDb, stage: string, state: "AWAIT_ANSWER" | "AWAIT_APPROVAL"): Promise<{ w: Waits; snapshot: string }> {
  const w = await startWaits(db, stage);
  await enterWait(w, state, state === "AWAIT_ANSWER" ? QUESTION : APPROVAL);
  const held = w.sb.snapshots;
  expect(held).toHaveLength(1);
  return { w, snapshot: held[0]!.snapshot };
}

/** Heartbeats of a running factory, one an hour from `from` (exclusive) to `to`. */
async function tickedHourly(db: PgDb, from: number, to: number): Promise<void> {
  for (let at = from + HOUR_MS; at <= to; at += HOUR_MS) await db.heartbeat(new Date(at), RUNNING_GAP_S);
}

describe("Stop and Continue on a waiting run (features/waits, ADR 0002)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  dbTest("Stop then Continue on AWAIT_ANSWER keeps one snapshot, and the answer restores it once", async () => {
    // state verification
    const { db } = await freshDb();
    const { w, snapshot } = await waitingAt(db, "triage", "AWAIT_ANSWER");

    await w.actions.stopRun(w.runId);
    expect(await w.run()).toMatchObject({ state: "STOPPED", resume_state: "AWAIT_ANSWER", wait_snapshot_id: snapshot });
    expect(w.sb.snapshotsDeleted).toEqual([]);

    await w.actions.continueRun(w.runId);
    expect(await w.run()).toMatchObject({ state: "AWAIT_ANSWER", wait_snapshot_id: snapshot });
    expect(w.sb.snapshots).toHaveLength(1);
    expect(w.sb.snapshotsDeleted).toEqual([]);

    await w.actions.answerRun(w.runId, "v2", (await w.run()).state_seq);
    expect(w.sb.restores).toEqual([{ snapshot, sandbox: expect.any(String) }]);
    await w.engine.tick();
    await w.submit(TRIAGE_ACCEPT);
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });

  dbTest("Stop then Continue on AWAIT_APPROVAL keeps one snapshot, and the approval restores it once", async () => {
    // state verification
    const { db } = await freshDb();
    const { w, snapshot } = await waitingAt(db, "implement", "AWAIT_APPROVAL");

    await w.actions.stopRun(w.runId);
    await w.actions.continueRun(w.runId);
    expect(await w.run()).toMatchObject({ state: "AWAIT_APPROVAL", wait_snapshot_id: snapshot });
    expect(w.sb.snapshotsDeleted).toEqual([]);

    await w.actions.approveRun(w.runId, (await w.run()).state_seq);
    expect(w.sb.restores).toEqual([{ snapshot, sandbox: expect.any(String) }]);
    await w.engine.tick();
    await w.submit(IMPLEMENT_DONE);
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });
});

describe("Run controls on a waiting run delete its snapshot once", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  dbTest("Cancel on AWAIT_ANSWER ends the run and deletes its snapshot once", async () => {
    // state verification
    const { db } = await freshDb();
    const { w, snapshot } = await waitingAt(db, "triage", "AWAIT_ANSWER");

    await w.actions.cancelRun(w.runId);

    expect(await w.run()).toMatchObject({ state: "CANCELLED", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });

  dbTest("Cancel on a Stopped waiting run deletes the snapshot Stop kept, once", async () => {
    // state verification
    const { db } = await freshDb();
    const { w, snapshot } = await waitingAt(db, "implement", "AWAIT_APPROVAL");
    await w.actions.stopRun(w.runId);

    await w.actions.cancelRun(w.runId);

    expect(await w.run()).toMatchObject({ state: "CANCELLED", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });

  dbTest("Restart on AWAIT_APPROVAL cancels the old run, deletes its snapshot once, and starts a fresh run with none", async () => {
    // state verification
    const { db } = await freshDb();
    const { w, snapshot } = await waitingAt(db, "implement", "AWAIT_APPROVAL");

    const { run: fresh } = await w.actions.restartRun(w.runId);

    expect(await w.run()).toMatchObject({ state: "CANCELLED", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
    expect(fresh.id).not.toBe(w.runId);
    expect(fresh).toMatchObject({ state: w.cfg.entryStage("issue-assigned"), wait_snapshot_id: null });
  });

  dbTest("Rewind on AWAIT_ANSWER stops the run at the Stage it names and deletes the snapshot once", async () => {
    // state verification
    const { db } = await freshDb();
    const { w, snapshot } = await waitingAt(db, "triage", "AWAIT_ANSWER");

    const { run: rewound } = await w.actions.rewindRun(w.runId, "triage", (await w.run()).state_seq);

    expect(rewound).toMatchObject({ state: "STOPPED", resume_state: "triage", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
    await w.actions.continueRun(w.runId);
    expect(await w.run()).toMatchObject({ state: "triage" });
    expect(w.sb.restores).toEqual([]);
  });

  dbTest("Stop then Rewind on AWAIT_APPROVAL deletes the snapshot Stop kept, once", async () => {
    // state verification
    const { db } = await freshDb();
    const { w, snapshot } = await waitingAt(db, "implement", "AWAIT_APPROVAL");
    await w.actions.stopRun(w.runId);

    await w.actions.rewindRun(w.runId, "implement", (await w.run()).state_seq);

    expect(await w.run()).toMatchObject({ state: "STOPPED", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });

  dbTest.each([false, true])("Rerun on AWAIT_APPROVAL (Revert %s; the run has no branch) runs the Stage again and deletes the snapshot once", async (revert) => {
    // state verification
    const { db } = await freshDb();
    const { w, snapshot } = await waitingAt(db, "implement", "AWAIT_APPROVAL");

    const { run: rerun } = await w.actions.rerunRun(w.runId, "implement", (await w.run()).state_seq, revert);

    expect(rerun).toMatchObject({ state: "implement", resume_state: null, wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
    expect(w.sb.restores).toEqual([]);
  });

  dbTest("Rewind with Revert on AWAIT_ANSWER (no branch) deletes the snapshot once", async () => {
    // state verification
    const { db } = await freshDb();
    const { w, snapshot } = await waitingAt(db, "triage", "AWAIT_ANSWER");

    await w.actions.rewindRun(w.runId, "triage", (await w.run()).state_seq, true);

    expect(await w.run()).toMatchObject({ state: "STOPPED", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });
});

describe("A run that ends while waiting deletes its snapshot", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  dbTest("the 7-day timeout escalates a question the factory ticked through, and deletes its snapshot", async () => {
    // state verification
    const { db } = await freshDb();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ENTERED);
    const { w, snapshot } = await waitingAt(db, "triage", "AWAIT_ANSWER");
    await tickedHourly(db, ENTERED, ENTERED + 7 * DAY_MS);

    vi.setSystemTime(ENTERED + 7 * DAY_MS + 60_000);
    await w.engine.tick();

    expect(await w.run()).toMatchObject({ state: "ESCALATED", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });

  dbTest("the 7-day timeout escalates an approval request the factory ticked through, and deletes its snapshot", async () => {
    // state verification
    const { db } = await freshDb();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ENTERED);
    const { w, snapshot } = await waitingAt(db, "implement", "AWAIT_APPROVAL");
    await tickedHourly(db, ENTERED, ENTERED + 7 * DAY_MS);

    vi.setSystemTime(ENTERED + 7 * DAY_MS + 60_000);
    await w.engine.tick();

    expect(await w.run()).toMatchObject({ state: "ESCALATED", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });

  dbTest("a closed issue ends a waiting run as REJECTED and deletes its snapshot", async () => {
    // state verification
    const { db } = await freshDb();
    const { w, snapshot } = await waitingAt(db, "implement", "AWAIT_APPROVAL");
    w.engine.ctx.intake.get = async () => ({ ...makeTicket(), state: "closed" as const });

    // The intake poll that tick() runs on its own interval; called directly here, since the setup's tick just ran it.
    await w.engine.intake();

    expect(await w.run()).toMatchObject({ state: "REJECTED", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });
});

describe("Downtime during a wait (engine.ts runningAgeS)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  dbTest("a 3-day outage during a question does not count toward its 7 days, and the wait escalates after 7 days of running time", async () => {
    // state verification
    const { db } = await freshDb();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ENTERED);
    const { w, snapshot } = await waitingAt(db, "triage", "AWAIT_ANSWER");
    await tickedHourly(db, ENTERED, ENTERED + 1 * DAY_MS);
    // The factory is off for 3 days; its next heartbeat stores the gap as downtime.
    await db.heartbeat(new Date(ENTERED + 4 * DAY_MS), DOWNTIME_GAP_S);
    await tickedHourly(db, ENTERED + 4 * DAY_MS, ENTERED + 7 * DAY_MS);

    // 7 days and a minute after entry, 3 of them down: 4 days of running time, so the wait holds.
    vi.setSystemTime(ENTERED + 7 * DAY_MS + 60_000);
    await w.engine.tick();
    expect(await w.run()).toMatchObject({ state: "AWAIT_ANSWER", wait_snapshot_id: snapshot });
    expect(w.sb.snapshotsDeleted).toEqual([]);

    // 10 days and a minute after entry: 7 days and a minute of running time, so it escalates.
    await tickedHourly(db, ENTERED + 7 * DAY_MS, ENTERED + 10 * DAY_MS);
    vi.setSystemTime(ENTERED + 10 * DAY_MS + 60_000);
    await w.engine.tick();
    expect(await w.run()).toMatchObject({ state: "ESCALATED", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });
});
