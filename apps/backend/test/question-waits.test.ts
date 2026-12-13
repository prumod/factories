/**
 * Questions (AWAIT_ANSWER, spec #178 ticket #189) beyond the feature's scenarios (questions.test.ts): the rework limit reached
 * through a Question alone, redaction of the Question and its answer, what the resumed step starts with, and the snapshot of a
 * run that ends while it waits. Real engine on a real Postgres (waits-harness.ts); only the sandboxes are fake.
 */
import { describe, expect } from "vitest";

import { RunActionError } from "../src/engine-actions.js";
import { runPrompt } from "../src/run-views.js";
import { usePostgres } from "./step-harness.js";
import { atStateSeq, enterWait, startWaits } from "./waits-harness.js";

const { dbTest, freshDb } = usePostgres("question-waits.test.ts");

/** A value the definition's redaction policy (helpers.ts REDACTION) masks. */
const SECRET = "sk-ant-abcdefghijklmnop";
const PLAN = {
  skill: "plan",
  summary: "Rework",
  steps: ["write it"],
  files: ["src/index.js"],
  tests: ["test/index.test.js"],
  risk: "low",
};
const SEND_BACK = { skill: "transition", route: "spec", reason: "The plan needs rework" };
const QUESTION = { skill: "question", prompt: "Which API version should the change target?", choices: ["v1", "v2"] };

