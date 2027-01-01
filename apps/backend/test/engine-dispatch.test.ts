/**
 * The engine starts each step itself: it claims the pending step and runs it in the background.
 * These cases cover the engine's moves with a fake store. test/engine-db.test.ts runs the
 * engine against Postgres.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse, stringify } from "yaml";

import { load } from "../src/config.js";
import type { Config, GitHubFolder } from "../src/config.js";
import type { EngineCtx } from "../src/ctx.js";
import type { Db, Run, RunFields, RunState, StakeAttachment, Step } from "../src/db.js";
import { Engine } from "../src/engine.js";
import type { NoticePart } from "../src/engine.js";
import { eventId } from "../src/event-id.js";
import { createEngineBus } from "../src/event-subscribers.js";
import type { EventRow } from "../src/events.js";
import { copyEngineDefinition, ENGINE_DEF } from "./engine-definition.js";

type Dict = Record<string, any>;
type Write = [kind: string, ...rest: Array<unknown>];

/** A store whose every method throws unless the test gives it one (monkeypatch in the Python test). */
function fakeDb(writes: Array<Write>, over: Partial<Db> = {}): Db {
  const base: Partial<Db> = {
    currentStep: async () => null,
    runningSteps: async () => [],
    followUps: async () => [],
    states: async () => [],
    recordCommentDelivery: async () => true,
    updateRun: async (rid, fields) => void writes.push(["run", rid, fields]),
    q: async (sql: string, ...args: Array<unknown>) => {
      writes.push(["q", sql, args]);
      return [];
    },
    claimStep: async (id: string) => {
      writes.push(["claim", id]);
      return true;
    },
    ...over,
  };
  return new Proxy(base as Db, {
    get(target, prop) {
      if (prop in target) return (target as any)[prop];
      return () => {
        throw new Error(`unexpected db.${String(prop)}`);
      };
    },
  });
}

function makeEngine(over: Partial<Db> = {}) {
  const writes: Array<Write> = [];
  const started: Array<string> = [];
  const execute = async (_ctx: unknown, stepId: string) => void started.push(stepId);
  // Identity redactor: the engine redacts every reason it stores; a test that needs real redaction sets its own.
  const ctx = {
    cfg: load(ENGINE_DEF),
    db: fakeDb(writes, over),
    execute,
    redactor: { text: (s: string) => s },
  } as unknown as EngineCtx;
  return { eng: new Engine(ctx), started, writes, ctx };
}

function runRow(over: Dict = {}): Run {
  return {
    id: "r1",
    state: "triage",
    ticket: { ref: "acme/api#1", title: "t", url: "https://example.test/1", body: "b" },
    ...over,
  } as unknown as Run;
}

