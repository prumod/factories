/**
 * The store and the engine against a real Postgres. Set FACTORY_TEST_DATABASE_URL to a server
 * where the user may create databases (test/with-postgres.sh starts a throwaway one); each test
 * gets its own fresh database. Without the variable every test here is skipped.
 */
import { createHash, randomBytes } from "node:crypto";
import { ACTION_STATES } from "@factory/api/chat";
import pg from "pg";
import { afterAll, afterEach, describe, expect, test } from "vitest";

import { marker, type Ticket, type TicketComment } from "../src/adapters/intake.js";
import { load } from "../src/config.js";
import type { EngineCtx, SandboxInfo, StepCtx, StepExecutor } from "../src/ctx.js";
import { PgDb, SCHEMA, type Run, type Step } from "../src/db.js";
import { Engine, MAX_DISPATCHES, PIPELINE, RunActionError, TERMINAL } from "../src/engine.js";
import { ticket as ticketForAgent } from "../src/steps.js";

type Dict = Record<string, any>;

const ADMIN_URL = process.env.FACTORY_TEST_DATABASE_URL;
if (!ADMIN_URL) {
  console.warn("engine-db.test.ts: FACTORY_TEST_DATABASE_URL is not set; the Postgres tests are skipped (run test/with-postgres.sh).");
}
const dbTest = ADMIN_URL ? test : test.skip;

const opened: PgDb[] = [];
const created: string[] = [];

/** A fresh, migrated database for one test. */
async function freshDb(): Promise<{ db: PgDb; url: string }> {
  const name = `factory_t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  created.push(name);
  const u = new URL(ADMIN_URL!);
  u.pathname = `/${name}`;
  const db = new PgDb({ connectionString: u.toString() });
  opened.push(db);
  await db.migrate();
  return { db, url: u.toString() };
}

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
});

afterAll(async () => {
  if (!ADMIN_URL || created.length === 0) return;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  for (const name of created) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
});

let issueNo = 0;
function makeTicket(over: Partial<Ticket> = {}): Ticket {
  const n = ++issueNo;
  return {
    source: "github",
    ref: `acme/api#${n}`,
    repo: "acme/api",
    number: n,
    title: `issue ${n}`,
    body: "please do it",
    url: `https://example.test/acme/api/issues/${n}`,
    author: "alice",
    labels: ["factory"],
    state: "open",
    created_at: new Date(Date.now() - 60_000 + n).toISOString(),
    comments: [],
    ...over,
  };
}

/** The outside world: GitHub issues, the SuperPlane board, Slack, OpenSandbox and the step handlers. */
class World {
  tickets = new Map<string, Ticket>();
  automation = new Map<string, string>();
  /** Posted comments by idempotency key, as GitHubIntake finds them by marker. */
  comments = new Map<string, { ref: string; body: string }>();
  commentCalls: string[] = [];
  /** GitHub is slow to show a new comment: it is posted, but a read right after does not list it. */
  lagging = false;
  notices: [string, string, string][] = [];
  workOrders: string[] = [];
  /** Dispatches SuperPlane has not yet answered with a start callback. */
  pendingStarts: [string, string][] = [];
  dispatches: [string, string][] = [];
  mirrored: [string, string][] = [];
  woClosed: [string, string][] = [];
  sandboxes: SandboxInfo[] = [];
  deletedSandboxes: string[] = [];
  /** Scripted step results per state, used in order; a function result may also hang or fail. */
  script = new Map<string, Array<Dict | ((step: Step) => Promise<Dict>)>>();
  executed: string[] = [];

  open(t: Ticket, automation = "issue-assigned"): Ticket {
    this.tickets.set(t.ref, t);
    this.automation.set(t.ref, automation);
    return t;
  }

  say(ref: string, body: string, fromFactory = false): void {
    const t = this.tickets.get(ref)!;
    const c: TicketComment = { id: t.comments.length + 1, author: fromFactory ? "factory" : "alice", body, created_at: new Date().toISOString(), from_factory: fromFactory };
    t.comments.push(c);
  }

  plan(state: string, ...results: Array<Dict | ((step: Step) => Promise<Dict>)>): void {
    this.script.set(state, [...(this.script.get(state) ?? []), ...results]);
  }

  ctx(db: PgDb): EngineCtx {
    const w = this;
    const execute: StepExecutor = async (ctx, stepId) => {
      const step = (await ctx.db.getStep(stepId))!;
      w.executed.push(`${step.state}#${step.try}`);
      const queue = w.script.get(step.state) ?? [];
      const next = queue.shift();
      if (next === undefined) throw new Error(`no scripted result for ${step.state}`);
      try {
        const out = typeof next === "function" ? await next(step) : next;
        await ctx.db.updateStep(stepId, { status: "succeeded", outcome: out, finished_at: new Date() });
      } catch (e) {
        await ctx.db.updateStep(stepId, { status: "failed", error: (e as Error).message, finished_at: new Date() });
      }
    };
    return {
      cfg: load(),
      db,
      execute,
      redactor: { text: (s) => s.replaceAll("tok-secret", "[REDACTED]") },
      intake: {
        // The issues that still match an automation trigger: open, labelled, assigned to the factory.
        poll: async () =>
          [...w.tickets.values()].filter((t) => t.state === "open" && w.automation.has(t.ref)).map((t): [string, Ticket] => [w.automation.get(t.ref)!, structuredClone(t)]),
        get: async (ref) => structuredClone(w.tickets.get(ref)!),
        comment: async (ref, key, body) => {
          w.commentCalls.push(key);
          if (!w.comments.has(key)) {
            w.comments.set(key, { ref, body });
            // GitHub shows the factory's comment on the issue, marked as its own.
            if (!w.lagging) w.say(ref, `${body}\n\n${marker(key)}`, true);
          }
          return `https://example.test/${ref}#${key}`;
        },
      },
      notifier: { notify: async (event, runId, _ref, _url, message) => void w.notices.push([event, runId, message]) },
      superplane: {
        createWorkOrder: async () => {
          w.workOrders.push(`wo-${w.workOrders.length + 1}`);
          return w.workOrders.at(-1)!;
        },
        dispatch: async (wo, state) => {
          w.dispatches.push([wo, state]);
          w.pendingStarts.push([wo, state]);
        },
        comment: async (wo, body) => void w.mirrored.push([wo, body]),
        artifact: async (wo, _kind, data) => void w.mirrored.push([wo, `artifact: ${data.title}`]),
        close: async (wo, result) => void w.woClosed.push([wo, result]),
      },
      sandboxes: {
        list: async () => w.sandboxes,
        delete: async (id) => void w.deletedSandboxes.push(id),
      },
    };
  }

