/**
 * Approval requests (AWAIT_APPROVAL, spec #178 ticket #187) beyond the feature's scenarios (approval-requests.test.ts):
 * blueprint `approvals` schema and definition validation, redaction of approval request text and decline notes,
 * restored sandbox `claude --continue` without token in create-time env, per-kind routing, empty note refusal,
 * stale stateSeq on decline, and snapshot deletion on cancel.
 */
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { NullNotifier } from "../src/adapters/notify.js";
import { assignmentFor } from "../src/blueprint.js";
import { load } from "../src/config.js";
import type { EngineCtx, StepCtx } from "../src/ctx.js";
import type { PgDb } from "../src/db.js";
import { Engine, RunChangedError } from "../src/engine.js";
import { RunActionError, routeRunActions } from "../src/engine-actions.js";
import { createPushBroker } from "../src/push-broker.js";
import { Redactor } from "../src/redact.js";
import { runPrompt } from "../src/run-views.js";
import { sandboxStart } from "../src/sandbox-runner.js";
import { doImplement, sandboxEntry, stageContext } from "../src/steps.js";
import { makeRemote, tmp } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import { variant } from "./engine-definition.js";
import { REDACTION, validate } from "./helpers.js";
import { moveRun, OAUTH, stepFor, usePostgres, world } from "./step-harness.js";
import { atStateSeq, enterWait, FACTORY, makeTicket, startWaits, Waits } from "./waits-harness.js";

const { dbTest, freshDb } = usePostgres("approval-waits.test.ts");

const SECRET = "sk-ant-abcdefghijklmnop";
const APPROVAL_CONTENT = { skill: "approval", kind: "content", text: "Review this text" };
const IMPLEMENT_DONE = {
  skill: "implement",
  status: "done",
  summary: "added subtract",
  commit_message: "Add subtract",
  notes: "",
};
const IMPLEMENT_OK = { ok: true, head_sha: "0123456789abcdef0123456789abcdef01234567", implement: {} };
const DAY_S = 24 * 60 * 60;

describe("blueprint.approvals schema and definition validation", () => {
  test("accepts content, tool use, and stage move with declared stage and terminal targets", () => {
    const dir = variant((factory) => {
      factory.blueprint.approvals = {
        content: { approve: "implement", decline: "plan" },
        "tool use": { approve: "verify" },
        "stage move": { approve: "implement", decline: "escalated" },
      };
    });
    const res = validate(dir);
    expect(res.returncode, res.stderr).toBe(0);
    const cfg = load(dir);
    expect(cfg.blueprint?.approvals).toEqual({
      content: { approve: "implement", decline: "plan" },
      "tool use": { approve: "verify" },
      "stage move": { approve: "implement", decline: "escalated" },
    });
  });

  test("rejects unknown approval kinds in both validate and definition load", () => {
    const dir = variant((factory) => {
      factory.blueprint.approvals = { deploy: { approve: "implement" } };
    });
    const res = validate(dir);
    expect(res.returncode).toBe(1);
    expect(res.stderr).toContain("deploy");
    expect(() => load(dir)).toThrow(/unknown approval kind 'deploy'/);
  });

  test("rejects undeclared approve and decline route targets in both validate and definition load", () => {
    const badApprove = variant((factory) => {
      factory.blueprint.approvals = { content: { approve: "nonexistent-stage" } };
    });
    const resApprove = validate(badApprove);
    expect(resApprove.returncode).toBe(1);
    expect(resApprove.stderr).toContain("nonexistent-stage");
    expect(() => load(badApprove)).toThrow(/nonexistent-stage/);

    const badDecline = variant((factory) => {
      factory.blueprint.approvals = { "tool use": { decline: "ghost-stage" } };
    });
    const resDecline = validate(badDecline);
    expect(resDecline.returncode).toBe(1);
    expect(resDecline.stderr).toContain("ghost-stage");
    expect(() => load(badDecline)).toThrow(/ghost-stage/);
  });

  test("factory.yaml with approvals fails schema check on unknown outcome key", () => {
    const dir = variant((factory) => {
      factory.blueprint.approvals = { content: { reject: "implement" } };
    });
    const res = validate(dir);
    expect(res.returncode).toBe(1);
    expect(res.stderr).toContain(join("factory.yaml"));
    expect(() => load(dir)).toThrow(/unknown key 'reject'/);
  });
});