describe("starting steps", () => {
  test("start claims the step, then runs it in the background", async () => {
    const { eng, started, writes } = makeEngine();
    await eng.start({ id: "s1" });
    await Promise.all(eng.inflight);
    expect(writes).toEqual([["claim", "s1"]]);
    expect(started).toEqual(["s1"]);
  });

  test("a step someone else already claimed is not run again", async () => {
    const { eng, started } = makeEngine({ claimStep: async () => false });
    await eng.start({ id: "s1" });
    expect(started).toEqual([]);
  });

  test("engine has one step driver", () => {
    // Python: the constructor's only parameter is ctx. The step executor travels in it (ctx.execute).
    expect(Engine.length).toBe(1);
  });

  test("invalidated verdict verifies the new head within the fix budget", async () => {
    const { eng } = makeEngine();
    const moves: Array<[string, Dict]> = [];
    const escalations: Array<string> = [];
    eng.move = async (_run, state, _reason, _attempt = null, f = {}) => void moves.push([state, f]);
    eng.escalate = async (_run, reason) => void escalations.push(reason);
    const limit = eng.ctx.cfg.limit("max_fix_attempts");
    const out = { invalidated: true, remote_sha: "new", reason: "verdict is for old, branch head is new" };
    await eng.reverifyOrEscalate(runRow({ fix_attempts: 0 }), out);
    expect(moves).toEqual([["verify", { head_sha: "new", fix_attempts: 1 }]]);
    await eng.reverifyOrEscalate(runRow({ fix_attempts: limit }), out);
    expect(moves.length === 1 && escalations.length === 1).toBe(true);
  });

  test("deleted branch goes back to implement", async () => {
    const { eng } = makeEngine();
    const fixes: Array<string> = [];
    eng.fixOrEscalate = async (_run, fb) => void fixes.push(fb.source);
    await eng.reverifyOrEscalate(runRow({ fix_attempts: 0 }), { invalidated: true, remote_sha: null, reason: "gone" });
    expect(fixes).toEqual(["open_pr"]);
  });

  test("comments and notices are redacted", async () => {
    const { eng } = makeEngine();
    const posted: Array<string> = [];
    const sent: Array<string> = [];
    eng.ctx.redactor = { text: (s) => s.replaceAll("tok-secret", "[REDACTED]") };
    eng.ctx.intake = { comment: async (_ref: string, _key: string, body: string) => void posted.push(body) } as any;
    eng.ctx.notifier = { notify: async (...a: Array<string>) => void sent.push(a.at(-1)!) };
    const run = { id: "r1", issue_ref: "acme/api#1", ticket: { url: "u" } } as unknown as Run;
    await eng.comment(run, "k", "question: tok-secret?");
    const [notice] = eng.notice(run, eng.ctx.cfg.notifyEvents[0]!, "found tok-secret");
    await createEngineBus(eng.ctx).deliver({
      id: eventId(run.id, notice!.kind, notice!.subject),
      run_id: run.id,
      ...notice!,
      created_at: new Date(),
      delivered_at: null,
      attempts: 0,
      last_error: null,
    });
    expect(posted).toEqual(["question: [REDACTED]?"]);
    expect(sent).toEqual(["found [REDACTED]"]);
  });
});

// ---- beyond the Python tests: the engine's decisions with a fake store ----

interface Calls {
  moves: Array<[state: string, reason: string, attempt: number | null, fields: Dict]>;
  escalations: Array<string>;
  finishes: Array<[state: string, reason: string, explain: boolean]>;
  fixes: Array<[feedback: Dict, reason: string]>;
  comments: Array<[key: string, body: string]>;
  notices: Array<[event: string, message: string | Array<NoticePart>, key: string]>;
  reverifies: Array<Dict>;
}

/** An engine whose moves and side effects are recorded instead of run. */
function spyEngine(over: Partial<Db> = {}, cfgRaw: Dict = {}) {
  const made = makeEngine(over);
  const { eng } = made;
  Object.assign(eng.ctx.cfg.raw, cfgRaw);
  const calls: Calls = {
    moves: [],
    escalations: [],
    finishes: [],
    fixes: [],
    comments: [],
    notices: [],
    reverifies: [],
  };
  eng.move = async (_run, state, reason, attempt = null, fields = {}) =>
    void calls.moves.push([state, reason, attempt, fields]);
  eng.escalate = async (_run, reason) => void calls.escalations.push(reason);
  eng.finish = async (_run, state, reason, explain) => void calls.finishes.push([state, reason, explain]);
  eng.comment = async (_run, key, body) => void calls.comments.push([key, body]);
  eng.notice = (_run, event, message, key = "") => {
    calls.notices.push([event, message, key]);
    return [];
  };
  return { ...made, calls };
}

function stepRow(outcome: Dict, over: Partial<Step> = {}): Step {
  return { id: "r1-s3-t1", status: "succeeded", outcome, state_seq: 3, try: 1, ...over } as Step;
}