  /** SuperPlane's lines call the factory back for every dispatch; wait for the started steps. */
  async deliver(eng: Engine): Promise<void> {
    for (const [wo, state] of this.pendingStarts.splice(0)) await eng.startFromSuperplane(wo, state);
    await Promise.all([...eng.inflight]);
  }
}

/** One scheduler tick with intake due, then SuperPlane's callbacks and the steps they start. */
async function cycle(eng: Engine, w: World): Promise<void> {
  eng.lastIntake = 0;
  await eng.tick();
  await w.deliver(eng);
}

async function runUntil(eng: Engine, w: World, db: PgDb, ref: string, state: string, max = 30): Promise<Run> {
  for (let i = 0; i < max; i++) {
    const run = await db.runForIssue(ref);
    if (run?.state === state && !(state === "OPEN_PR" && !run.pr?.done)) return run;
    await cycle(eng, w);
  }
  const run = await db.runForIssue(ref);
  throw new Error(`run for ${ref} did not reach ${state}; it is in ${run?.state} (${JSON.stringify(await db.states(run!.id))})`);
}

async function stateNames(db: PgDb, runId: string): Promise<string[]> {
  return (await db.states(runId)).map((s) => s.state);
}

describe("store", () => {
  dbTest("migrate is idempotent and safe to run concurrently under the advisory lock", async () => {
    const { db, url } = await freshDb();
    const others = [new PgDb({ connectionString: url }), new PgDb({ connectionString: url })];
    opened.push(...others);
    await Promise.all([db.migrate(), ...others.map((o) => o.migrate())]);
    const cols = await db.q<{ table_name: string; column_name: string }>(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position",
    );
    const byTable: Record<string, string[]> = {};
    for (const c of cols) (byTable[c.table_name] ??= []).push(c.column_name);
    expect(Object.keys(byTable).sort()).toEqual(["chat_messages", "chat_session_bindings", "downtime", "effects", "heartbeat", "run_states", "runs", "steps"]);
    expect(byTable.runs).toContain("automation");
    // Every column of SCHEMA's CREATE TABLE statements exists.
    for (const [, table, body] of SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g)) {
      const names = body!.split("\n").map((l) => l.trim().split(" ")[0]!).filter((n) => /^[a-z_]+$/.test(n) && n !== "UNIQUE");
      expect(byTable[table!]).toEqual(names);
    }
  });

  dbTest("a heartbeat gap longer than the limit is stored as downtime; shorter gaps are not", async () => {
    const { db } = await freshDb();
    const t = (h: number, m = 0) => new Date(Date.UTC(2026, 10, 16, h, m));
    await db.heartbeat(t(8, 55), 120); // first heartbeat: nothing to compare with
    await db.heartbeat(t(8, 56), 120); // 60 s: running
    await db.heartbeat(t(23, 0), 120); // suspended 08:56-23:00
    await db.heartbeat(t(22, 0), 120); // a clock that went back does not move the heartbeat back
    await db.heartbeat(t(23, 1), 120);
    expect(await db.downtimeS(t(8, 50), t(23, 5))).toBe((14 * 60 + 4) * 60);
    // Only the part of the downtime inside the window counts.
    expect(await db.downtimeS(t(12, 0), t(13, 0))).toBe(3600);
    expect(await db.downtimeS(t(23, 0), t(23, 5))).toBe(0);
  });

  dbTest("an old database without runs.automation gains the column", async () => {
    const { db } = await freshDb();
    await db.q("ALTER TABLE runs DROP COLUMN automation");
    await db.migrate();
    expect(await db.q("SELECT automation FROM runs")).toEqual([]);
  });

  dbTest("runs: the latest per issue, JSONB round trip, transitions bump state_seq and write run_states", async () => {
    const { db } = await freshDb();
    const t = makeTicket();
    const run = (await db.createRun("run-a", t, "v1", "issue-assigned"))!;
    expect(run).toMatchObject({ id: "run-a", issue_ref: t.ref, state: "RECEIVED", state_seq: 1, automation: "issue-assigned", fix_attempts: 0, verdict_history: [], pr: {} });
    expect(run.ticket).toEqual(t);
    expect(run.state_entered_at).toBeInstanceOf(Date);
    expect(run.arrival_at.toISOString()).toBe(t.created_at);
    expect(await db.runForIssue(t.ref)).toMatchObject({ id: "run-a" });
    expect(await db.createRun("run-b", t, "v1", "issue-assigned")).toMatchObject({ id: "run-b", issue_ref: t.ref });
    expect(await db.runForIssue(t.ref)).toMatchObject({ id: "run-b" });

    await db.updateRun("run-a", { verdict_history: [{ a: 1 }, { b: [2] }], feedback: null, pr: { url: "u" }, branch: "b" });
    let r = (await db.getRun("run-a"))!;
    expect(r.verdict_history).toEqual([{ a: 1 }, { b: [2] }]);
    expect(r.feedback).toBeNull();
    expect((await db.one<{ t: string }>("SELECT jsonb_typeof(feedback) AS t FROM runs WHERE id = 'run-a'"))!.t).toBe("null"); // psycopg's Jsonb(None)
    expect(r.branch).toBe("b");

    await db.transition("run-a", "TRIAGE", "go", null, { fix_attempts: 2 });
    r = (await db.getRun("run-a"))!;
    expect([r.state, r.state_seq, r.fix_attempts]).toEqual(["TRIAGE", 2, 2]);
    expect(await db.states("run-a")).toMatchObject([
      { state: "RECEIVED", reason: "labelled issue", attempt: null },
      { state: "TRIAGE", reason: "go", attempt: null },
    ]);
    // A failing transition changes nothing: the state, the seq and run_states roll back together.
    await expect(db.transition("run-a", "PLAN", "x", 1, { no_such_column: 1 } as any)).rejects.toThrow();
    expect(await db.getRun("run-a")).toMatchObject({ state: "TRIAGE", state_seq: 2 });
    expect(await db.states("run-a")).toHaveLength(2);
  });

  dbTest("open_runs leaves out terminal runs and finished PRs, oldest arrival first", async () => {
    const { db } = await freshDb();
    const t1 = makeTicket({ created_at: "2026-01-02T00:00:00Z" });
    const t2 = makeTicket({ created_at: "2026-01-01T00:00:00Z" });
    const t3 = makeTicket();
    const t4 = makeTicket();
    for (const [id, t] of [["a", t1], ["b", t2], ["c", t3], ["d", t4]] as const) await db.createRun(id, t, "v", "x");
    await db.transition("c", "ESCALATED", "x");
    await db.transition("d", "OPEN_PR", "x", null, { pr: { done: true } });
    expect((await db.openRuns()).map((r) => r.id)).toEqual(["b", "a"]);
    await db.updateRun("d", { pr: { done: false } });
    expect((await db.openRuns()).map((r) => r.id)).toEqual(["b", "a", "d"]);
  });

  dbTest("steps: one per (seq, try), claimed once, JSONB lists stay lists", async () => {
    const { db } = await freshDb();
    const run = (await db.createRun("r", makeTicket(), "v", "x"))!;
    const s = await db.createStep(run, "triage", "m", 1);
    expect(s).toMatchObject({ id: "r-s1-t1", state: "RECEIVED", state_seq: 1, try: 1, status: "pending", dispatches: 0, models_used: [] });
    expect(await db.createStep(run, "other", null, 1)).toMatchObject({ role: "triage" }); // ON CONFLICT DO NOTHING
    await db.createStep(run, "triage", "m", 2);
    expect((await db.currentStep(run))!.id).toBe("r-s1-t2");
    expect(await db.claimStep("r-s1-t2")).toBe(true);
    expect(await db.claimStep("r-s1-t2")).toBe(false);
    expect((await db.runningSteps()).map((x) => x.id)).toEqual(["r-s1-t2"]);
    await db.updateStep("r-s1-t1", { models_used: ["a", "b"], transcripts: ["t"], outcome: { k: [1] }, error: "e" });
    expect(await db.getStep("r-s1-t1")).toMatchObject({ models_used: ["a", "b"], transcripts: ["t"], outcome: { k: [1] }, error: "e" });
    expect((await db.stepsForRun("r")).map((x) => x.try)).toEqual([1, 2]);
  });

  dbTest("effects are recorded once per key", async () => {
    const { db } = await freshDb();
    await db.recordEffect("k1", "r", "notification", { n: 1 });
    await db.recordEffect("k1", "r", "notification", { n: 2 });
    await db.recordEffect("k2", "r", "push", ["x"]);
    expect((await db.effect("k1"))!.value).toEqual({ n: 1 });
    expect(await db.effect("nope")).toBeNull();
    expect((await db.effectsForRun("r")).map((e) => e.key)).toEqual(["k1", "k2"]);
    expect((await db.effectsForRun("r", "push")).map((e) => e.value)).toEqual([["x"]]);
  });
});

