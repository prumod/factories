/**
 * The engine starts each step itself: it claims the pending step and runs it in the background.
 * These cases cover the engine's transitions with a fake store. test/engine-db.test.ts runs the
 * engine against Postgres.
 */
import { describe, expect, test } from "vitest";

import type { Ticket } from "../src/adapters/intake.js";
import { load } from "../src/config.js";
import type { EngineCtx } from "../src/ctx.js";
import type { Db, Run, StakeAttachment, Step } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { eventId } from "../src/event-id.js";
import { createEngineBus } from "../src/event-subscribers.js";
import type { EventRow } from "../src/events.js";
import { ENGINE_DEF } from "./engine-definition.js";

type Dict = Record<string, any>;
type Write = [kind: string, ...rest: Array<unknown>];

/** A store whose every method throws unless the test gives it one (monkeypatch in the Python test). */
function fakeDb(writes: Array<Write>, over: Partial<Db> = {}): Db {
  const base: Partial<Db> = {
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
  notices: Array<[event: string, message: string, key: string]>;
  reverifies: Array<Dict>;
}

/** An engine whose transitions and side effects are recorded instead of run. */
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
    expect(calls.comments.map((c) => c[0])).toEqual(["r1:deliverable:3"]);
    expect(calls.comments[0]![1]).toContain("**Deliverable:** D");
    expect(calls.moves).toEqual([["plan", "ok", null, {}]]);
  });

  test("TRIAGE needs_info asks, notifies with the state_seq key and waits", async () => {
    const { eng, calls } = spyEngine();
    await eng.onSuccess(
      run("triage"),
      stepRow({ decision: "needs_info", summary: "unclear", questions: ["Which API?", "Why?"] }),
    );
    expect(calls.comments.map((c) => c[0])).toEqual(["r1:needs_info:3"]);
    expect(calls.comments[0]![1]).toContain("- Which API?\n- Why?");
    expect(calls.notices).toEqual([["NEEDS_INFO", "needs information: Which API?", "3"]]);
    expect(calls.moves).toHaveLength(1);
    const [state, reason, attempt, fields] = calls.moves[0]!;
    expect([state, reason, attempt]).toEqual(["NEEDS_INFO", "unclear", null]);
    expect(fields.waiting_since).toBeInstanceOf(Date);
  });

  test("TRIAGE reject finishes the run as REJECTED and explains why on the issue", async () => {
    const { eng, calls } = spyEngine();
    await eng.onSuccess(run("triage"), stepRow({ decision: "reject", summary: "s", reason: "out of scope" }));
    expect(calls.finishes).toEqual([["REJECTED", "out of scope", true]]);
    expect(calls.moves).toEqual([]);
  });

  test("PLAN stores the plan and moves to IMPLEMENT without resetting fix_attempts", async () => {
    const { eng, calls, writes } = spyEngine();
    const plan = { summary: "s", steps: ["a"], files: ["f"], risk: "low", route: "implement" };
    await eng.onSuccess(run("plan"), stepRow(plan));
    expect(writes).toContainEqual(["run", "r1", { plan }]);
    expect(calls.comments).toEqual([]);
    expect(calls.moves).toEqual([["implement", "plan ready", 1, { feedback: null }]]);
  });

  test("PLAN with a risk that needs approval asks for it and waits in AWAIT_PLAN_APPROVAL", async () => {
    const { eng, calls } = spyEngine({}, { plan_approval: { required_for_risk: ["high"] } });
    await eng.onSuccess(
      run("plan"),
      stepRow({ summary: "s", steps: [], files: [], risk: "high", risk_reason: "touches auth", route: "implement" }),
    );
    expect(calls.comments.map((c) => c[0])).toEqual(["r1:approval:3"]);
    expect(calls.comments[0]![1]).toContain("touches auth");
    expect(calls.moves.map((m) => [m[0], m[1]])).toEqual([["AWAIT_PLAN_APPROVAL", "high risk plan"]]);
    expect(calls.moves[0]![3].waiting_since).toBeInstanceOf(Date);
  });

  test("IMPLEMENT ok moves to VERIFY with the short head sha", async () => {
    const { eng, calls } = spyEngine();
    await eng.onSuccess(run("implement"), stepRow({ ok: true, head_sha: "0123456789abcdef" }));
    expect(calls.moves).toEqual([["verify", "candidate commit 0123456789ab", null, {}]]);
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
    expect(calls.moves).toEqual([["GRADE", "verifier passed abcdef012345", null, {}]]);
  });

  test("VERIFY pass with only enforced attachments skips GRADE", async () => {
    const { eng, calls } = spyEngine({
      attachmentsForRun: async () => [{ kind: "enforced" }] as Array<StakeAttachment>,
    });
    await eng.onSuccess(
      run("verify", { head_sha: "abcdef0123456789abcdef0123456789abcdef01" }),
      stepRow({ verdict: "pass", commit_sha: "abcdef0123456789abcdef0123456789abcdef01", route: "done" }),
    );
    expect(calls.moves).toEqual([["OPEN_PR", "verifier passed abcdef012345", null, {}]]);
  });

  test("VERIFY appends the verdict to the history and passes to OPEN_PR", async () => {
    const { eng, calls, writes } = spyEngine({ attachmentsForRun: async () => [] });
    const v = {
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
    expect(calls.moves).toEqual([["OPEN_PR", "verifier passed abcdef012345", null, {}]]);
  });

  test("VERIFY fail goes to the fix loop with the verdict", async () => {
    const { eng, calls } = spyEngine();
    const v = { verdict: "fail", commit_sha: "abc", tamper_check: "fail", summary: "edited tests", checks: [] };
    await eng.onSuccess(run("verify", { verdict_history: null }), stepRow(v));
    expect(calls.moves).toEqual([
      [
        "implement",
        "fix attempt 1: verifier failed (tamper_check fail): edited tests",
        2,
        { fix_attempts: 1, feedback: { source: "verifier", verdict: v } },
      ],
    ]);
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

  test("a state older than its timeout escalates; RECEIVED never times out", async () => {
    const { eng, calls } = spyEngine({ openRuns: async () => [], downtimeS: async () => 0 });
    const limit = eng.ctx.cfg.timeoutS("triage");
    await eng.advance(runRow({ state: "triage", state_entered_at: ago(limit * 1000 + 1000) }));
    expect(calls.escalations).toEqual([`triage timed out after ${limit / 60} minutes`]);
    await eng.advance(
      runRow({ state: "NEEDS_INFO", state_entered_at: ago(eng.ctx.cfg.timeoutS("NEEDS_INFO") * 1000 + 1000) }),
    );
    expect(calls.escalations).toHaveLength(2);
    await eng.advance(
      runRow({ state: "RECEIVED", state_entered_at: ago(eng.ctx.cfg.timeoutS("RECEIVED") * 1000 + 1000) }),
    );
    expect(calls.escalations).toHaveLength(2);
    expect(calls.moves.map((m) => m[0])).toEqual(["triage"]);
  });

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

  test("a gate's wait escalates at its own limit, counted from the time the factory was running", async () => {
    const gateLimit = { gate_timeouts_minutes: { "approve-plan": 10 } };
    const { eng, calls } = spyEngine({ openRuns: async () => [], downtimeS: async () => 5 * 60 }, gateLimit);
    await eng.advance(runRow({ state: "gate:approve-plan", state_entered_at: ago(30 * 60 * 1000) }));
    expect(calls.escalations).toEqual(["gate approve-plan timed out after 10 minutes"]);
  });

  test("downtime during a gate's wait counts toward neither its limit nor the step default", async () => {
    const gateLimit = { gate_timeouts_minutes: { "approve-plan": 10 } };
    const { eng, calls } = spyEngine({ openRuns: async () => [], downtimeS: async () => 25 * 60 }, gateLimit);
    await eng.advance(runRow({ state: "gate:approve-plan", state_entered_at: ago(30 * 60 * 1000) }));
    expect(calls.escalations).toEqual([]);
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

  test("a wait state inside its timeout does nothing", async () => {
    const { eng, calls } = spyEngine();
    await eng.advance(runRow({ state: "AWAIT_PLAN_APPROVAL", state_entered_at: new Date() }));
    expect(calls).toMatchObject({ moves: [], escalations: [] });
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

describe("waiting", () => {
  const ticket = (comments: Array<Partial<Ticket["comments"][number]>>): Ticket =>
    ({
      ref: "acme/api#1",
      state: "open",
      labels: [] as Array<string>,
      comments: comments.map((c, i) => ({
        id: i,
        author: "a",
        body: "",
        from_factory: false,
        author_association: "OWNER",
        ...c,
      })),
    }) as Ticket;

  /** The step that put the run in its wait: a succeeded step of the stage that asked, or that wrote the plan and chose its route. */
  const asked = { state: "triage", status: "succeeded", outcome: { decision: "needs_info" } } as unknown as Step;
  const planned = { state: "plan", status: "succeeded", outcome: { route: "implement" } } as unknown as Step;

  function waitingEngine(t: Ticket, steps: Array<Step> = [asked]) {
    const s = spyEngine({ stepsForRun: async () => steps });
    s.eng.ctx.intake = { get: async () => t } as any;
    return s;
  }
  const since = new Date("2026-03-04T05:06:07.890Z");

  test("NEEDS_INFO resumes TRIAGE on a person's comment after waiting_since, with the refreshed ticket", async () => {
    const t = ticket([{ created_at: "2026-03-04T05:07:00Z", body: "here" }]);
    const { eng, calls, writes } = waitingEngine(t);
    await eng.checkWaiting(runRow({ state: "NEEDS_INFO", waiting_since: since, issue_ref: "acme/api#1" }));
    // The refreshed ticket moves with the run, so a run that changed since it was read keeps its own.
    expect(writes).toEqual([]);
    expect(calls.moves).toEqual([["triage", "the author answered", null, { ticket: t }]]);
  });

  test("factory comments and comments before waiting_since do not count", async () => {
    const t = ticket([
      { created_at: "2026-03-04T05:07:00Z", from_factory: true },
      { created_at: "2026-03-04T05:06:06Z" },
    ]);
    const { eng, calls } = waitingEngine(t);
    await eng.checkWaiting(runRow({ state: "NEEDS_INFO", waiting_since: since }));
    expect(calls.moves).toEqual([]);
  });

  test("a comment of waiting_since's own second, made before it, is not a reply: GitHub stamps whole seconds", async () => {
    const asks = waitingEngine(ticket([{ created_at: "2026-03-04T05:06:07Z", body: "here" }]));
    await asks.eng.checkWaiting(runRow({ state: "NEEDS_INFO", waiting_since: since }));
    expect(asks.calls.moves).toEqual([]);
    const gate = waitingEngine(
      ticket([{ created_at: "2026-03-04T05:06:07Z", body: "approved", author_association: "OWNER" }]),
    );
    await gate.eng.checkWaiting(runRow({ state: "gate:approve-plan", waiting_since: since }));
    expect(gate.calls.moves).toEqual([]);
  });

  test("a bot account's comment is not the author's answer: NEEDS_INFO resumes only on a person's comment", async () => {
    const bot = waitingEngine(ticket([{ created_at: "2026-03-04T05:07:00Z", body: "CI passed", from_bot: true }]));
    await bot.eng.checkWaiting(runRow({ state: "NEEDS_INFO", waiting_since: since }));
    expect(bot.calls.moves).toEqual([]);
    const person = waitingEngine(ticket([{ created_at: "2026-03-04T05:07:00Z", body: "here" }]));
    await person.eng.checkWaiting(runRow({ state: "NEEDS_INFO", waiting_since: since }));
    expect(person.calls.moves.map((m) => [m[0], m[1]])).toEqual([["triage", "the author answered"]]);
  });

  test("AWAIT_PLAN_APPROVAL moves to IMPLEMENT only on '/factory approve'", async () => {
    const plain = waitingEngine(ticket([{ created_at: "2026-03-04T05:07:00Z", body: "looks good" }]), [planned]);
    await plain.eng.checkWaiting(runRow({ state: "AWAIT_PLAN_APPROVAL", waiting_since: since }));
    expect(plain.calls.moves).toEqual([]);
    const ok = waitingEngine(ticket([{ created_at: "2026-03-04T05:07:00Z", body: "yes\n/factory approve" }]), [
      planned,
    ]);
    await ok.eng.checkWaiting(runRow({ state: "AWAIT_PLAN_APPROVAL", waiting_since: since }));
    expect(ok.calls.moves).toEqual([["implement", "plan approved", 1, {}]]);
  });

  test("NEEDS_INFO and AWAIT_PLAN_APPROVAL ignore comments from non-Owner and non-Member authors", async () => {
    const outsiderInfo = waitingEngine(
      ticket([{ created_at: "2026-03-04T05:07:00Z", body: "here", author_association: "NONE" }]),
    );
    await outsiderInfo.eng.checkWaiting(runRow({ state: "NEEDS_INFO", waiting_since: since }));
    expect(outsiderInfo.calls.moves).toEqual([]);
    const outsiderApprove = waitingEngine(
      ticket([{ created_at: "2026-03-04T05:07:00Z", body: "/factory approve", author_association: "CONTRIBUTOR" }]),
      [planned],
    );
    await outsiderApprove.eng.checkWaiting(runRow({ state: "AWAIT_PLAN_APPROVAL", waiting_since: since }));
    expect(outsiderApprove.calls.moves).toEqual([]);
  });
});

describe("side channels", () => {
  test("a notice is one event per key, and only for configured events", () => {
    const { eng } = makeEngine();
    eng.ctx.redactor = { text: (s) => s };
    const run = { id: "r1", issue_ref: "acme/api#1", ticket: { url: "u" } } as unknown as Run;
    const events = [
      eng.notice(run, "ESCALATED", "a"),
      eng.notice(run, "ESCALATED", "b"),
      eng.notice(run, "NEEDS_INFO", "q", "3"),
      eng.notice(run, "NEEDS_INFO", "q", "5"),
      eng.notice(run, "NOT_CONFIGURED", "x"),
    ].flat();
    expect(events.map((e) => e.subject)).toEqual(["ESCALATED:", "ESCALATED:", "NEEDS_INFO:3", "NEEDS_INFO:5"]);
    // The id comes from (run, kind, subject), so the two ESCALATED notices are one row.
    expect(new Set(events.map((e) => eventId(run.id, e.kind, e.subject))).size).toBe(3);
    expect(events[0]!.payload).toMatchObject({
      event: "ESCALATED",
      message: "a",
      issue_ref: "acme/api#1",
      ticket_url: "u",
    });
  });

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

describe("the plan text the engine posts", () => {
  const run = (state: string) => runRow({ state, state_seq: 3, fix_attempts: 0, issue_ref: "acme/api#1" });

  test("the plan-approval comment carries the numbered plan", async () => {
    const { eng, calls } = spyEngine({}, { plan_approval: { required_for_risk: ["high"] } });
    const plan = {
      summary: "Add CSV export.",
      steps: ["Add toCsv", "Add the button"],
      files: ["src/csv.ts"],
      risk: "high",
      risk_reason: "touches auth",
      route: "implement",
    };
    await eng.onSuccess(run("plan"), stepRow(plan));
    expect(calls.comments[0]![1]).toContain(
      "Add CSV export.\n\n1. Add toCsv\n2. Add the button\n\nFiles: src/csv.ts\n\nRisk: high",
    );
  });
});