describe("on_success", () => {
  const run = (state: string, over: Dict = {}) =>
    runRow({ state, state_seq: 3, fix_attempts: 0, issue_ref: "acme/api#1", ...over });

  test("TRIAGE accept posts the deliverable once per state_seq, then moves to PLAN", async () => {
    const { eng, calls } = spyEngine();
    await eng.onSuccess(
      run("triage"),
      stepRow({ decision: "accept", summary: "ok", deliverable: "D", verification: "V", route: "plan" }),
    );
    expect(calls.comments.map((c) => c[0])).toEqual(["r1:comment:triage:3"]);
    expect(calls.comments[0]![1]).toContain("**Deliverable:** D");
    expect(calls.moves).toEqual([["plan", "ok", null, {}]]);
  });

  test("PLAN stores the plan and moves to IMPLEMENT without resetting fix_attempts", async () => {
    const { eng, calls, writes } = spyEngine();
    const plan = { summary: "s", steps: ["a"], files: ["f"], risk: "low", route: "implement" };
    await eng.onSuccess(run("plan"), stepRow(plan));
    expect(writes).toContainEqual(["run", "r1", { plan }]);
    expect(calls.comments).toEqual([]);
    expect(calls.moves).toEqual([["implement", "s", 1, { feedback: null }]]);
  });

  test("IMPLEMENT ok moves to VERIFY with the short head sha", async () => {
    const { eng, calls } = spyEngine();
    await eng.onSuccess(run("implement"), stepRow({ ok: true, head_sha: "0123456789abcdef" }));
    expect(calls.moves).toEqual([["verify", "implement finished", null, {}]]);
  });

  test("IMPLEMENT not ok goes to the fix loop with the implement feedback", async () => {
    const { eng, calls } = spyEngine();
    await eng.onSuccess(run("implement"), stepRow({ ok: false, reason: "tests fail", implement: { x: 1 } }));
    expect(calls.moves).toEqual([
      [
        "implement",
        "fix attempt 1: implement: tests fail",
        2,
        { fix_attempts: 1, feedback: { source: "implement", reason: "tests fail", implement: { x: 1 } } },
      ],
    ]);
  });

  test("VERIFY pass with an unaided attachment goes to GRADE", async () => {
    const { eng, calls } = spyEngine({
      attachmentsForRun: async () => [{ kind: "enforced" }, { kind: "unaided" }] as Array<StakeAttachment>,
    });
    await eng.onSuccess(
      run("verify", { head_sha: "abcdef0123456789abcdef0123456789abcdef01" }),
      stepRow({ verdict: "pass", commit_sha: "abcdef0123456789abcdef0123456789abcdef01", route: "done" }),
    );
    expect(calls.moves).toEqual([["GRADE", "verify finished", null, {}]]);
  });

  test("VERIFY pass with only enforced attachments skips GRADE", async () => {
    const { eng, calls } = spyEngine({
      attachmentsForRun: async () => [{ kind: "enforced" }] as Array<StakeAttachment>,
    });
    await eng.onSuccess(
      run("verify", { head_sha: "abcdef0123456789abcdef0123456789abcdef01" }),
      stepRow({ verdict: "pass", commit_sha: "abcdef0123456789abcdef0123456789abcdef01", route: "done" }),
    );
    expect(calls.moves).toEqual([["OPEN_PR", "verify finished", null, {}]]);
  });

  test("VERIFY appends the verdict to the history and passes to OPEN_PR", async () => {
    const { eng, calls, writes } = spyEngine({ attachmentsForRun: async () => [] });
    const v = {
      step_id: "r1-s3-t1",
      verdict: "pass",
      commit_sha: "abcdef0123456789abcdef0123456789abcdef01",
      tamper_check: "pass",
      summary: "good",
      checks: [],
      route: "done",
    };
    await eng.onSuccess(
      run("verify", { head_sha: "abcdef0123456789abcdef0123456789abcdef01", verdict_history: [{ verdict: "fail" }] }),
      stepRow(v),
    );
    expect(writes).toContainEqual(["run", "r1", { verdict: v, verdict_history: [{ verdict: "fail" }, v] }]);
    expect(calls.moves).toEqual([["OPEN_PR", "good", null, {}]]);
  });

  test("OPEN_PR invalidated re-verifies; CI failure goes to the fix loop; CI success moves the run to DONE", async () => {
    const { eng, calls, writes } = spyEngine();
    await eng.onSuccess(run("OPEN_PR"), stepRow({ invalidated: true, remote_sha: "n", reason: "moved" }));
    expect(calls.moves).toEqual([["verify", "verdict invalidated: moved", null, { head_sha: "n", fix_attempts: 1 }]]);
    calls.moves.length = 0;
    await eng.onSuccess(run("OPEN_PR"), stepRow({ ci: "failure", ci_detail: [{ name: "t" }] }));
    expect(calls.moves).toEqual([
      [
        "implement",
        "fix attempt 1: CI failed on the PR",
        2,
        { fix_attempts: 1, feedback: { source: "ci", checks: [{ name: "t" }] } },
      ],
    ]);
    calls.moves.length = 0;
    await eng.onSuccess(run("OPEN_PR", { pr: { url: "u", number: 4 } }), stepRow({ ci: "success" }));
    expect(calls.moves).toEqual([
      ["DONE", "PR ready (CI success)", null, { pr: { url: "u", number: 4, ci: "success", done: true } }],
    ]);
    expect(writes).toEqual([]);
  });
});