describe("Approval requests (AWAIT_APPROVAL)", () => {
  dbTest("the approval request text and the decline note are redacted wherever stored or shown", async () => {
    const { db } = await freshDb();
    const w = await startWaits(db, "spec");
    await enterWait(w, "AWAIT_APPROVAL", { skill: "approval", kind: "content", text: `Publish key ${SECRET}?` });

    const redactor = w.engine.ctx.redactor;
    const prompt = runPrompt(await w.run(), await db.states(w.runId), await db.stepsForRun(w.runId), (text) =>
      redactor.text(text),
    );
    expect(prompt).toEqual({
      kind: "approval_request",
      stage: "spec",
      approvalKind: "content",
      text: "Publish key [REDACTED]?",
    });
    expect((await w.lastTransition()).reason).not.toContain(SECRET);

    await w.actions.declineRun(w.runId, (await w.run()).state_seq, `Remove ${SECRET} first`);

    const run = await w.run();
    expect(run.state).toBe("spec");
    expect((await w.lastTransition()).reason).toBe("the operator declined: Remove [REDACTED] first");
    expect(JSON.stringify(run.feedback)).not.toContain(SECRET);
    expect(run.feedback).toMatchObject({ source: "decline", stage: "spec", note: "Remove [REDACTED] first" });
  });

  dbTest(
    "approving restores the sandbox with empty create-time env and keeps snapshot until resumed step ends",
    async () => {
      const { db } = await freshDb();
      const w = await startWaits(db, "implement");
      await enterWait(w, "AWAIT_APPROVAL", APPROVAL_CONTENT);
      const snapshot = w.sb.snapshots[0]!.snapshot;
      expect((await w.run()).wait_snapshot_id).toBe(snapshot);

      await w.actions.approveRun(w.runId, (await w.run()).state_seq);

      const run = await w.run();
      const step = await db.currentStep(run);
      const restored = w.sb.restores[0]!.sandbox;
      expect(step).toMatchObject({ state: "implement", status: "running", sandbox_id: restored });
      expect(w.sb.restoreOpts[0]).toMatchObject({
        env: {},
        metadata: { "factory-run": w.runId, "factory-step": step!.id },
      });
      expect(run.wait_snapshot_id).toBe(snapshot);
      expect(w.sb.snapshotsDeleted).toEqual([]);

      await w.engine.tick();
      await w.submit(IMPLEMENT_DONE);
      expect((await w.run()).wait_snapshot_id).toBeNull();
      expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
    },
  );

  dbTest("approving a kind with no blueprint route resumes the asking Stage", async () => {
    const { db } = await freshDb();
    const w = await startWaits(db, "spec");
    await enterWait(w, "AWAIT_APPROVAL", { skill: "approval", kind: "tool use", text: "Run database migration?" });
    const snapshot = w.sb.snapshots[0]!.snapshot;

    await w.actions.approveRun(w.runId, (await w.run()).state_seq);

    expect((await w.run()).state).toBe("spec");
    expect(w.sb.restores).toEqual([{ snapshot, sandbox: expect.any(String) }]);
  });

  dbTest("declining with empty note or stale stateSeq is refused without moving the run", async () => {
    const { db } = await freshDb();
    const w = await startWaits(db, "spec");
    await enterWait(w, "AWAIT_APPROVAL", { skill: "approval", kind: "stage move", text: "Move to implement?" });
    await atStateSeq(w, "AWAIT_APPROVAL", 5);

    await expect(w.actions.declineRun(w.runId, 5, "   ")).rejects.toMatchObject({ kind: "invalid" });
    await expect(w.actions.declineRun(w.runId, 4, "stale note")).rejects.toBeInstanceOf(RunActionError);
    expect((await w.run()).state).toBe("AWAIT_APPROVAL");
  });

  dbTest("cancelling a run in AWAIT_APPROVAL deletes its snapshot", async () => {
    const { db } = await freshDb();
    const w = await startWaits(db, "implement");
    await enterWait(w, "AWAIT_APPROVAL", APPROVAL_CONTENT);
    const snapshot = w.sb.snapshots[0]!.snapshot;

    await w.actions.cancelRun(w.runId, (await w.run()).state_seq);

    expect(await w.run()).toMatchObject({ state: "CANCELLED", wait_snapshot_id: null });
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
  });

  dbTest(
    "a decline note is spent when its Stage succeeds, so a later entry into that Stage does not repeat it",
    async () => {
      const { db } = await freshDb();
      const w = await startWaits(db, "implement");
      await enterWait(w, "AWAIT_APPROVAL", APPROVAL_CONTENT);
      await w.actions.declineRun(w.runId, (await w.run()).state_seq, "Use subtract, not minus");
      expect(await w.run()).toMatchObject({ state: "implement", feedback: { source: "decline", stage: "implement" } });

      await w.startWorker();
      await w.submit(IMPLEMENT_OK);
      expect((await w.run()).state).toBe("verify");

      // A route back that is not a fix attempt is a plain move: it does not replace the run's feedback.
      await w.engine.move(await w.run(), "implement", "sent back to implement", null);
      const back = await w.run();
      expect(back.state).toBe("implement");
      const stage = stageContext({ cfg: w.cfg } as unknown as StepCtx, assignmentFor(w.cfg, "implement"));
      const prompt = w.cfg.emit("stage-prompt", back, { stage });
      expect(prompt).not.toContain("Your approval request was declined");
      expect(prompt).not.toContain("Use subtract, not minus");
    },
  );

  dbTest(
    "a decline note still holds after the re-run Stage asks a wait, since that Stage has not succeeded",
    async () => {
      const { db } = await freshDb();
      const w = await startWaits(db, "implement");
      await enterWait(w, "AWAIT_APPROVAL", APPROVAL_CONTENT);
      await w.actions.declineRun(w.runId, (await w.run()).state_seq, "Use subtract, not minus");

      // The re-run Stage's step submits a wait request before it succeeds: the note stays the run's feedback.
      await enterWait(w, "AWAIT_APPROVAL", APPROVAL_CONTENT);
      expect(await w.run()).toMatchObject({
        state: "AWAIT_APPROVAL",
        feedback: { source: "decline", stage: "implement" },
      });
    },
  );
});

