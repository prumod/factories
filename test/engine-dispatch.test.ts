/**
 * Every step is dispatched through SuperPlane: there is no other step driver.
 * The first six cases port tests/test_engine_dispatch.py 1:1; the rest cover the engine's
 * transitions with a fake store. test/engine-db.test.ts runs the engine against Postgres.
 */
import { describe, expect, test } from "vitest";

import type { Ticket } from "../src/adapters/intake.js";
import { load } from "../src/config.js";
import type { EngineCtx } from "../src/ctx.js";
import type { Db, Run, Step } from "../src/db.js";
import { DISPATCH_GRACE_MS, Engine, MAX_DISPATCHES } from "../src/engine.js";

type Dict = Record<string, any>;
type Write = [kind: string, ...rest: unknown[]];

class StubSuperPlane {
  workOrders: [string, string][] = [];
  dispatched: [string, string][] = [];

  async createWorkOrder(title: string, body: string): Promise<string> {
    this.workOrders.push([title, body]);
    return `wo-${this.workOrders.length}`;
  }

  async dispatch(wo: string, state: string): Promise<void> {
    this.dispatched.push([wo, state]);
  }
}

/** A store whose every method throws unless the test gives it one (monkeypatch in the Python test). */
function fakeDb(writes: Write[], over: Partial<Db> = {}): Db {
  const base: Partial<Db> = {
    updateRun: async (rid, fields) => void writes.push(["run", rid, fields]),
    q: async (sql: string, ...args: unknown[]) => {
      writes.push(["q", sql, args]);
      return [];
    },
    claimStep: async () => {
      throw new Error("no direct start");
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
  const writes: Write[] = [];
  const sp = new StubSuperPlane();
  const ctx = { cfg: load(), superplane: sp, db: fakeDb(writes, over) } as unknown as EngineCtx;
  return { eng: new Engine(ctx), sp, writes, ctx };
}

function runRow(over: Dict = {}): Run {
  return {
    id: "r1",
    state: "TRIAGE",
    work_order_id: null,
    ticket: { ref: "acme/api#1", title: "t", url: "https://example.test/1", body: "b" },
    ...over,
  } as unknown as Run;
}

describe("ported from tests/test_engine_dispatch.py", () => {
  test("dispatch creates the work order and starts the state's line", async () => {
    const { eng, sp, writes } = makeEngine();
    const run = runRow();
    await eng.dispatch(run, { id: "s1" });
    expect(sp.dispatched).toEqual([["wo-1", "TRIAGE"]]);
    expect(writes).toContainEqual(["run", "r1", { work_order_id: "wo-1" }]);
    expect(writes.some((w) => w[0] === "q" && (w[1] as string).includes("dispatched") && JSON.stringify(w[2]) === JSON.stringify(["s1"]))).toBe(true);
    await eng.dispatch(run, { id: "s1" }); // the work order is reused
    expect(sp.workOrders.length === 1 && JSON.stringify(sp.dispatched.at(-1)) === JSON.stringify(["wo-1", "TRIAGE"])).toBe(true);
  });

  test("failed work order dispatches nothing", async () => {
    const { eng, sp, writes } = makeEngine();
    sp.createWorkOrder = async () => {
      throw new Error("down");
    };
    await eng.dispatch(runRow(), { id: "s1" });
    expect(sp.dispatched).toEqual([]);
    expect(writes).toEqual([]);
  });

  test("engine has one step driver", () => {
    // Python: the constructor's only parameter is ctx. The step executor travels in it (ctx.execute).
    expect(Engine.length).toBe(1);
  });

  test("invalidated verdict verifies the new head within the fix budget", async () => {
    const { eng } = makeEngine();
    const moves: [string, Dict][] = [];
    const escalations: string[] = [];
    eng.move = async (_run, state, _reason, _attempt = null, f = {}) => void moves.push([state, f]);
    eng.escalate = async (_run, reason) => void escalations.push(reason);
    const limit = eng.ctx.cfg.limit("max_fix_attempts");
    const out = { invalidated: true, remote_sha: "new", reason: "verdict is for old, branch head is new" };
    await eng.reverifyOrEscalate(runRow({ fix_attempts: 0 }), out);
    expect(moves).toEqual([["VERIFY", { head_sha: "new", fix_attempts: 1 }]]);
    await eng.reverifyOrEscalate(runRow({ fix_attempts: limit }), out);
    expect(moves.length === 1 && escalations.length === 1).toBe(true);
  });

  test("deleted branch goes back to implement", async () => {
    const { eng } = makeEngine();
    const fixes: string[] = [];
    eng.fixOrEscalate = async (_run, fb) => void fixes.push(fb.source);
    await eng.reverifyOrEscalate(runRow({ fix_attempts: 0 }), { invalidated: true, remote_sha: null, reason: "gone" });
    expect(fixes).toEqual(["open_pr"]);
  });

  test("comments and notices are redacted", async () => {
    const { eng } = makeEngine({ effect: async () => null, recordEffect: async () => undefined });
    const posted: string[] = [];
    const sent: string[] = [];
    eng.ctx.redactor = { text: (s) => s.replaceAll("tok-secret", "[REDACTED]") };
    eng.ctx.intake = { comment: async (_ref: string, _key: string, body: string) => void posted.push(body) } as any;
    eng.ctx.notifier = { notify: async (...a: string[]) => void sent.push(a.at(-1)!) };
    const run = { id: "r1", issue_ref: "acme/api#1", ticket: { url: "u" } } as unknown as Run;
    await eng.comment(run, "k", "question: tok-secret?");
    await eng.notify(run, eng.ctx.cfg.notifyEvents[0]!, "found tok-secret");
    expect(posted).toEqual(["question: [REDACTED]?"]);
    expect(sent).toEqual(["found [REDACTED]"]);
  });
});

// ---- beyond the Python tests: the engine's decisions with a fake store ----

interface Calls {
  moves: [state: string, reason: string, attempt: number | null, fields: Dict][];
  escalations: string[];
  finishes: [state: string, reason: string, closeIssue: boolean][];
  fixes: [feedback: Dict, reason: string][];
  comments: [key: string, body: string][];
  notices: [event: string, message: string, key: string][];
  reverifies: Dict[];
}

/** An engine whose transitions and side effects are recorded instead of run. */
function spyEngine(over: Partial<Db> = {}, cfgRaw: Dict = {}) {
  const made = makeEngine(over);
  const { eng } = made;
  Object.assign(eng.ctx.cfg.raw, cfgRaw);
  const calls: Calls = { moves: [], escalations: [], finishes: [], fixes: [], comments: [], notices: [], reverifies: [] };
  eng.move = async (_run, state, reason, attempt = null, fields = {}) => void calls.moves.push([state, reason, attempt, fields]);
  eng.escalate = async (_run, reason) => void calls.escalations.push(reason);
  eng.finish = async (_run, state, reason, closeIssue) => void calls.finishes.push([state, reason, closeIssue]);
  eng.comment = async (_run, key, body) => void calls.comments.push([key, body]);
  eng.notify = async (_run, event, message, key = "") => void calls.notices.push([event, message, key]);
  eng.mirrorArtifact = async () => undefined;
  return { ...made, calls };
}

function stepRow(outcome: Dict, over: Partial<Step> = {}): Step {
  return { id: "r1-s3-t1", status: "succeeded", outcome, state_seq: 3, try: 1, ...over } as Step;
}

describe("on_success", () => {
  const run = (state: string, over: Dict = {}) => runRow({ state, state_seq: 3, fix_attempts: 0, issue_ref: "acme/api#1", ...over });

  test("TRIAGE accept posts the deliverable once per state_seq, then moves to PLAN", async () => {
    const { eng, calls } = spyEngine();
    await eng.onSuccess(run("TRIAGE"), stepRow({ decision: "accept", summary: "ok", deliverable: "D", verification: "V" }));
    expect(calls.comments.map((c) => c[0])).toEqual(["r1:deliverable:3"]);
    expect(calls.comments[0]![1]).toContain("**Deliverable:** D");
    expect(calls.moves).toEqual([["PLAN", "ok", null, {}]]);
  });

  test("TRIAGE needs_info asks, notifies with the state_seq key and waits", async () => {
    const { eng, calls } = spyEngine();
    await eng.onSuccess(run("TRIAGE"), stepRow({ decision: "needs_info", summary: "unclear", questions: ["Which API?", "Why?"] }));
    expect(calls.comments.map((c) => c[0])).toEqual(["r1:needs_info:3"]);
    expect(calls.comments[0]![1]).toContain("- Which API?\n- Why?");
    expect(calls.notices).toEqual([["NEEDS_INFO", "needs information: Which API?", "3"]]);
    expect(calls.moves).toHaveLength(1);
    const [state, reason, attempt, fields] = calls.moves[0]!;
    expect([state, reason, attempt]).toEqual(["NEEDS_INFO", "unclear", null]);
    expect(fields.waiting_since).toBeInstanceOf(Date);
  });

  test("TRIAGE reject finishes the run as REJECTED and closes the issue", async () => {
    const { eng, calls } = spyEngine();
    await eng.onSuccess(run("TRIAGE"), stepRow({ decision: "reject", summary: "s", reason: "out of scope" }));
    expect(calls.finishes).toEqual([["REJECTED", "out of scope", true]]);
    expect(calls.moves).toEqual([]);
  });

  test("PLAN stores the plan and moves to IMPLEMENT with a fresh fix budget", async () => {
    const { eng, calls, writes } = spyEngine();
    const plan = { summary: "s", steps: ["a"], files: ["f"], risk: "low" };
    await eng.onSuccess(run("PLAN"), stepRow(plan));
    expect(writes).toContainEqual(["run", "r1", { plan }]);
    expect(calls.comments).toEqual([]);
    expect(calls.moves).toEqual([["IMPLEMENT", "plan ready", 1, { fix_attempts: 0, feedback: null }]]);
  });

  test("PLAN with a risk that needs approval asks for it and waits in AWAIT_PLAN_APPROVAL", async () => {
    const { eng, calls } = spyEngine({}, { plan_approval: { required_for_risk: ["high"] } });
    await eng.onSuccess(run("PLAN"), stepRow({ summary: "s", steps: [], files: [], risk: "high", risk_reason: "touches auth" }));
    expect(calls.comments.map((c) => c[0])).toEqual(["r1:approval:3"]);
    expect(calls.comments[0]![1]).toContain("touches auth");
    expect(calls.moves.map((m) => [m[0], m[1]])).toEqual([["AWAIT_PLAN_APPROVAL", "high risk plan"]]);
    expect(calls.moves[0]![3].waiting_since).toBeInstanceOf(Date);
  });

  test("IMPLEMENT ok moves to VERIFY with the short head sha", async () => {
    const { eng, calls } = spyEngine();
    await eng.onSuccess(run("IMPLEMENT"), stepRow({ ok: true, head_sha: "0123456789abcdef" }));
    expect(calls.moves).toEqual([["VERIFY", "candidate commit 0123456789ab", null, {}]]);
  });

  test("IMPLEMENT not ok goes to the fix loop with the implement feedback", async () => {
    const { eng, calls } = spyEngine();
    await eng.onSuccess(run("IMPLEMENT"), stepRow({ ok: false, reason: "tests fail", implement: { x: 1 } }));
    expect(calls.moves).toEqual([
      ["IMPLEMENT", "fix attempt 1: implement: tests fail", 2, { fix_attempts: 1, feedback: { source: "implement", reason: "tests fail", implement: { x: 1 } } }],
    ]);
  });

  test("VERIFY appends the verdict to the history and passes to OPEN_PR", async () => {
    const { eng, calls, writes } = spyEngine();
    const v = { verdict: "pass", commit_sha: "abcdef0123456789", tamper_check: "pass", summary: "good", checks: [] };
    await eng.onSuccess(run("VERIFY", { verdict_history: [{ verdict: "fail" }] }), stepRow(v));
    expect(writes).toContainEqual(["run", "r1", { verdict: v, verdict_history: [{ verdict: "fail" }, v] }]);
    expect(calls.moves).toEqual([["OPEN_PR", "verifier passed abcdef012345", null, {}]]);
  });

  test("VERIFY fail goes to the fix loop with the verdict", async () => {
    const { eng, calls } = spyEngine();
    const v = { verdict: "fail", commit_sha: "abc", tamper_check: "fail", summary: "edited tests", checks: [] };
    await eng.onSuccess(run("VERIFY", { verdict_history: null }), stepRow(v));
    expect(calls.moves).toEqual([
      ["IMPLEMENT", "fix attempt 1: verifier failed (tamper_check fail): edited tests", 2, { fix_attempts: 1, feedback: { source: "verifier", verdict: v } }],
    ]);
  });

  test("OPEN_PR invalidated re-verifies; CI failure goes to the fix loop; CI success marks the PR done", async () => {
    const { eng, calls, writes } = spyEngine();
    await eng.onSuccess(run("OPEN_PR"), stepRow({ invalidated: true, remote_sha: "n", reason: "moved" }));
    expect(calls.moves).toEqual([["VERIFY", "verdict invalidated: moved", null, { head_sha: "n", fix_attempts: 1 }]]);
    calls.moves.length = 0;
    await eng.onSuccess(run("OPEN_PR"), stepRow({ ci: "failure", ci_detail: [{ name: "t" }] }));
    expect(calls.moves).toEqual([
      ["IMPLEMENT", "fix attempt 1: CI failed on the PR", 2, { fix_attempts: 1, feedback: { source: "ci", checks: [{ name: "t" }] } }],
    ]);
    calls.moves.length = 0;
    await eng.onSuccess(run("OPEN_PR", { pr: { url: "u", number: 4 } }), stepRow({ ci: "success" }));
    expect(writes).toContainEqual(["run", "r1", { pr: { url: "u", number: 4, ci: "success", done: true } }]);
    expect(calls.moves).toEqual([]);
  });
});

describe("fix budget", () => {
  test("fix_or_escalate counts attempts up to max_fix_attempts, then escalates", async () => {
    const { eng, calls } = spyEngine();
    const limit = eng.ctx.cfg.limit("max_fix_attempts");
    for (let n = 0; n < limit; n++) await eng.fixOrEscalate(runRow({ fix_attempts: n }), { source: "x" }, "why");
    expect(calls.moves.map((m) => [m[2], m[3].fix_attempts])).toEqual(Array.from({ length: limit }, (_, n) => [n + 2, n + 1]));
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
});

describe("advance", () => {
  const ago = (ms: number) => new Date(Date.now() - ms);

  test("a state older than its timeout escalates; RECEIVED never times out", async () => {
    const { eng, calls } = spyEngine({ openRuns: async () => [], downtimeS: async () => 0 });
    const limit = eng.ctx.cfg.timeoutS("TRIAGE");
    await eng.advance(runRow({ state: "TRIAGE", state_entered_at: ago(limit * 1000 + 1000) }));
    expect(calls.escalations).toEqual([`TRIAGE timed out after ${limit / 60} minutes`]);
    await eng.advance(runRow({ state: "NEEDS_INFO", state_entered_at: ago(eng.ctx.cfg.timeoutS("NEEDS_INFO") * 1000 + 1000) }));
    expect(calls.escalations).toHaveLength(2);
    await eng.advance(runRow({ state: "RECEIVED", state_entered_at: ago(eng.ctx.cfg.timeoutS("RECEIVED") * 1000 + 1000) }));
    expect(calls.escalations).toHaveLength(2);
    expect(calls.moves.map((m) => m[0])).toEqual(["TRIAGE"]);
  });

  test("time the factory was not running does not count toward the run's age in its state", async () => {
    const limit = 15 * 60;
    const entered = ago((10 * 60 + 14 * 3600) * 1000); // 10 minutes of work, then 14 hours suspended
    const asked: Date[] = [];
    const { eng } = spyEngine({
      downtimeS: async (from: Date) => {
        asked.push(from);
        return 14 * 3600;
      },
    });
    const age = await eng.runningAgeS(runRow({ state: "TRIAGE", state_entered_at: entered }));
    expect(age).toBeGreaterThan(10 * 60 - 5);
    expect(age).toBeLessThan(limit);
    expect(asked).toEqual([entered]);
  });

  test("downtime shorter than the overrun still lets the state time out", async () => {
    const limit = 15 * 60;
    const { eng, calls } = spyEngine({ openRuns: async () => [], downtimeS: async () => 60 });
    await eng.advance(runRow({ state: "TRIAGE", state_entered_at: ago((limit + 120) * 1000) }));
    expect(calls.escalations).toEqual([`TRIAGE timed out after 15 minutes`]);
  });

  test("a state within its timeout does not ask for downtime", async () => {
    const { eng } = spyEngine(); // db.downtimeS would throw
    expect(await eng.runningAgeS(runRow({ state: "TRIAGE", state_entered_at: ago(1000) }))).toBeLessThan(5);
  });

  test("RECEIVED waits while max_concurrent_runs agent runs are active", async () => {
    const busy = [runRow({ id: "other", state: "IMPLEMENT" })];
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
  function stepDb(step: Partial<Step>, steps: Partial<Step>[] = []) {
    const updates: [string, Dict][] = [];
    const db: Partial<Db> = {
      currentStep: async () => ({ id: "s1", try: 1, role: "triage", model: "m", dispatches: 1, state_seq: 2, ...step }) as Step,
      createStep: async (_r, role, model, tryNo) => ({ id: `s${tryNo}`, try: tryNo, role, model, status: "pending" }) as Step,
      stepsForRun: async () => steps as Step[],
      updateStep: async (id, f) => void updates.push([id, f]),
    };
    return { db, updates };
  }
  const run = () => runRow({ state_seq: 2, work_order_id: "wo-9" });

  test("a dispatched step past the grace is dispatched again, up to MAX_DISPATCHES, then fails", async () => {
    const late = new Date(Date.now() - DISPATCH_GRACE_MS - 1000);
    let { db } = stepDb({ status: "dispatched", dispatched_at: late, dispatches: MAX_DISPATCHES - 1 });
    const a = spyEngine(db);
    await a.eng.driveStep(run());
    expect(a.sp.dispatched).toEqual([["wo-9", "TRIAGE"]]);

    const b = stepDb({ status: "dispatched", dispatched_at: late, dispatches: MAX_DISPATCHES });
    const e = spyEngine(b.db);
    await e.eng.driveStep(run());
    expect(e.sp.dispatched).toEqual([]);
    expect(b.updates.map(([id, f]) => [id, f.status, f.error])).toEqual([
      ["s1", "failed", `SuperPlane did not start the step after ${MAX_DISPATCHES} dispatches`],
    ]);

    ({ db } = stepDb({ status: "dispatched", dispatched_at: new Date() }));
    const c = spyEngine(db);
    await c.eng.driveStep(run());
    expect(c.sp.dispatched).toEqual([]);
  });

  test("an interrupted step runs again as the next try without counting", async () => {
    const { db } = stepDb({ status: "interrupted" });
    const { eng, sp, writes } = spyEngine(db);
    await eng.driveStep(run());
    expect(sp.dispatched).toEqual([["wo-9", "TRIAGE"]]);
    expect(writes.filter((w) => w[0] === "q").map((w) => w[2])).toEqual([["s2"]]);
  });

  test("a failed step is retried max_step_retries times, then escalates", async () => {
    const failed = { status: "failed", state_seq: 2, error: "boom" } as const;
    const retries = makeEngine().eng.ctx.cfg.limit("max_step_retries");
    const within = stepDb(failed, Array.from({ length: retries }, () => failed));
    const a = spyEngine(within.db);
    await a.eng.driveStep(run());
    expect(a.sp.dispatched).toHaveLength(1);
    expect(a.calls.escalations).toEqual([]);

    const over = stepDb(failed, [...Array.from({ length: retries + 1 }, () => failed), { status: "failed", state_seq: 1 }]);
    const b = spyEngine(over.db);
    await b.eng.driveStep(run());
    expect(b.sp.dispatched).toEqual([]);
    expect(b.calls.escalations).toEqual(["TRIAGE step failed: boom"]);
  });
});

describe("waiting", () => {
  const ticket = (comments: Partial<Ticket["comments"][number]>[]): Ticket =>
    ({ ref: "acme/api#1", state: "open", comments: comments.map((c, i) => ({ id: i, author: "a", body: "", from_factory: false, ...c })) }) as Ticket;

  function waitingEngine(t: Ticket) {
    const s = spyEngine();
    s.eng.ctx.intake = { get: async () => t } as any;
    return s;
  }
  const since = new Date("2026-03-04T05:06:07.890Z");

  test("NEEDS_INFO resumes TRIAGE on a person's comment after waiting_since, with the refreshed ticket", async () => {
    const t = ticket([{ created_at: "2026-03-04T05:07:00Z", body: "here" }]);
    const { eng, calls, writes } = waitingEngine(t);
    await eng.checkWaiting(runRow({ state: "NEEDS_INFO", waiting_since: since, issue_ref: "acme/api#1" }));
    expect(writes).toContainEqual(["run", "r1", { ticket: t }]);
    expect(calls.moves).toEqual([["TRIAGE", "the author answered", null, {}]]);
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

  test("AWAIT_PLAN_APPROVAL moves to IMPLEMENT only on '/factory approve'", async () => {
    const plain = waitingEngine(ticket([{ created_at: "2026-03-04T05:07:00Z", body: "looks good" }]));
    await plain.eng.checkWaiting(runRow({ state: "AWAIT_PLAN_APPROVAL", waiting_since: since }));
    expect(plain.calls.moves).toEqual([]);
    const ok = waitingEngine(ticket([{ created_at: "2026-03-04T05:07:00Z", body: "yes\n/factory approve" }]));
    await ok.eng.checkWaiting(runRow({ state: "AWAIT_PLAN_APPROVAL", waiting_since: since }));
    expect(ok.calls.moves).toEqual([["IMPLEMENT", "plan approved", 1, {}]]);
  });
});

describe("side channels", () => {
  test("a notice is sent once per key and only for configured events", async () => {
    const effects = new Map<string, unknown>();
    const { eng } = makeEngine({
      effect: async (k) => (effects.has(k) ? ({ key: k } as any) : null),
      recordEffect: async (k, _r, _kind, v) => void effects.set(k, v),
    });
    const sent: string[] = [];
    eng.ctx.redactor = { text: (s) => s };
    eng.ctx.notifier = { notify: async (event) => void sent.push(event) };
    const run = { id: "r1", issue_ref: "acme/api#1", ticket: { url: "u" } } as unknown as Run;
    await eng.notify(run, "ESCALATED", "a");
    await eng.notify(run, "ESCALATED", "b");
    await eng.notify(run, "NEEDS_INFO", "q", "3");
    await eng.notify(run, "NEEDS_INFO", "q", "5");
    await eng.notify(run, "NOT_CONFIGURED", "x");
    expect(sent).toEqual(["ESCALATED", "NEEDS_INFO", "NEEDS_INFO"]);
    expect([...effects.keys()]).toEqual(["r1:notify:ESCALATED:", "r1:notify:NEEDS_INFO:3", "r1:notify:NEEDS_INFO:5"]);
  });

  test("a failed notice is not recorded and does not throw", async () => {
    const effects: string[] = [];
    const { eng } = makeEngine({ effect: async () => null, recordEffect: async (k) => void effects.push(k) });
    eng.ctx.redactor = { text: (s) => s };
    eng.ctx.notifier = {
      notify: async () => {
        throw new Error("slack down");
      },
    };
    await eng.notify({ id: "r1", issue_ref: "x#1", ticket: { url: "u" } } as unknown as Run, "ESCALATED", "m");
    expect(effects).toEqual([]);
  });

  test("mirror failures are swallowed; without a work order nothing is mirrored", async () => {
    const { eng } = makeEngine();
    const seen: string[] = [];
    eng.ctx.redactor = { text: (s) => s };
    eng.ctx.superplane = {
      comment: async (wo: string) => {
        seen.push(wo);
        throw new Error("down");
      },
      artifact: async () => {
        throw new Error("down");
      },
      close: async () => {
        throw new Error("down");
      },
    } as any;
    await eng.mirrorComment(runRow({ work_order_id: "wo-1" }), "b");
    await eng.mirrorArtifact(runRow({ work_order_id: "wo-1" }), "t", "b");
    await eng.closeWorkOrder(runRow({ work_order_id: "wo-1" }), "failed");
    await eng.mirrorComment(runRow(), "b");
    expect(seen).toEqual(["wo-1"]);
  });
});

describe("the plan and verdict text the engine posts", () => {
  const run = (state: string) => runRow({ state, state_seq: 3, fix_attempts: 0, issue_ref: "acme/api#1" });

  test("the plan-approval comment carries the numbered plan", async () => {
    const { eng, calls } = spyEngine({}, { plan_approval: { required_for_risk: ["high"] } });
    const plan = { summary: "Add CSV export.", steps: ["Add toCsv", "Add the button"], files: ["src/csv.ts"], risk: "high", risk_reason: "touches auth" };
    await eng.onSuccess(run("PLAN"), stepRow(plan));
    expect(calls.comments[0]![1]).toContain("Add CSV export.\n\n1. Add toCsv\n2. Add the button\n\nFiles: src/csv.ts\n\nRisk: high");
  });

  test("the verdict artifact lists the checks", async () => {
    const { eng } = spyEngine();
    const mirrored: [string, string][] = [];
    eng.mirrorArtifact = async (_run, title, body) => void mirrored.push([title, body]);
    const verdict = { verdict: "fail", commit_sha: "abc", tamper_check: "pass", summary: "S", checks: [{ name: "n", result: "fail", detail: "d" }, { name: "m", result: "pass" }] };
    await eng.onSuccess(run("VERIFY"), stepRow(verdict));
    expect(mirrored).toEqual([["Verdict (fail)", "**fail** on `abc` (tamper_check: pass)\n\nS\n\n- n: fail d\n- m: pass"]]);
  });
});