describe("fix budget", () => {
  test("fix_or_escalate counts attempts up to max_fix_attempts, then escalates", async () => {
    const { eng, calls } = spyEngine();
    const limit = eng.ctx.cfg.limit("max_fix_attempts");
    for (let n = 0; n < limit; n++) await eng.fixOrEscalate(runRow({ fix_attempts: n }), { source: "x" }, "why");
    expect(calls.moves.map((m) => [m[2], m[3].fix_attempts])).toEqual(
      Array.from({ length: limit }, (_, n) => [n + 2, n + 1]),
    );
    await eng.fixOrEscalate(runRow({ fix_attempts: limit }), { source: "x" }, "why");
    expect(calls.escalations).toEqual([`why (after ${limit} fix attempts)`]);
    expect(calls.moves).toHaveLength(limit);
  });

  test("the fix reason is cut to 500 characters", async () => {
    const { eng, calls } = spyEngine();
    await eng.fixOrEscalate(runRow({ fix_attempts: 0 }), {}, "x".repeat(800));
    expect(calls.moves[0]![1]).toHaveLength(500);
  });

  test("an invalidated verdict past the budget escalates with the reason", async () => {
    const { eng, calls } = spyEngine();
    const limit = eng.ctx.cfg.limit("max_fix_attempts");
    await eng.reverifyOrEscalate(runRow({ fix_attempts: limit }), { remote_sha: "n", reason: "moved" });
    expect(calls.escalations).toEqual([`verdict invalidated: moved (after ${limit} fix attempts)`]);
  });

  test("re-entering plan after a fix attempt does not reset fix_attempts", async () => {
    const { eng, calls } = spyEngine();
    const plan = { summary: "retry", steps: ["one"], risk: "low", route: "implement" };
    await eng.onSuccess(runRow({ state: "plan", fix_attempts: 2, head_sha: null }), stepRow(plan));
    expect(calls.moves).toHaveLength(1);
    expect(calls.moves[0]![3]).not.toHaveProperty("fix_attempts");
  });
});

describe("advance", () => {
  const ago = (ms: number) => new Date(Date.now() - ms);

  test("time the factory was not running does not count toward the run's age in its state", async () => {
    const limit = 15 * 60;
    const entered = ago((10 * 60 + 14 * 3600) * 1000); // 10 minutes of work, then 14 hours suspended
    const asked: Array<Date> = [];
    const { eng } = spyEngine({
      downtimeS: async (from: Date) => {
        asked.push(from);
        return 14 * 3600;
      },
    });
    const age = await eng.runningAgeS(runRow({ state: "triage", state_entered_at: entered }));
    expect(age).toBeGreaterThan(10 * 60 - 5);
    expect(age).toBeLessThan(limit);
    expect(asked).toEqual([entered]);
  });

  test("downtime shorter than the overrun still lets the state time out", async () => {
    const limit = 15 * 60;
    const { eng, calls } = spyEngine({ openRuns: async () => [], downtimeS: async () => 60 });
    await eng.advance(runRow({ state: "triage", state_entered_at: ago((limit + 120) * 1000) }));
    expect(calls.escalations).toEqual([`triage timed out after 15 minutes`]);
  });

  test("a state within its timeout does not ask for downtime", async () => {
    const { eng } = spyEngine(); // db.downtimeS would throw
    expect(await eng.runningAgeS(runRow({ state: "triage", state_entered_at: ago(1000) }))).toBeLessThan(5);
  });

  test("RECEIVED waits while max_concurrent_runs agent runs are active", async () => {
    const busy = [runRow({ id: "other", state: "implement" })];
    const { eng, calls } = spyEngine({ openRuns: async () => busy });
    await eng.advance(runRow({ state: "RECEIVED", state_entered_at: new Date() }));
    expect(calls.moves).toEqual([]);
  });
});