describe("the timeout of a wait with no entry in timeouts_minutes", () => {
  test("AWAIT_APPROVAL and AWAIT_ANSWER default to 7 days, other states keep 60 minutes", () => {
    const dir = variant((factory) => {
      delete factory.timeouts_minutes.AWAIT_APPROVAL;
      delete factory.timeouts_minutes.AWAIT_ANSWER;
      delete factory.timeouts_minutes.AWAIT_PLAN_APPROVAL;
    });
    const cfg = load(dir);
    expect(cfg.timeoutS("AWAIT_APPROVAL")).toBe(7 * DAY_S);
    expect(cfg.timeoutS("AWAIT_ANSWER")).toBe(7 * DAY_S);
    expect(cfg.timeoutS("AWAIT_PLAN_APPROVAL")).toBe(60 * 60);
  });

  test("a value the definition lists wins over the 7-day default", () => {
    const dir = variant((factory) => {
      factory.timeouts_minutes.AWAIT_APPROVAL = 5;
    });
    expect(load(dir).timeoutS("AWAIT_APPROVAL")).toBe(5 * 60);
  });
});

describe("the step an approved request resumes", () => {
  test("adopts the restored sandbox and continues with claude --continue and token only on command", async () => {
    const w = await world("implement");
    w.results.implement = () => APPROVAL_CONTENT;
    const asked = await doImplement(w.ctx, w.run, stepFor(w));
    expect(asked).toEqual({ ...APPROVAL_CONTENT, snapshot_id: "snap-sb-1-1" });

    w.results.implement = () => IMPLEMENT_DONE;
    const feedback = {
      source: "wait",
      wait: "AWAIT_APPROVAL",
      stage: "implement",
      request: "[content] Review this text",
      reply: "Approved",
    };
    const run = moveRun(w, "implement", { wait_snapshot_id: asked.snapshot_id, feedback });
    const pending = stepFor(w, { id: "run-1-s2-t1" });
    const sid = await w.sb.restore(asked.snapshot_id as string, sandboxStart(w.ctx.cfg, run, pending));
    const step = stepFor(w, { id: "run-1-s2-t1", sandbox_id: sid });

    await doImplement(w.ctx, run, step, sandboxEntry(run, step));

    const call = w.agentCalls.at(-1)!;
    expect(call.sandbox).toBe(sid);
    expect(call.command).toContain("claude -p --continue ");
    expect(call.command).toContain("Approved");
    expect(call.envs.CLAUDE_CODE_OAUTH_TOKEN).toBe(OAUTH);
    expect(JSON.stringify(w.sb.restoreOpts)).not.toContain(OAUTH);
    expect(w.sb.deleted).toContain(sid);
  });
});

