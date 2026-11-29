/**
 * features/waits/questions.feature (spec #178) as application tests, one per scenario. Red until AWAIT_ANSWER exists: each test fails
 * at the first assertion of the missing behavior, after its setup has run. Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh).
 */
import { afterEach, describe, expect, vi } from "vitest";

import { RunActionError } from "../src/engine-actions.js";
import { usePostgres } from "./step-harness.js";
import { atStateSeq, DAY_MS, enterWait, startWaits, tickedHourly } from "./waits-harness.js";

const { dbTest, freshDb } = usePostgres("questions.test.ts");

const TRIAGE_ACCEPT = {
  skill: "triage",
  decision: "accept",
  summary: "clear",
  deliverable: "A subtract function",
  verification: "unit test",
};
const PLAN_BACK_TO_SPEC = {
  skill: "plan",
  summary: "Rework",
  steps: ["write it"],
  files: ["src/index.js"],
  tests: ["test/index.test.js"],
  risk: "low",
  route: "spec",
};
const QUESTION = { skill: "question", prompt: "Which API version should the change target?", choices: ["v1", "v2"] };

describe("Questions (features/waits/questions.feature)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  dbTest("Worker asks a question with options and releases the sandbox", async () => {
    // state verification
    const { db } = await freshDb();
    const w = await startWaits(db, "triage");

    await w.startWorker();
    await w.submit(QUESTION);

    expect((await w.run()).state).toBe("AWAIT_ANSWER");
    expect(w.sb.snapshots).toEqual([{ sandbox: w.sandboxId, snapshot: expect.any(String) }]);
    expect(w.sb.deleted).toContain(w.sandboxId);
    expect(await w.prompt()).toMatchObject({ kind: "question" });
    expect(JSON.stringify(await w.prompt())).toContain("v2");
  });

  dbTest("Owner or Member answers a Question with a chosen option", async () => {
    // communication verification
    const { db } = await freshDb();
    const w = await startWaits(db, "triage");
    await enterWait(w, "AWAIT_ANSWER", QUESTION);
    await atStateSeq(w, "AWAIT_ANSWER", 3);
    const snapshot = w.sb.snapshots[0]!.snapshot;

    await w.actions.answerRun(w.runId, "v2", 3);

    expect((await w.run()).state).toBe("triage");
    expect(w.sb.restores).toEqual([{ snapshot, sandbox: expect.any(String) }]);
    await w.engine.tick();
    await w.submit(TRIAGE_ACCEPT);
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });

  dbTest("Owner or Member answers a Question in free text", async () => {
    // result verification
    const { db } = await freshDb();
    const w = await startWaits(db, "spec");
    await enterWait(w, "AWAIT_ANSWER", { skill: "question", prompt: "Which API version should the change target?" });
    await atStateSeq(w, "AWAIT_ANSWER", 3);

    await w.actions.answerRun(w.runId, "Use v2, and keep the v1 route working", 3);

    expect((await w.run()).state).toBe("spec");
    expect((await w.lastTransition()).reason).toContain("Use v2, and keep the v1 route working");
  });

  dbTest("Question answer that sends work back counts toward the target Stage's Rework limit", async () => {
    // state verification
    const { db } = await freshDb();
    const w = await startWaits(db, "spec");
    await enterWait(w, "AWAIT_APPROVAL", { skill: "approval", kind: "stage move", text: "Move on to implement?" });
    await atStateSeq(w, "AWAIT_APPROVAL", 4);
    await w.actions.declineRun(w.runId, 4, "first note");
    await enterWait(w, "AWAIT_ANSWER", QUESTION);
    await atStateSeq(w, "AWAIT_ANSWER", 6);
    await w.actions.answerRun(w.runId, "v1", 6);

    await w.engine.tick();
    await w.submit(PLAN_BACK_TO_SPEC);

    expect((await w.run()).state).toBe("ESCALATED");
  });

  dbTest("Stale stateSeq on a Question answer is refused", async () => {
    // state verification
    const { db } = await freshDb();
    const w = await startWaits(db, "triage");
    await enterWait(w, "AWAIT_ANSWER", QUESTION);
    await atStateSeq(w, "AWAIT_ANSWER", 4);

    await expect(w.actions.answerRun(w.runId, "v2", 3)).rejects.toBeInstanceOf(RunActionError);
    expect((await w.run()).state).toBe("AWAIT_ANSWER");
  });

  dbTest("Unanswered Question escalates after 7 days", async () => {
    // state verification
    const { db } = await freshDb();
    const entered = Date.parse("2026-11-01T09:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(entered);
    const w = await startWaits(db, "triage");
    await enterWait(w, "AWAIT_ANSWER", QUESTION);
    const snapshot = w.sb.snapshots[0]!.snapshot;
    await tickedHourly(db, entered, entered + 7 * DAY_MS);
    vi.setSystemTime(entered + 7 * DAY_MS + 60_000);

    await w.engine.tick();

    expect((await w.run()).state).toBe("ESCALATED");
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });
});