describe("engine on Postgres", () => {
  dbTest("a run reaches every non-terminal state and opens a PR", async () => {
    const { db } = await freshDb();
    const w = new World();
    const ctx = w.ctx(db);
    ctx.cfg.raw.plan_approval = { required_for_risk: ["high"] };
    const eng = new Engine(ctx);
    const t = w.open(makeTicket());

    w.plan("TRIAGE", { decision: "needs_info", summary: "unclear", questions: ["Which endpoint? tok-secret"] });
    w.plan("TRIAGE", { decision: "accept", summary: "clear now", deliverable: "D", verification: "V" });
    w.plan("PLAN", { summary: "S", steps: ["a"], files: ["f"], risk: "high", risk_reason: "auth" });
    w.plan("IMPLEMENT", { ok: true, head_sha: "1111111111111111" }, { ok: true, head_sha: "2222222222222222" });
    w.plan("VERIFY", { verdict: "fail", commit_sha: "1111", tamper_check: "pass", summary: "bug", checks: [] });
    w.plan("VERIFY", { verdict: "pass", commit_sha: "2222", tamper_check: "pass", summary: "ok", checks: [] });
    w.plan("OPEN_PR", { ci: "success" });

    let run = await runUntil(eng, w, db, t.ref, "NEEDS_INFO");
    expect(run.waiting_since).toBeInstanceOf(Date);
    expect(w.comments.get(`${run.id}:needs_info:2`)!.body).toContain("[REDACTED]");
    expect(w.notices).toEqual([["NEEDS_INFO", run.id, "needs information: Which endpoint? [REDACTED]"]]);
    await cycle(eng, w);
    expect((await db.getRun(run.id))!.state).toBe("NEEDS_INFO"); // nobody answered yet

    w.say(t.ref, "the /users one");
    run = await runUntil(eng, w, db, t.ref, "AWAIT_PLAN_APPROVAL");
    expect(run.plan).toMatchObject({ risk: "high" });
    expect(w.comments.has(`${run.id}:deliverable:4`)).toBe(true);
    expect(w.comments.has(`${run.id}:approval:5`)).toBe(true);
    w.say(t.ref, "fine by me");
    await cycle(eng, w);
    expect((await db.getRun(run.id))!.state).toBe("AWAIT_PLAN_APPROVAL");

    w.say(t.ref, "/factory approve");
    run = await runUntil(eng, w, db, t.ref, "OPEN_PR");
    expect(run.pr).toEqual({ ci: "success", done: true });
    expect(run.fix_attempts).toBe(1);
    expect(run.feedback).toMatchObject({ source: "verifier" });
    expect((run.verdict_history ?? []).map((v) => v.verdict)).toEqual(["fail", "pass"]);
    expect(await stateNames(db, run.id)).toEqual([
      "RECEIVED", "TRIAGE", "NEEDS_INFO", "TRIAGE", "PLAN", "AWAIT_PLAN_APPROVAL", "IMPLEMENT", "VERIFY", "IMPLEMENT", "VERIFY", "OPEN_PR",
    ]);
    expect((await db.states(run.id)).map((s) => s.attempt)).toEqual([null, null, null, null, null, null, 1, null, 2, null, null]);
    expect(w.executed).toEqual(["TRIAGE#1", "TRIAGE#1", "PLAN#1", "IMPLEMENT#1", "VERIFY#1", "IMPLEMENT#1", "VERIFY#1", "OPEN_PR#1"]);
    expect(w.workOrders).toEqual(["wo-1"]);
    expect(w.mirrored.filter(([, b]) => b.includes("→")).map(([, b]) => b.split(":")[0])).toEqual([
      "RECEIVED → TRIAGE", "TRIAGE → NEEDS_INFO", "NEEDS_INFO → TRIAGE", "TRIAGE → PLAN", "PLAN → AWAIT_PLAN_APPROVAL",
      "AWAIT_PLAN_APPROVAL → IMPLEMENT", "IMPLEMENT → VERIFY", "VERIFY → IMPLEMENT", "IMPLEMENT → VERIFY", "VERIFY → OPEN_PR",
    ]);
    // A finished run leaves the scheduler.
    expect(await db.openRuns()).toEqual([]);
    const [code, body] = await eng.stepStatus("wo-1", "OPEN_PR");
    expect([code, body.status, body.run_state]).toEqual([200, "succeeded", "OPEN_PR"]);
  });

  dbTest("triage rejects: REJECTED, the reason posted, the issue left open, the work order closed", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    w.plan("TRIAGE", { decision: "reject", summary: "s", reason: "out of scope" });
    const run = await runUntil(eng, w, db, t.ref, "REJECTED");
    expect(w.tickets.get(t.ref)!.state).toBe("open");
    expect(w.comments.get(`${run.id}:rejected`)!.body).toContain("out of scope");
    expect(w.woClosed).toEqual([["wo-1", "rejected"]]);
    expect(await stateNames(db, run.id)).toEqual(["RECEIVED", "TRIAGE", "REJECTED"]);
  });

  dbTest("an issue closed by a person rejects its run without commenting", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    await cycle(eng, w); // RECEIVED -> TRIAGE; the TRIAGE step is dispatched next tick
    await eng.tick();
    const run = (await db.runForIssue(t.ref))!;
    expect((await db.currentStep(run))!.status).toBe("dispatched");
    w.tickets.get(t.ref)!.state = "closed";
    await cycle(eng, w);
    expect((await db.getRun(run.id))!.state).toBe("REJECTED");
    expect((await db.states(run.id)).at(-1)!.reason).toBe("issue closed by a person");
    expect(w.comments.size).toBe(0);
    expect((await db.currentStep(run))!).toMatchObject({ status: "interrupted", error: "run left the state" });
  });

  dbTest("max_concurrent_runs queues later runs in RECEIVED", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const a = w.open(makeTicket());
    const b = w.open(makeTicket());
    await cycle(eng, w);
    expect((await db.runForIssue(a.ref))!.state).toBe("TRIAGE");
    expect((await db.runForIssue(b.ref))!.state).toBe("RECEIVED");
  });

  dbTest("the fix loop stops at max_fix_attempts and escalates", async () => {
    const { db } = await freshDb();
    const w = new World();
    const ctx = w.ctx(db);
    const eng = new Engine(ctx);
    const limit = ctx.cfg.limit("max_fix_attempts");
    const t = w.open(makeTicket());
    w.plan("TRIAGE", { decision: "accept", summary: "ok", deliverable: "D", verification: "V" });
    w.plan("PLAN", { summary: "S", steps: [], files: [], risk: "low" });
    for (let i = 0; i <= limit; i++) w.plan("IMPLEMENT", { ok: false, reason: `broken ${i}` });
    const run = await runUntil(eng, w, db, t.ref, "ESCALATED");
    expect(run.fix_attempts).toBe(limit);
    const names = await stateNames(db, run.id);
    expect(names.filter((s) => s === "IMPLEMENT")).toHaveLength(limit + 1);
    expect((await db.states(run.id)).at(-1)!.reason).toBe(`implement: broken ${limit} (after ${limit} fix attempts)`);
    expect(w.notices.map((n) => n[0])).toEqual(["ESCALATED"]);
    expect(w.woClosed).toEqual([["wo-1", "failed"]]);
    expect(w.comments.get(`${run.id}:escalated`)!.body).toContain("after 2 fix attempts");
  });

  dbTest("a failing step is retried max_step_retries times, then the run escalates", async () => {
    const { db } = await freshDb();
    const w = new World();
    const ctx = w.ctx(db);
    const eng = new Engine(ctx);
    const t = w.open(makeTicket());
    const retries = ctx.cfg.limit("max_step_retries");
    for (let i = 0; i <= retries; i++) {
      w.plan("TRIAGE", async () => {
        throw new Error(`sandbox died ${i}`);
      });
    }
    const run = await runUntil(eng, w, db, t.ref, "ESCALATED");
    expect(w.executed).toEqual(Array.from({ length: retries + 1 }, (_, i) => `TRIAGE#${i + 1}`));
    expect((await db.states(run.id)).at(-1)!.reason).toBe(`TRIAGE step failed: sandbox died ${retries}`);
  });

  dbTest("a state past its timeout escalates and kills the step's sandbox", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    let release!: () => void;
    w.plan("TRIAGE", async (step) => {
      await db.updateStep(step.id, { sandbox_id: "sb-1" });
      await new Promise<void>((r) => (release = r));
      return { decision: "accept", summary: "late", deliverable: "D", verification: "V" };
    });
    await cycle(eng, w); // RECEIVED -> TRIAGE
    eng.lastIntake = 0;
    await eng.tick(); // dispatch
    for (const [wo, state] of w.pendingStarts.splice(0)) await eng.startFromSuperplane(wo, state);
    await new Promise((r) => setTimeout(r, 50));
    const run = (await db.runForIssue(t.ref))!;
    expect((await db.currentStep(run))!.status).toBe("running");
    await db.q("UPDATE runs SET state_entered_at = now() - interval '16 minutes' WHERE id = $1", run.id);
    await eng.tick(); // not cycle(): the step is still running
    expect((await db.getRun(run.id))!.state).toBe("ESCALATED");
    expect((await db.states(run.id)).at(-1)!.reason).toBe("TRIAGE timed out after 15 minutes");
    expect(w.deletedSandboxes).toEqual(["sb-1"]);
    release();
    await Promise.all([...eng.inflight]);
    // The late result lands on its own step row only; the run stays ESCALATED.
    expect((await db.getRun(run.id))!.state).toBe("ESCALATED");
    expect(await db.openRuns()).toEqual([]);
  });

  dbTest("SuperPlane that never starts the step: dispatched again after the grace, then the step fails", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    await cycle(eng, w); // RECEIVED -> TRIAGE
    w.pendingStarts.length = 0;
    eng.lastIntake = 0;
    await eng.tick();
    const run = (await db.runForIssue(t.ref))!;
    const back = () => db.q("UPDATE steps SET dispatched_at = now() - interval '5 minutes' WHERE run_id = $1", run.id);
    for (let i = 0; i < 3; i++) {
      await back();
      eng.lastIntake = 0;
      await eng.tick();
    }
    const step = (await db.currentStep(run))!;
    expect(step).toMatchObject({ try: 1, status: "failed", dispatches: 3, error: "SuperPlane did not start the step after 3 dispatches" });
    expect(w.dispatches).toHaveLength(MAX_DISPATCHES); // the first dispatch and two after the grace
  });

  dbTest("recover after a restart: running steps are interrupted, run again uncounted, leftover sandboxes deleted", async () => {
    const { db, url } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    w.plan("TRIAGE", () => new Promise<Dict>(() => undefined)); // the old process dies mid-step
    await cycle(eng, w); // RECEIVED -> TRIAGE
    eng.lastIntake = 0;
    await eng.tick();
    for (const [wo, state] of w.pendingStarts.splice(0)) await eng.startFromSuperplane(wo, state);
    const run = (await db.runForIssue(t.ref))!;
    expect((await db.currentStep(run))!.status).toBe("running");

    // A new process: a new pool and a new engine on the same database.
    const db2 = new PgDb({ connectionString: url });
    opened.push(db2);
    w.sandboxes = [{ id: "sb-old", metadata: { factory: "1" } }, { id: "sb-other", metadata: {} }, { id: "sb-none" }];
    w.plan("TRIAGE", { decision: "accept", summary: "ok", deliverable: "D", verification: "V" });
    const eng2 = new Engine(w.ctx(db2));
    await eng2.recover();
    expect(await db2.getStep(`${run.id}-s2-t1`)).toMatchObject({ status: "interrupted", error: "orchestrator restarted" });
    expect(w.deletedSandboxes).toEqual(["sb-old"]);
    const [code, body] = await eng2.stepStatus(run.work_order_id!, "TRIAGE");
    expect([code, body.status]).toEqual([202, "interrupted"]); // not done: the run will run it again
    await runUntil(eng2, w, db2, t.ref, "PLAN");
    expect(w.executed).toEqual(["TRIAGE#1", "TRIAGE#2"]);
    expect((await db2.stepsForRun(run.id)).filter((s) => s.state === "TRIAGE").map((s) => s.status)).toEqual(["interrupted", "succeeded"]);
  });

  dbTest("recover survives a sandbox service that cannot list", async () => {
    const { db } = await freshDb();
    const w = new World();
    const ctx = w.ctx(db);
    ctx.sandboxes.list = async () => {
      throw new Error("OpenSandbox down");
    };
    await new Engine(ctx).recover();
  });

  dbTest("comments and notices are idempotent when a transition fails after them", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    w.plan("TRIAGE", { decision: "needs_info", summary: "?", questions: ["Q"] });
    await cycle(eng, w); // RECEIVED -> TRIAGE
    await cycle(eng, w); // dispatch, step succeeds
    const realMove = eng.move.bind(eng);
    let fail = true;
    eng.move = async (...a) => {
      if (fail) {
        fail = false;
        throw new Error("database blip");
      }
      return realMove(...a);
    };
    await cycle(eng, w); // on_success: comment, notify, move fails
    const run = (await db.runForIssue(t.ref))!;
    expect(run.state).toBe("TRIAGE");
    await cycle(eng, w); // on_success again
    expect((await db.getRun(run.id))!.state).toBe("NEEDS_INFO");
    expect(w.commentCalls).toEqual([`${run.id}:needs_info:2`, `${run.id}:needs_info:2`]);
    expect(w.comments.size).toBe(1);
    expect(w.notices).toHaveLength(1);
    expect((await db.effectsForRun(run.id, "notification")).map((e) => e.key)).toEqual([`${run.id}:notify:NEEDS_INFO:2`]);
  });

  dbTest("start_from_superplane: unknown work order, wrong state, and a second start of the same step", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    w.plan("TRIAGE", () => new Promise<Dict>(() => undefined));
    expect(await eng.startFromSuperplane("wo-x", "TRIAGE")).toEqual([404, { error: "unknown work order" }]);
    await cycle(eng, w);
    eng.lastIntake = 0;
    await eng.tick();
    const run = (await db.runForIssue(t.ref))!;
    expect(await eng.startFromSuperplane("wo-1", "PLAN")).toEqual([409, { error: "run is in TRIAGE, not PLAN" }]);
    expect(await eng.startFromSuperplane("wo-1", "TRIAGE")).toEqual([202, { step_id: `${run.id}-s2-t1`, status: "running" }]);
    expect(await eng.startFromSuperplane("wo-1", "TRIAGE")).toEqual([202, { step_id: `${run.id}-s2-t1`, status: "running" }]);
    expect(w.executed).toEqual(["TRIAGE#1"]);
    expect(await eng.stepStatus("wo-1", "PLAN")).toEqual([202, { status: "none" }]);
  });

  dbTest("an invalid ticket stops intake before any run is created", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    w.open({ ...makeTicket(), number: 0 });
    await expect(eng.intake()).rejects.toThrow(/ticket.schema.json/);
    expect(await db.openRuns()).toEqual([]);
  });
});