/** The head commit of the run in the approval-waits scenarios: its passing verdict names it. */
const DELIVERED_SHA = "0123456789abcdef0123456789abcdef01234567";

/**
 * A run in `implement` waiting in a content approval request whose `route` (approve or decline) leads to `done`, with a passing
 * verdict on its head commit: the terminal route that delivers the change. waits-harness fixes its approvals to `implement`, so
 * this builds the same run on a definition whose route is `done`.
 */
async function waitingForDone(db: PgDb, route: "approve" | "decline"): Promise<{ w: Waits; snapshot: string }> {
  const cfg = load(
    variant((factory) => {
      factory.blueprint.approvals = { content: { [route]: "done" } };
    }),
  );
  const { remote } = makeRemote();
  const dataDir = tmp("factory-data-");
  const sb = new LocalSandboxes(() => undefined);
  const ctx = {
    cfg,
    db,
    execute: async () => undefined,
    redactor: new Redactor(REDACTION),
    intake: { poll: async () => [], get: async () => makeTicket(), comment: async () => "" },
    notifier: new NullNotifier(),
    sandboxes: sb,
    gitRemote: () => remote,
    dataDir,
    pushBroker: createPushBroker({ db, cfg, gitRemote: () => remote, dataDir }),
  } as unknown as EngineCtx;
  const engine = new Engine(ctx);
  const run = await db.createRun("run-1", FACTORY, makeTicket(), "v", "issue-assigned");
  if (!run) throw new Error("the run was not created");
  await db.transition(run.id, "implement", "entered for the test");
  const w = new Waits(cfg, db, sb, engine, routeRunActions([engine]), run.id);
  await enterWait(w, "AWAIT_APPROVAL", APPROVAL_CONTENT);
  await db.updateRun(run.id, {
    head_sha: DELIVERED_SHA,
    verdict: { verdict: "pass", commit_sha: DELIVERED_SHA, tamper_check: "clean", summary: "ok", checks: [] },
  });
  expect(sb.snapshots).toHaveLength(1);
  return { w, snapshot: sb.snapshots[0]!.snapshot };
}

describe("approve or decline routed to done (the terminal route that delivers the change)", () => {
  for (const route of ["approve", "decline"] as const) {
    dbTest(
      `${route} to done clears the wait snapshot and deletes it once, in the move that delivers the change`,
      async () => {
        const { db } = await freshDb();
        const { w, snapshot } = await waitingForDone(db, route);

        if (route === "approve") await w.actions.approveRun(w.runId, (await w.run()).state_seq);
        else await w.actions.declineRun(w.runId, (await w.run()).state_seq, "Looks finished");

        expect(await w.run()).toMatchObject({ state: "OPEN_PR", wait_snapshot_id: null });
        expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
      },
    );

    dbTest(
      `${route} to done that loses the run to a newer transition keeps the wait snapshot and does not delete it`,
      async () => {
        const { db } = await freshDb();
        const { w, snapshot } = await waitingForDone(db, route);
        const stale = await w.run();
        // A newer transition moves the run on after the operator read it: the route's move is refused.
        await w.atSeq(stale.state_seq + 1);

        const attempt =
          route === "approve"
            ? w.engine.approveApproval(stale, "the operator approved")
            : w.engine.declineApproval(stale, "Looks finished", "the operator declined");
        await expect(attempt).rejects.toBeInstanceOf(RunChangedError);

        expect(await w.run()).toMatchObject({ state: "AWAIT_APPROVAL", wait_snapshot_id: snapshot });
        expect(w.sb.snapshotsDeleted).toEqual([]);
      },
    );
  }
});