describe("Questions (AWAIT_ANSWER)", () => {
  dbTest(
    "an answer after which the Foreman sends work back to its Stage, at that Stage's Rework limit, escalates and deletes the snapshot once",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = await startWaits(db, "spec");
      // The first send-back spends the spec Stage's Rework limit of 1.
      await w.startWorker();
      await w.submit(PLAN);
      await w.submit(SEND_BACK);
      expect((await w.run()).state).toBe("spec");
      await enterWait(w, "AWAIT_ANSWER", QUESTION);
      const snapshot = w.sb.snapshots[0]!.snapshot;
      await w.actions.answerRun(w.runId, "v1", (await w.run()).state_seq);
      await w.engine.tick();

      await w.submit(PLAN);
      await w.submit(SEND_BACK);

      const run = await w.run();
      expect(run.state).toBe("ESCALATED");
      expect((await w.lastMove()).reason).toContain("reached its rework limit of 1");
      expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
      expect(run.wait_snapshot_id).toBeNull();
    },
  );

  dbTest(
    "an answer adds nothing to the Stage's Rework count: the Foreman's Transition back after it counts once, and the next one escalates",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = await startWaits(db, "spec");
      await enterWait(w, "AWAIT_ANSWER", QUESTION);

      await w.actions.answerRun(w.runId, "v1", (await w.run()).state_seq);
      expect(await db.reworkCount(w.runId, "spec")).toBe(0);
      await w.engine.tick();
      await w.submit(PLAN);
      await w.submit(SEND_BACK);

      expect((await w.run()).state).toBe("spec");
      expect(await db.reworkCount(w.runId, "spec")).toBe(1);

      await w.startWorker();
      await w.submit(PLAN);
      await w.submit(SEND_BACK);

      expect((await w.run()).state).toBe("ESCALATED");
      expect((await w.lastMove()).reason).toContain("reached its rework limit of 1");
    },
  );

  dbTest("the Question, its choices and the answer are redacted wherever the run keeps or shows them", async () => {
    // state verification
    const { db } = await freshDb();
    const w = await startWaits(db, "triage");
    await enterWait(w, "AWAIT_ANSWER", {
      skill: "question",
      prompt: `Is ${SECRET} the key?`,
      choices: [`use ${SECRET}`, "rotate it"],
    });
    const redactor = w.engine.ctx.redactor;
    const prompt = runPrompt(await w.run(), await db.states(w.runId), await db.stepsForRun(w.runId), (text) =>
      redactor.text(text),
    );
    expect(prompt).toEqual({
      kind: "question",
      stage: "triage",
      prompt: "Is [REDACTED] the key?",
      choices: ["use [REDACTED]", "rotate it"],
    });
    expect((await w.lastMove()).reason).not.toContain(SECRET);

    await w.actions.answerRun(w.runId, `rotate ${SECRET}`, (await w.run()).state_seq);

    const run = await w.run();
    expect((await w.lastMove()).reason).toBe("the operator answered: rotate [REDACTED]");
    expect(JSON.stringify(run.feedback)).not.toContain(SECRET);
    expect(run.feedback).toMatchObject({
      source: "wait",
      wait: "AWAIT_ANSWER",
      stage: "triage",
      reply: "rotate [REDACTED]",
    });
  });

  dbTest(
    "the answer starts the asking Stage's step in a sandbox restored from the snapshot, with no token in its create-time env",
    async () => {
      // communication verification
      const { db } = await freshDb();
      const w = await startWaits(db, "triage");
      await enterWait(w, "AWAIT_ANSWER", QUESTION);
      const snapshot = w.sb.snapshots[0]!.snapshot;
      expect((await w.run()).wait_snapshot_id).toBe(snapshot);

      await w.actions.answerRun(w.runId, "v2", (await w.run()).state_seq);

      const run = await w.run();
      const step = await db.currentStep(run);
      const restored = w.sb.restores[0]!.sandbox;
      expect(step).toMatchObject({ state: "triage", status: "running", sandbox_id: restored });
      expect(w.sb.restoreOpts[0]).toMatchObject({
        env: {},
        metadata: { "factory-run": w.runId, "factory-step": step!.id },
      });
      // The snapshot stays until the resumed step ends: a retry restores from it.
      expect(run.wait_snapshot_id).toBe(snapshot);
      expect(w.sb.snapshotsDeleted).toEqual([]);
    },
  );

  dbTest(
    "a resumed Stage whose Worker asks again waits on the new snapshot, and the one it resumed from is deleted",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = await startWaits(db, "triage");
      await enterWait(w, "AWAIT_ANSWER", QUESTION);
      const first = w.sb.snapshots[0]!.snapshot;
      await w.actions.answerRun(w.runId, "v2", (await w.run()).state_seq);
      await w.engine.tick();
      w.sandboxId = w.sb.restores[0]!.sandbox;

      await w.submit({ skill: "question", prompt: "Keep the v1 route?" });

      const run = await w.run();
      expect(run.state).toBe("AWAIT_ANSWER");
      expect(w.sb.snapshotsDeleted).toEqual([first]);
      expect(w.sb.snapshots.at(-1)).toEqual({ sandbox: w.sandboxId, snapshot: run.wait_snapshot_id });
      expect(runPrompt(run, await db.states(w.runId), await db.stepsForRun(w.runId), (text) => text)).toMatchObject({
        kind: "question",
        prompt: "Keep the v1 route?",
        choices: [],
      });
    },
  );

  dbTest(
    "a Question without a snapshot still resumes the asking Stage: its step starts fresh on the next tick",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = await startWaits(db, "spec");
      // A Worker that asked without a sandbox (none was recorded): nothing to snapshot.
      const run = await w.run();
      const step = await db.createStep(run, "planner", "claude-sonnet-5-5", 1, "claude");
      await db.claimStep(step!.id);
      await w.submit({ skill: "question", prompt: "Which API version should the change target?" });
      expect(await w.run()).toMatchObject({ state: "AWAIT_ANSWER", wait_snapshot_id: null });

      await w.actions.answerRun(w.runId, "v2", (await w.run()).state_seq);

      expect((await w.run()).state).toBe("spec");
      expect(w.sb.restores).toEqual([]);
      expect(await db.currentStep(await w.run())).toBeNull();
    },
  );

  dbTest("an empty answer is refused and changes nothing", async () => {
    // state verification
    const { db } = await freshDb();
    const w = await startWaits(db, "triage");
    await enterWait(w, "AWAIT_ANSWER", QUESTION);
    await atStateSeq(w, "AWAIT_ANSWER", 3);

    await expect(w.actions.answerRun(w.runId, "  ", 3)).rejects.toMatchObject({ kind: "invalid" });
    await expect(w.actions.answerRun(w.runId, "v2", 3)).resolves.toBeTruthy();
    await expect(w.actions.answerRun(w.runId, "v2", 3)).rejects.toBeInstanceOf(RunActionError);
    expect(w.sb.restores).toHaveLength(1);
  });

  dbTest("a run cancelled while it waits for an answer deletes its snapshot", async () => {
    // state verification
    const { db } = await freshDb();
    const w = await startWaits(db, "triage");
    await enterWait(w, "AWAIT_ANSWER", QUESTION);
    const snapshot = w.sb.snapshots[0]!.snapshot;

    await w.actions.cancelRun(w.runId, (await w.run()).state_seq);

    expect(await w.run()).toMatchObject({ state: "CANCELLED", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });
});