describe("operator actions: answer, approve, retry", () => {
  /** A run of a new ticket, put in `state` as the engine would leave it. */
  async function seed(db: PgDb, w: World, state: string, over: Partial<Ticket> = {}): Promise<Run> {
    const t = w.open(makeTicket(over));
    const run = (await db.createRun(`run-${t.number}`, t, "v", "issue-assigned"))!;
    await db.transition(run.id, state, "seeded", null, ["NEEDS_INFO", "AWAIT_PLAN_APPROVAL"].includes(state) ? { waiting_since: new Date() } : {});
    return (await db.getRun(run.id))!;
  }

  dbTest("answer resumes a NEEDS_INFO run with the answer on the issue, and the run goes on to triage", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    w.plan("TRIAGE", { decision: "needs_info", summary: "unclear", questions: ["Which endpoint?"] });
    w.plan("TRIAGE", { decision: "accept", summary: "clear now", deliverable: "D", verification: "V" });
    const waiting = await runUntil(eng, w, db, t.ref, "NEEDS_INFO");

    const { run: resumed } = await eng.answerRun(waiting.id, "the /users one");

    expect(resumed).toMatchObject({ id: waiting.id, state: "TRIAGE" });
    const posted = [...w.comments.entries()].filter(([k]) => k.startsWith(`${waiting.id}:answer`));
    expect(posted).toHaveLength(1);
    expect(posted[0]![1]).toMatchObject({ ref: t.ref });
    expect(posted[0]![1].body).toContain("the /users one");
    expect((await db.states(waiting.id)).at(-1)).toMatchObject({ state: "TRIAGE", reason: "the operator answered" });
    // The agent's next step reads the answer from the issue.
    expect((await db.getRun(waiting.id))!.ticket.comments.map((c: Dict) => c.body).join("\n")).toContain("the /users one");
    await runUntil(eng, w, db, t.ref, "PLAN");
    // The factory's own comment is not read as a second answer by the intake poll.
    expect(await stateNamesOf(db, waiting.id)).toEqual(["RECEIVED", "TRIAGE", "NEEDS_INFO", "TRIAGE", "PLAN"]);
  });

  dbTest("answer posts the issue comment once, however often it is called", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const run = await seed(db, w, "NEEDS_INFO");
    await eng.answerRun(run.id, "yes");
    await expect(eng.answerRun(run.id, "yes")).rejects.toBeInstanceOf(RunActionError);
    expect([...w.comments.keys()].filter((k) => k.startsWith(`${run.id}:answer`))).toHaveLength(1);
  });

  dbTest("approve moves an AWAIT_PLAN_APPROVAL run to IMPLEMENT, as a /factory approve comment does", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const run = await seed(db, w, "AWAIT_PLAN_APPROVAL");
    const viaComment = await seed(db, w, "AWAIT_PLAN_APPROVAL");
    w.say(viaComment.issue_ref, "/factory approve");
    await eng.checkWaiting(viaComment);

    const { run: approved } = await eng.approveRun(run.id);

    expect(approved).toMatchObject({ id: run.id, state: "IMPLEMENT" });
    const [last] = (await db.states(run.id)).slice(-1);
    const [lastViaComment] = (await db.states(viaComment.id)).slice(-1);
    expect([last!.state, last!.attempt]).toEqual(["IMPLEMENT", 1]);
    expect([last!.state, last!.attempt]).toEqual([lastViaComment!.state, lastViaComment!.attempt]);
    expect(last!.reason).toBe("plan approved by the operator");
  });

  dbTest.each(["ESCALATED", "REJECTED"])("retry starts a new run for the issue of a %s run, as unassigning and reassigning does", async (state) => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const old = await seed(db, w, state);

    const { run: fresh } = await eng.retryRun(old.id);

    expect(fresh).toMatchObject({ state: "RECEIVED", issue_ref: old.issue_ref, automation: old.automation });
    expect(fresh.id).not.toBe(old.id);
    expect((await db.getRun(old.id))!.state).toBe(state);
    expect((await db.runForIssue(old.issue_ref))!.id).toBe(fresh.id);
    expect(w.workOrders).toHaveLength(1);
    expect([...w.comments.keys()]).toEqual([]); // no note, no comment
    // The scheduler works the new run, and intake does not start another one.
    await cycle(eng, w);
    await cycle(eng, w);
    expect((await db.listRuns()).map((r) => r.id).sort()).toEqual([old.id, fresh.id].sort());
    expect((await db.getRun(fresh.id))!.state).toBe("TRIAGE");
  });

  dbTest("retry with a note posts it on the issue, where the new run's agents read it", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const old = await seed(db, w, "ESCALATED");

    const { run: fresh } = await eng.retryRun(old.id, "use the v2 client");

    const posted = [...w.comments.entries()].filter(([k]) => k.startsWith(`${old.id}:retry`));
    expect(posted).toHaveLength(1);
    expect(posted[0]![1].body).toContain("use the v2 client");
    expect(fresh.ticket.comments.map((c: Dict) => c.body).join("\n")).toContain("use the v2 client");
  });

  dbTest("the operator's answer and note are redacted before the run stores them, as before they are posted", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const waiting = await seed(db, w, "NEEDS_INFO");
    const escalated = await seed(db, w, "ESCALATED", { number: 8 });

    await eng.answerRun(waiting.id, "use tok-secret for the API");
    const { run: fresh } = await eng.retryRun(escalated.id, "retry with tok-secret");

    const stored = JSON.stringify([(await db.getRun(waiting.id))!.ticket, fresh.ticket, (await db.runForIssue(escalated.issue_ref))!.ticket]);
    expect(stored).not.toContain("tok-secret");
    expect(stored).toContain("use [REDACTED] for the API");
    expect(stored).toContain("retry with [REDACTED]");
    expect(JSON.stringify([...w.comments.values()])).not.toContain("tok-secret");
    // Nor does the idempotency key, which an effects row would keep, derive from the secret.
    expect([...w.comments.keys()].join()).not.toContain(createHash("sha256").update("use tok-secret for the API").digest("hex").slice(0, 12));
  });

  dbTest("the outcome says whether the operator's words were recorded on the issue; a failed post does not undo the action", async () => {
    const { db } = await freshDb();
    const w = new World();
    const ctx = w.ctx(db);
    const eng = new Engine(ctx);
    const first = await seed(db, w, "NEEDS_INFO");
    const second = await seed(db, w, "NEEDS_INFO", { number: 8 });
    const escalated = await seed(db, w, "ESCALATED", { number: 9 });
    const plain = await seed(db, w, "ESCALATED", { number: 10 });
    const post = ctx.intake.comment;

    expect(await eng.answerRun(first.id, "yes")).toMatchObject({ run: { state: "TRIAGE" }, recorded: true });
    ctx.intake.comment = async () => {
      throw new Error("GitHub is down");
    };
    expect(await eng.answerRun(second.id, "yes")).toMatchObject({ run: { state: "TRIAGE" }, recorded: false });
    expect(await eng.retryRun(escalated.id, "a note")).toMatchObject({ run: { state: "RECEIVED" }, recorded: false });
    // Nothing to record: no note.
    expect((await eng.retryRun(plain.id)).recorded).toBeUndefined();
    ctx.intake.comment = post;
    expect((await eng.approveRun((await seed(db, w, "AWAIT_PLAN_APPROVAL", { number: 11 })).id)).recorded).toBeUndefined();
  });

  /** Run `during` once, right after the first read of a run by `db.getRun`: the engine tick got in between. */
  function interleaveAfterRead(db: PgDb, during: (runId: string) => Promise<unknown>): void {
    const read = db.getRun.bind(db);
    let done = false;
    db.getRun = async (id) => {
      const run = await read(id);
      if (!done) {
        done = true;
        await during(id);
      }
      return run;
    };
  }

  describe("an action that loses a race with the engine tick is refused, and changes nothing", () => {
    for (const tick of ["ESCALATED", "TRIAGE"]) {
      dbTest(`answer, when the tick moved the run to ${tick} after the state was read`, async () => {
        const { db } = await freshDb();
        const w = new World();
        const eng = new Engine(w.ctx(db));
        const run = await seed(db, w, "NEEDS_INFO");
        interleaveAfterRead(db, (id) => db.transition(id, tick, "the tick"));

        await expect(eng.answerRun(run.id, "an answer")).rejects.toMatchObject({ name: "RunActionError", kind: "wrong_state" });

        expect(await stateNamesOf(db, run.id)).toEqual(["RECEIVED", "NEEDS_INFO", tick]);
        expect(w.comments.size).toBe(0);
      });
    }

    dbTest("approve, when the tick rejected the run after the state was read", async () => {
      const { db } = await freshDb();
      const w = new World();
      const eng = new Engine(w.ctx(db));
      const run = await seed(db, w, "AWAIT_PLAN_APPROVAL");
      interleaveAfterRead(db, (id) => db.transition(id, "REJECTED", "issue closed by a person"));

      await expect(eng.approveRun(run.id)).rejects.toMatchObject({ kind: "wrong_state" });

      expect(await stateNamesOf(db, run.id)).toEqual(["RECEIVED", "AWAIT_PLAN_APPROVAL", "REJECTED"]);
    });

    dbTest("retry, when intake started a run for the reassigned issue just before: one new run, not two", async () => {
      const { db } = await freshDb();
      const w = new World();
      const eng = new Engine(w.ctx(db));
      const old = await seed(db, w, "ESCALATED");
      const create = db.createRun.bind(db);
      let raced = false;
      db.createRun = async (id, ...rest) => {
        if (!raced) {
          raced = true;
          await create("run-from-intake", ...rest); // intake's insert lands between retry's checks and its own insert
        }
        return create(id, ...rest);
      };

      await expect(eng.retryRun(old.id, "a note")).rejects.toMatchObject({ kind: "wrong_state", message: expect.stringContaining("newer run") });

      expect((await db.listRuns()).map((r) => r.id).sort()).toEqual(["run-from-intake", old.id].sort());
    });

    dbTest("a move by an engine that read the run before another move is refused", async () => {
      const { db } = await freshDb();
      const w = new World();
      const eng = new Engine(w.ctx(db));
      const stale = await seed(db, w, "NEEDS_INFO");
      await db.transition(stale.id, "ESCALATED", "timed out");

      await expect(eng.move(stale, "TRIAGE", "the author answered")).rejects.toThrow(/changed/);

      expect(await stateNamesOf(db, stale.id)).toEqual(["RECEIVED", "NEEDS_INFO", "ESCALATED"]);
    });
  });

  describe("the operator's words reach the agents as a person's, with no read-after-write on GitHub", () => {
    for (const lagging of [false, true]) {
      dbTest(`answer (GitHub ${lagging ? "does not list" : "lists"} the posted comment yet)`, async () => {
        const { db } = await freshDb();
        const w = new World();
        w.lagging = lagging;
        const eng = new Engine(w.ctx(db));
        const run = await seed(db, w, "NEEDS_INFO");
        w.say(run.issue_ref, "Which endpoint?", true);

        const { run: resumed } = await eng.answerRun(run.id, "the /users one");

        const comments = (await ticketForAgent(w.ctx(db) as unknown as StepCtx, resumed)).comments as TicketComment[];
        expect(comments.filter((c) => c.body.includes("the /users one"))).toEqual([expect.objectContaining({ from_factory: false, body: "the /users one" })]);
        expect(comments.find((c) => c.body.includes("Which endpoint?"))).toMatchObject({ from_factory: true });
        expect(comments.filter((c) => c.from_factory).map((c) => c.body)).not.toContain(expect.stringContaining("the /users one"));
      });

      dbTest(`retry note (GitHub ${lagging ? "does not list" : "lists"} the posted comment yet)`, async () => {
        const { db } = await freshDb();
        const w = new World();
        w.lagging = lagging;
        const eng = new Engine(w.ctx(db));
        const old = await seed(db, w, "ESCALATED");

        const { run: fresh } = await eng.retryRun(old.id, "use the v2 client");

        const comments = (await ticketForAgent(w.ctx(db) as unknown as StepCtx, fresh)).comments as TicketComment[];
        expect(comments.filter((c) => c.body.includes("use the v2 client"))).toEqual([expect.objectContaining({ from_factory: false, body: "use the v2 client" })]);
        // The note stays in the ticket of the next steps too.
        const again = (await ticketForAgent(w.ctx(db) as unknown as StepCtx, (await db.getRun(fresh.id))!)).comments as TicketComment[];
        expect(again.filter((c) => c.body.includes("use the v2 client"))).toHaveLength(1);
      });
    }

    dbTest("the operator's comment on the issue does not resume a run that waits again", async () => {
      const { db } = await freshDb();
      const w = new World();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      w.plan("TRIAGE", { decision: "needs_info", summary: "unclear", questions: ["Which endpoint?"] });
      w.plan("TRIAGE", { decision: "needs_info", summary: "still unclear", questions: ["Which version?"] });
      const first = await runUntil(eng, w, db, t.ref, "NEEDS_INFO");
      await eng.answerRun(first.id, "the /users one");
      await runUntil(eng, w, db, t.ref, "TRIAGE");
      for (let i = 0; i < 4; i++) await cycle(eng, w);

      expect((await db.getRun(first.id))!.state).toBe("NEEDS_INFO"); // only a person on GitHub answers the second question
      expect(await stateNamesOf(db, first.id)).toEqual(["RECEIVED", "TRIAGE", "NEEDS_INFO", "TRIAGE", "NEEDS_INFO"]);
    });
  });

  dbTest("a different answer after a failed answer is posted, not skipped by the first one's key", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const run = await seed(db, w, "NEEDS_INFO");
    const transition = db.transition.bind(db);
    let calls = 0;
    db.transition = async (...args) => {
      if (calls++ === 0) throw new Error("database blip");
      return transition(...args);
    };

    await expect(eng.answerRun(run.id, "first answer")).rejects.toThrow("database blip");
    await eng.answerRun(run.id, "second answer");

    const bodies = [...w.comments.values()].map((c) => c.body);
    expect(bodies.some((b) => b.includes("second answer"))).toBe(true);
    expect(bodies.some((b) => b.includes("first answer"))).toBe(false); // nothing was recorded for an answer that did not apply
    expect((await db.getRun(run.id))!.ticket.comments.map((c: Dict) => c.body)).toContain("second answer");
  });

  describe("retry has the effect of unassigning and assigning again: an issue that no longer matches the trigger is refused", () => {
    dbTest("the label or the assignee was removed", async () => {
      const { db } = await freshDb();
      const w = new World();
      const eng = new Engine(w.ctx(db));
      const old = await seed(db, w, "ESCALATED");
      w.automation.delete(old.issue_ref); // intake's poll no longer lists the issue

      await expect(eng.retryRun(old.id, "a note")).rejects.toMatchObject({ kind: "wrong_state", message: expect.stringContaining("trigger") });

      expect(await db.listRuns()).toHaveLength(1);
      expect(w.comments.size).toBe(0);
    });

    dbTest("a retry starts the run for the automation that matches now", async () => {
      const { db } = await freshDb();
      const w = new World();
      const eng = new Engine(w.ctx(db));
      const old = await seed(db, w, "ESCALATED");
      w.automation.set(old.issue_ref, "other-automation");

      expect((await eng.retryRun(old.id)).run.automation).toBe("other-automation");
    });
  });

  describe("each action is refused when the run is in the wrong state", () => {
    const actions: [string, readonly string[], (eng: Engine, id: string) => Promise<unknown>][] = [
      ["answer", ACTION_STATES.answer, (eng, id) => eng.answerRun(id, "an answer")],
      ["approve", ACTION_STATES.approve, (eng, id) => eng.approveRun(id)],
      ["retry", ACTION_STATES.retry, (eng, id) => eng.retryRun(id, "a note")],
    ];
    const states = [...PIPELINE, ...TERMINAL];
    for (const [action, allowed, call] of actions) {
      for (const state of states.filter((s) => !allowed.includes(s))) {
        dbTest(`${action} in ${state}`, async () => {
          const { db } = await freshDb();
          const w = new World();
          const eng = new Engine(w.ctx(db));
          const run = await seed(db, w, state);
          await expect(call(eng, run.id)).rejects.toMatchObject({
            name: "RunActionError",
            kind: "wrong_state",
            message: `cannot ${action} run ${run.id}: it is in ${state}, not ${allowed.join(" or ")}`,
          });
          expect(await db.getRun(run.id)).toMatchObject({ state, state_seq: run.state_seq });
          expect(await db.listRuns()).toHaveLength(1);
          expect(w.comments.size).toBe(0);
        });
      }
    }

    dbTest("an unknown run", async () => {
      const { db } = await freshDb();
      const eng = new Engine(new World().ctx(db));
      for (const [, , call] of actions) await expect(call(eng, "run-nope")).rejects.toMatchObject({ kind: "not_found", message: "no run run-nope" });
    });

    dbTest("a blank answer", async () => {
      const { db } = await freshDb();
      const w = new World();
      const eng = new Engine(w.ctx(db));
      const run = await seed(db, w, "NEEDS_INFO");
      await expect(eng.answerRun(run.id, "  \n")).rejects.toMatchObject({ kind: "invalid" });
      expect((await db.getRun(run.id))!.state).toBe("NEEDS_INFO");
    });

    dbTest("a retry of a run that a newer run replaced, and of a run whose issue is closed", async () => {
      const { db } = await freshDb();
      const w = new World();
      const eng = new Engine(w.ctx(db));
      const old = await seed(db, w, "ESCALATED");
      await eng.retryRun(old.id);
      await expect(eng.retryRun(old.id)).rejects.toMatchObject({ kind: "wrong_state", message: expect.stringContaining("newer run") });
      const closed = await seed(db, w, "REJECTED", { state: "closed" });
      await expect(eng.retryRun(closed.id)).rejects.toMatchObject({ kind: "wrong_state", message: expect.stringContaining("trigger") });
      expect(await db.listRuns()).toHaveLength(3);
    });
  });
});

async function stateNamesOf(db: PgDb, runId: string): Promise<string[]> {
  return (await db.states(runId)).map((s) => s.state);
}
