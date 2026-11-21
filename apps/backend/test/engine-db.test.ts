/**
 * The store and the engine against a real Postgres. Set FACTORY_TEST_DATABASE_URL to a server
 * where the user may create databases (test/with-postgres.sh starts a throwaway one); each test
 * gets its own fresh database. Without the variable every test here is skipped.
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, describe, expect, test } from "vitest";

import type { Ticket, TicketComment } from "../src/adapters/intake.js";
import { load } from "../src/config.js";
import type { EngineCtx, SandboxInfo, StepExecutor } from "../src/ctx.js";
import { PgDb, SCHEMA, type Run, type Step } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { DEF } from "./helpers.js";

type Dict = Record<string, any>;
/** The factory the test definition (DEF) names. */
const F = "factory-test";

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

/** The outside world: GitHub issues, Slack, OpenSandbox and the step handlers. */
class World {
  tickets = new Map<string, Ticket>();
  automation = new Map<string, string>();
  /** Posted comments by idempotency key, as GitHubIntake finds them by marker. */
  comments = new Map<string, { ref: string; body: string }>();
  commentCalls: string[] = [];
  notices: [string, string, string][] = [];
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
      cfg: load(DEF),
      db,
      execute,
      redactor: { text: (s) => s.replaceAll("tok-secret", "[REDACTED]") },
      intake: {
        poll: async () =>
          [...w.tickets.values()].filter((t) => t.state === "open").map((t): [string, Ticket] => [w.automation.get(t.ref)!, structuredClone(t)]),
        get: async (ref) => structuredClone(w.tickets.get(ref)!),
        comment: async (ref, key, body) => {
          w.commentCalls.push(key);
          if (!w.comments.has(key)) w.comments.set(key, { ref, body });
          return `https://example.test/${ref}#${key}`;
        },
      },
      notifier: { notify: async (event, runId, _ref, _url, message) => void w.notices.push([event, runId, message]) },
      sandboxes: {
        list: async () => w.sandboxes,
        delete: async (id) => void w.deletedSandboxes.push(id),
      },
    };
  }

  /** Wait for the steps the engine started. */
  async deliver(eng: Engine): Promise<void> {
    await Promise.all([...eng.inflight]);
  }
}

/** One scheduler tick with intake due, then the steps it started. */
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