describe("drive_step", () => {
  function stepDb(step: Partial<Step>, steps: Array<Partial<Step>> = []) {
    const updates: Array<[string, Dict]> = [];
    const db: Partial<Db> = {
      currentStep: async () => ({ id: "s1", try: 1, role: "triage", model: "m", state_seq: 2, ...step }) as Step,
      createStep: async (_r, role, model, tryNo, provider) =>
        ({ id: `s${tryNo}`, try: tryNo, role, model, provider, status: "pending" }) as Step,
      stepsForRun: async () => steps as Array<Step>,
      updateStep: async (id, f) => {
        updates.push([id, f]);
        return true;
      },
    };
    return { db, updates };
  }
  const run = () => runRow({ state_seq: 2 });

  test("a pending step starts at once; a running one is left alone", async () => {
    const a = spyEngine(stepDb({ status: "pending" }).db);
    await a.eng.driveStep(run());
    expect(a.writes).toEqual([["claim", "s1"]]);

    const b = spyEngine(stepDb({ status: "running" }).db);
    await b.eng.driveStep(run());
    expect(b.writes).toEqual([]);
  });

  test("an interrupted step runs again as the next try without counting", async () => {
    const { db } = stepDb({ status: "interrupted" });
    const { eng, writes } = spyEngine(db);
    await eng.driveStep(run());
    expect(writes).toEqual([["claim", "s2"]]);
  });

  test("a failed step is retried max_step_retries times, then escalates", async () => {
    const failed = { status: "failed", state_seq: 2, error: "boom" } as const;
    const retries = makeEngine().eng.ctx.cfg.limit("max_step_retries");
    const within = stepDb(
      failed,
      Array.from({ length: retries }, () => failed),
    );
    const a = spyEngine(within.db);
    await a.eng.driveStep(run());
    expect(a.writes.filter((w) => w[0] === "claim")).toHaveLength(1);
    expect(a.calls.escalations).toEqual([]);

    const over = stepDb(failed, [
      ...Array.from({ length: retries + 1 }, () => failed),
      { status: "failed", state_seq: 1 },
    ]);
    const b = spyEngine(over.db);
    await b.eng.driveStep(run());
    expect(b.writes.filter((w) => w[0] === "claim")).toEqual([]);
    expect(b.calls.escalations).toEqual(["triage step failed: boom"]);
  });
});

describe("side channels", () => {
  test("a failed notice stays pending with its error and does not throw", async () => {
    const failures: Array<[string, string]> = [];
    const row: EventRow = {
      id: "e1",
      run_id: "r1",
      kind: "notification",
      payload: { event: "ESCALATED", message: "m", issue_ref: "x#1", ticket_url: "u" },
      created_at: new Date(),
      delivered_at: null,
      attempts: 0,
      last_error: null,
    };
    const { eng } = makeEngine({
      pendingEvents: async () => [row],
      markEventDelivered: async () => {
        throw new Error("a failed notice is not delivered");
      },
      markEventFailed: async (id, error) => void failures.push([id, error]),
    });
    eng.ctx.redactor = { text: (s) => s };
    eng.ctx.notifier = {
      notify: async () => {
        throw new Error("slack down");
      },
    };
    await eng.dispatchEvents();
    expect(failures).toEqual([["e1", "slack down"]]);
  });
});