describe("the GRADE step", () => {
  /** A run through IMPLEMENT that took one unaided attachment; GRADE's results are the given ones. */
  async function unaidedRun(db: PgDb, w: World, ...grades: Array<Dict | ((step: Step) => Promise<Dict>)>) {
    const t = w.open(makeTicket());
    w.plan("TRIAGE", { decision: "accept", summary: "ok", deliverable: "D", verification: "V" });
    w.plan("PLAN", { summary: "S", steps: ["a"], files: ["f"], risk: "low" });
    w.plan("IMPLEMENT", async (step) => {
      await db.q("UPDATE runs SET stakes_attached_at = now() WHERE id = $1", step.run_id);
      await db.q("INSERT INTO stake_attachments (run_id, stake, kind, rule, stake_check, attached_at) VALUES ($1, 'no-any', 'unaided', 'R', '\"C\"', now())", step.run_id);
      return { ok: true, head_sha: "1111111111111111" };
    });
    w.plan("VERIFY", { verdict: "pass", commit_sha: "1111", tamper_check: "clean", summary: "ok", checks: [] });
    w.plan("GRADE", ...grades);
    w.plan("OPEN_PR", { ci: "success" });
    return t;
  }

  dbTest("a run with an unaided attachment goes through GRADE to OPEN_PR", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = await unaidedRun(db, w, { commit_sha: "1111", grades: [] });
    const run = await runUntil(eng, w, db, t.ref, "OPEN_PR");
    expect((await stateNames(db, run.id)).slice(-3)).toEqual(["VERIFY", "GRADE", "OPEN_PR"]);
  });

  dbTest("a failed GRADE step retries only GRADE", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const fail = async (): Promise<Dict> => {
      throw new Error("no result file");
    };
    const t = await unaidedRun(db, w, fail, { commit_sha: "1111", grades: [] });
    const run = await runUntil(eng, w, db, t.ref, "OPEN_PR");
    expect(w.executed).toEqual(["TRIAGE#1", "PLAN#1", "IMPLEMENT#1", "VERIFY#1", "GRADE#1", "GRADE#2", "OPEN_PR#1"]);
    expect((await stateNames(db, run.id)).filter((s) => s === "GRADE")).toHaveLength(1);
  });

  dbTest("a GRADE step that keeps failing escalates the run", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const fail = async (): Promise<Dict> => {
      throw new Error("no result file");
    };
    const t = await unaidedRun(db, w, fail, fail);
    const run = await runUntil(eng, w, db, t.ref, "ESCALATED");
    expect(w.executed.filter((e) => e.startsWith("GRADE"))).toEqual(["GRADE#1", "GRADE#2"]);
    expect((await db.attachmentsForRun(run.id)).map((a) => a.grade)).toEqual([null]);
  });
});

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
    expect(Object.keys(byTable).sort()).toEqual(["downtime", "effects", "heartbeat", "run_states", "runs", "stake_attachments", "stake_schedules", "steps"]);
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
    const run = (await db.createRun("run-a", F, t, "v1", "issue-assigned"))!;
    expect(run).toMatchObject({ id: "run-a", issue_ref: t.ref, state: "RECEIVED", state_seq: 1, automation: "issue-assigned", fix_attempts: 0, verdict_history: [], pr: {} });
    expect(run.ticket).toEqual(t);
    expect(run.state_entered_at).toBeInstanceOf(Date);
    expect(run.arrival_at.toISOString()).toBe(t.created_at);
    expect(await db.runForIssue(t.ref)).toMatchObject({ id: "run-a" });
    expect(await db.createRun("run-b", F, t, "v1", "issue-assigned")).toMatchObject({ id: "run-b", issue_ref: t.ref });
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
    for (const [id, t] of [["a", t1], ["b", t2], ["c", t3], ["d", t4]] as const) await db.createRun(id, F, t, "v", "x");
    await db.transition("c", "ESCALATED", "x");
    await db.transition("d", "OPEN_PR", "x", null, { pr: { done: true } });
    expect((await db.openRuns(F)).map((r) => r.id)).toEqual(["b", "a"]);
    await db.updateRun("d", { pr: { done: false } });
    expect((await db.openRuns(F)).map((r) => r.id)).toEqual(["b", "a", "d"]);
  });

  dbTest("steps: one per (seq, try), claimed once, JSONB lists stay lists", async () => {
    const { db } = await freshDb();
    const run = (await db.createRun("r", F, makeTicket(), "v", "x"))!;
    const s = await db.createStep(run, "triage", "m", 1);
    expect(s).toMatchObject({ id: "r-s1-t1", state: "RECEIVED", state_seq: 1, try: 1, status: "pending", models_used: [] });
    expect(await db.createStep(run, "other", null, 1)).toMatchObject({ role: "triage" }); // ON CONFLICT DO NOTHING
    await db.createStep(run, "triage", "m", 2);
    expect((await db.currentStep(run))!.id).toBe("r-s1-t2");
    expect(await db.claimStep("r-s1-t2")).toBe(true);
    expect(await db.claimStep("r-s1-t2")).toBe(false);
    expect((await db.runningSteps(F)).map((x) => x.id)).toEqual(["r-s1-t2"]);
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
    expect(run.factory).toBe(F);
    // A finished run leaves the scheduler.
    expect(await db.openRuns(F)).toEqual([]);
  });

  dbTest("triage rejects: REJECTED, the reason posted, the issue left open", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    w.plan("TRIAGE", { decision: "reject", summary: "s", reason: "out of scope" });
    const run = await runUntil(eng, w, db, t.ref, "REJECTED");
    expect(w.tickets.get(t.ref)!.state).toBe("open");
    expect(w.comments.get(`${run.id}:rejected`)!.body).toContain("out of scope");
    expect(await stateNames(db, run.id)).toEqual(["RECEIVED", "TRIAGE", "REJECTED"]);
  });

  dbTest("an issue closed by a person rejects its run without commenting", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    w.plan("TRIAGE", () => new Promise<Dict>(() => undefined)); // still working when the issue closes
    // Ticks without waiting for steps: the TRIAGE step never finishes.
    const tick = async () => {
      eng.lastIntake = 0;
      await eng.tick();
    };
    await tick(); // RECEIVED -> TRIAGE
    await tick(); // the TRIAGE step starts
    const run = (await db.runForIssue(t.ref))!;
    expect((await db.currentStep(run))!.status).toBe("running");
    w.tickets.get(t.ref)!.state = "closed";
    await tick();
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
    await eng.tick(); // starts the step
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
    expect(await db.openRuns(F)).toEqual([]);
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
    const run = (await db.runForIssue(t.ref))!;
    expect((await db.currentStep(run))!.status).toBe("running");

    // A new process: a new pool and a new engine on the same database.
    const db2 = new PgDb({ connectionString: url });
    opened.push(db2);
    w.sandboxes = [
      { id: "sb-old", metadata: { factory: w.ctx(db2).cfg.name } },
      { id: "sb-sibling", metadata: { factory: "another-factory" } },
      { id: "sb-other", metadata: {} },
      { id: "sb-none" },
    ];
    w.plan("TRIAGE", { decision: "accept", summary: "ok", deliverable: "D", verification: "V" });
    const eng2 = new Engine(w.ctx(db2));
    await eng2.recover();
    expect(await db2.getStep(`${run.id}-s2-t1`)).toMatchObject({ status: "interrupted", error: "orchestrator restarted" });
    expect(w.deletedSandboxes).toEqual(["sb-old"]);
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
    await cycle(eng, w); // the step starts and succeeds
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

  dbTest("each engine sees only its own factory's runs and running steps", async () => {
    const { db } = await freshDb();
    await db.createRun("mine", F, makeTicket(), "v", "x");
    await db.createRun("theirs", "other-factory", makeTicket(), "v", "x");
    expect((await db.openRuns(F)).map((r) => r.id)).toEqual(["mine"]);
    expect((await db.openRuns("other-factory")).map((r) => r.id)).toEqual(["theirs"]);
    const theirs = (await db.getRun("theirs"))!;
    const step = await db.createStep(theirs, "triage", "m", 1);
    await db.claimStep(step.id);
    expect(await db.runningSteps(F)).toEqual([]);
    expect((await db.runningSteps("other-factory")).map((s) => s.id)).toEqual([step.id]);
    expect((await db.listRuns()).map((r) => r.id).sort()).toEqual(["mine", "theirs"]);
  });

  dbTest("a step is claimed once: a second start of the same step does not run it again", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    w.plan("TRIAGE", () => new Promise<Dict>(() => undefined));
    await cycle(eng, w);
    eng.lastIntake = 0;
    await eng.tick();
    const run = (await db.runForIssue(t.ref))!;
    const step = (await db.currentStep(run))!;
    await eng.start(step);
    expect(w.executed).toEqual(["TRIAGE#1"]);
  });

  dbTest("an invalid ticket stops intake before any run is created", async () => {
    const { db } = await freshDb();
    const w = new World();
    const eng = new Engine(w.ctx(db));
    w.open({ ...makeTicket(), number: 0 });
    await expect(eng.intake()).rejects.toThrow(/ticket.schema.json/);
    expect(await db.openRuns(F)).toEqual([]);
  });
});