describe("per-run definition pinning", () => {
  const OLD_SHA = "a".repeat(40);
  const NEW_SHA = "b".repeat(40);

  function makeTicket(over: Record<string, unknown> = {}) {
    return {
      source: "github",
      ref: "acme/repo#1",
      repo: "acme/repo",
      number: 1,
      title: "Test issue",
      body: "Body",
      url: "https://github.com/acme/repo/issues/1",
      author: "alice",
      labels: [],
      state: "open",
      created_at: new Date().toISOString(),
      comments: [],
      ...over,
    };
  }

  function makeConfigPair(): { oldConfig: Config; newConfig: Config } {
    const oldDir = copyEngineDefinition();
    const newDir = copyEngineDefinition();
    const factory = parse(readFileSync(join(newDir, "factory.yaml"), "utf8"));
    const stages = factory.blueprint.stages;
    stages.implement.to = [{ stage: "check", when: "done" }];
    stages.check = { ...stages.verify };
    delete stages.verify;
    factory.timeouts_minutes.check = 30;
    delete factory.timeouts_minutes.verify;
    writeFileSync(join(newDir, "factory.yaml"), stringify(factory));

    const oldFolder: GitHubFolder = { repo: "acme/factory", path: "", sha: OLD_SHA };
    const newFolder: GitHubFolder = { repo: "acme/factory", path: "", sha: NEW_SHA };
    return {
      oldConfig: load(oldDir, undefined, oldFolder),
      newConfig: load(newDir, undefined, newFolder),
    };
  }

  function makePinnedRun(over: Partial<Run> = {}): Run {
    const now = new Date();
    return {
      id: "run-1",
      factory: "factory-test",
      issue_ref: "acme/repo#1",
      ticket: makeTicket(),
      state: "verify",
      state_seq: 3,
      state_entered_at: now,
      arrival_at: now,
      factory_version: "sha256:old@aaaaaaaaaaaa",
      definition_format: "0.1",
      definition_sha: OLD_SHA,
      fix_attempts: 0,
      plan: null,
      verdict: null,
      verdict_history: [],
      feedback: null,
      branch: null,
      base_sha: null,
      head_sha: null,
      pr: {},
      automation: null,
      waiting_since: null,
      resume_state: null,
      revert_pending: null,
      created_at: now,
      updated_at: now,
      ...over,
    };
  }

  function makePinningHarness(initialRun: Run, states: Array<RunState> = []) {
    const { oldConfig, newConfig } = makeConfigPair();
    const runs = new Map<string, Run>([[initialRun.id, initialRun]]);
    const steps = new Map<string, Step>();
    const createdRuns: Array<{ id: string; version: string; definitionSha?: string | null }> = [];
    const moves: Array<{ runId: string; state: string; reason: string | null | undefined; fields: RunFields }> = [];
    const executedWith: Array<string | undefined> = [];
    const db = fakeDb([], {
      getRun: async (id) => runs.get(id) ?? null,
      getStep: async (id) => steps.get(id) ?? null,
      stepsForRun: async (runId) => [...steps.values()].filter((step) => step.run_id === runId),
      states: async () => states,
      openRuns: async () => [...runs.values()],
      attachmentsForRun: async () => [],
      downtimeS: async () => 0,
      updateRun: async (rid, fields) => {
        const existing = runs.get(rid);
        if (existing) runs.set(rid, { ...existing, ...fields });
      },
      move: async (runId, state, reason, _attempt, fields = {}) => {
        const existing = runs.get(runId);
        if (!existing) return false;
        moves.push({ runId, state, reason, fields });
        runs.set(runId, { ...existing, ...fields, state, state_seq: existing.state_seq + 1 });
        return true;
      },
      createStep: async (run, role, model, tryNo, provider = "claude") => {
        const step: Step = {
          id: `${run.id}-s${run.state_seq}-t${tryNo}`,
          run_id: run.id,
          state: run.state,
          state_seq: run.state_seq,
          try: tryNo,
          role,
          model,
          provider,
          status: "pending",
          created_at: new Date(),
          started_at: null,
          finished_at: null,
          outcome: null,
          error: null,
          sandbox_id: null,
          models_used: [],
          transcripts: [],
          evidence: [],
          reattaches: [],
          agent_commands: [],
        };
        steps.set(step.id, step);
        return step;
      },
      claimStep: async (id) => {
        const step = steps.get(id);
        if (!step || step.status !== "pending") return false;
        step.status = "running";
        return true;
      },
      createRun: async (runId, factory, ticket, version, automation, _after, branch, _approvalId, definitionSha) => {
        createdRuns.push({ id: runId, version, definitionSha });
        const created = makePinnedRun({
          id: runId,
          factory,
          ticket,
          issue_ref: ticket.ref,
          state: "RECEIVED",
          state_seq: 1,
          factory_version: version,
          definition_sha: definitionSha ?? null,
          automation,
          branch: branch ?? null,
        });
        runs.set(runId, created);
        return created;
      },
    });
    const ctx: EngineCtx = {
      cfg: newConfig,
      db,
      loadDefinition: (sha: string) => (sha === OLD_SHA ? oldConfig : null),
      execute: async (stepCtx: EngineCtx) => {
        executedWith.push(stepCtx.cfg.githubFolder?.sha);
      },
      redactor: { text: (text: string) => text },
      sandboxes: {
        list: async () => [],
        delete: async () => {},
        snapshot: async () => "snap",
        restore: async () => "sb",
        deleteSnapshot: async () => {},
      },
    } as unknown as EngineCtx;
    const eng = new Engine(ctx);
    return { eng, oldConfig, newConfig, createdRuns, moves, executedWith };
  }

  test("advance and startStep resolve the run's pinned Config after the factory moves to a newer definition", async () => {
    const run = makePinnedRun();
    const { eng, oldConfig, newConfig, executedWith, moves } = makePinningHarness(run);
    run.factory = newConfig.name;
    run.factory_version = oldConfig.version;

    await eng.advance(run);
    await Promise.all(eng.inflight);

    expect(executedWith).toEqual([OLD_SHA]);
    expect(moves).toEqual([]);
  });

  test("Continue, Rewind, and Rerun accept a stage removed from the latest blueprint by using the pinned Config", async () => {
    const history: Array<RunState> = [
      { state: "RECEIVED", at: new Date(), reason: "start", attempt: null },
      { state: "verify", at: new Date(), reason: "enter", attempt: null },
    ];
    const run = makePinnedRun({ state: "STOPPED", resume_state: "verify" });
    const { eng, oldConfig, newConfig } = makePinningHarness(run, history);
    run.factory = newConfig.name;
    run.factory_version = oldConfig.version;

    const continued = await eng.continueRun("run-1");
    const rewound = await eng.rewindRun("run-1", "verify");
    const rerun = await eng.rerunRun("run-1", "verify");

    expect(continued.run.state).toBe("verify");
    expect(continued.run.definition_sha).toBe(OLD_SHA);
    expect(rewound.run.state).toBe("STOPPED");
    expect(rewound.run.resume_state).toBe("verify");
    expect(rewound.run.definition_sha).toBe(OLD_SHA);
    expect(rerun.run.state).toBe("verify");
    expect(rerun.run.definition_sha).toBe(OLD_SHA);
  });

  test("Restart creates a new run pinned to the latest Config and version", async () => {
    const run = makePinnedRun({ state: "DONE" });
    const { eng, oldConfig, newConfig, createdRuns } = makePinningHarness(run);
    run.factory = newConfig.name;
    run.factory_version = oldConfig.version;

    const restarted = await eng.restartRun("run-1");

    expect(restarted.run.id).not.toBe("run-1");
    expect(createdRuns).toEqual([{ id: restarted.run.id, version: newConfig.version, definitionSha: NEW_SHA }]);
    expect(restarted.run.factory_version).toBe(newConfig.version);
    expect(restarted.run.definition_sha).toBe(NEW_SHA);
  });
});
