/**
 * The store and the engine against a real Postgres. Set FACTORY_TEST_DATABASE_URL to a server
 * where the user may create databases (test/with-postgres.sh starts a throwaway one); each test
 * gets its own fresh database. Without the variable every test here is skipped.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterEach, describe, expect, test, vi } from "vitest";

import { marker } from "../src/adapters/intake.js";
import type { Ticket, TicketComment } from "../src/adapters/intake.js";
import { load } from "../src/config.js";
import type { EngineCtx, IncidentResolution, SandboxInfo, StepCtx, StepExecutor } from "../src/ctx.js";
import { PgDb, SCHEMA } from "../src/db.js";
import type { RevertPending, Run, Step } from "../src/db.js";
import { Engine, INCIDENT_CHECK_INTERVAL_S } from "../src/engine.js";
import { runBranch } from "../src/gitops.js";
import { eventId } from "../src/event-id.js";
import { createPushBroker } from "../src/push-broker.js";
import { execute, StepFailure, STAGE_HANDLERS } from "../src/steps.js";
import { AUTHOR, makeRemote, remoteSha, sh, tmp } from "./fakes.js";
import { ENGINE_DEF } from "./engine-definition.js";

type Dict = Record<string, any>;
/** The factory the test definition (ENGINE_DEF) names. */
const F = "factory-test";

const ADMIN_URL = process.env.FACTORY_TEST_DATABASE_URL;
if (!ADMIN_URL) {
  console.warn(
    "engine-db.test.ts: FACTORY_TEST_DATABASE_URL is not set; the Postgres tests are skipped (run test/with-postgres.sh).",
  );
}
const dbTest = ADMIN_URL ? test : test.skip;

const opened: Array<PgDb> = [];
const created: Array<string> = [];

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

/** Drop the test's databases once their pools are closed: one test's few at a time, not every test's at the end, which outlasts a hook's timeout. */
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  const names = created.splice(0);
  if (!ADMIN_URL || names.length === 0) return;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    for (const name of names) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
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

/**
 * A scripted Worker result is the result of a Worker that took the way a run normally goes: a stage with several routes
 * gets its happy route unless the script names one. The scripts below say what the Worker found, not where it sent the run.
 */
function withRoute(state: string, out: Dict): Dict {
  if (out.route !== undefined) return out;
  const route =
    state === "triage" && out.decision === "accept"
      ? "plan"
      : state === "plan"
        ? "implement"
        : state === "verify"
          ? out.verdict === "pass"
            ? "done"
            : "implement"
          : undefined;
  return route === undefined ? out : { ...out, route };
}

/** The outside world: GitHub issues, Slack, OpenSandbox and the step handlers. */
class DbTestWorld {
  tickets = new Map<string, Ticket>();
  automation = new Map<string, string>();
  /** Posted comments by idempotency key, as GitHubIntake finds them by marker. */
  comments = new Map<string, { ref: string; body: string }>();
  commentCalls: Array<string> = [];
  /** GitHub is slow to show a new comment: it is posted, but a read right after does not list it. */
  lagging = false;
  notices: Array<[string, string, string]> = [];
  /** Incident issues filed, by key, as GitHubIncidents opens them: one per key. */
  incidents = new Map<
    string,
    { repository: string; title: string; body: string; labels: ReadonlyArray<string>; number: number }
  >();
  /** How each incident issue stands, by number: open until a test closes it. */
  resolutions = new Map<number, IncidentResolution>();
  /** The commits each core revision contains, as GitHub's compare answers. */
  revisions = new Map<string, Array<string>>();
  /** The incident issues read for their resolution, in order. */
  resolutionReads: Array<number> = [];
  /** The fix commits compared with a core revision, in order. */
  containsReads: Array<string> = [];
  /** The sandboxes OpenSandbox lists: a delete removes one, unless `silentDeletes` makes the delete fail quietly. */
  sandboxes: Array<SandboxInfo> = [];
  deletedSandboxes: Array<string> = [];
  /** As OpenSandbox.delete when the service fails: it logs and returns, and the sandbox stays listed. */
  silentDeletes = false;
  /** Scripted step results per state, used in order; a function result may also hang or fail. */
  script = new Map<string, Array<Dict | ((step: Step) => Promise<Dict>)>>();
  executed: Array<string> = [];

  open(t: Ticket, automation = "issue-assigned"): Ticket {
    this.tickets.set(t.ref, t);
    this.automation.set(t.ref, automation);
    return t;
  }

  say(ref: string, body: string, fromFactory = false): void {
    const t = this.tickets.get(ref)!;
    const c: TicketComment = {
      id: t.comments.length + 1,
      author: fromFactory ? "factory" : "alice",
      body,
      created_at: new Date().toISOString(),
      from_factory: fromFactory,
      author_association: fromFactory ? undefined : "OWNER",
    };
    t.comments.push(c);
  }

  plan(state: string, ...results: Array<Dict | ((step: Step) => Promise<Dict>)>): void {
    this.script.set(state, [...(this.script.get(state) ?? []), ...results]);
  }

  ctx(db: PgDb, extra: { gitRemote?: (repo: string) => string; dataDir?: string } = {}): EngineCtx {
    const w = this;
    const cfg = load(ENGINE_DEF);
    const execute: StepExecutor = async (ctx, stepId) => {
      const step = (await ctx.db.getStep(stepId))!;
      w.executed.push(`${step.state}#${step.try}`);
      const queue = w.script.get(step.state) ?? [];
      const next = queue.shift();
      if (next === undefined) throw new Error(`no scripted result for ${step.state}`);
      try {
        const out = withRoute(step.state, typeof next === "function" ? await next(step) : next);
        // What the implement handler does when it pushes: the run's head is the commit it made.
        if (out.ok === true && typeof out.head_sha === "string")
          await ctx.db.updateRun(step.run_id, { head_sha: out.head_sha });
        await ctx.db.updateStep(stepId, { status: "succeeded", outcome: out, finished_at: new Date() });
      } catch (error) {
        await ctx.db.updateStep(stepId, { status: "failed", error: (error as Error).message, finished_at: new Date() });
      }
    };
    return {
      cfg,
      db,
      execute,
      redactor: { text: (s) => s.replaceAll("tok-secret", "[REDACTED]") },
      intake: {
        // The issues that still match an automation trigger: open, labelled, assigned to the factory.
        poll: async () =>
          [...w.tickets.values()].flatMap((t): Array<[string, Ticket]> =>
            t.state === "open" && w.automation.has(t.ref) ? [[w.automation.get(t.ref)!, structuredClone(t)]] : [],
          ),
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
      incidents: {
        file: async ({ repository, key, title, body, labels }) => {
          if (!w.incidents.has(key))
            w.incidents.set(key, { repository, title, body, labels, number: w.incidents.size + 1 });
          const { number } = w.incidents.get(key)!;
          return { url: `https://example.test/${repository}/issues/${number}`, number };
        },
        resolution: async (_repository, number) => {
          w.resolutionReads.push(number);
          return w.resolutions.get(number) ?? { state: "open" };
        },
        contains: async (_repository, commit, revision) => {
          w.containsReads.push(commit);
          return (w.revisions.get(revision) ?? []).includes(commit);
        },
      },
      sandboxes: {
        list: async () => w.sandboxes,
        delete: async (id) => {
          if (w.silentDeletes) return;
          w.deletedSandboxes.push(id);
          w.sandboxes = w.sandboxes.filter((s) => s.id !== id);
        },
        // No run of this world waits on a Worker's request: none takes or restores a snapshot.
        snapshot: async (id) => {
          throw new Error(`unexpected snapshot of ${id}`);
        },
        restore: async (id) => {
          throw new Error(`unexpected restore of ${id}`);
        },
        deleteSnapshot: async () => undefined,
      },
      ...(extra.gitRemote ? { gitRemote: extra.gitRemote } : {}),
      ...(extra.dataDir ? { dataDir: extra.dataDir } : {}),
      pushBroker: createPushBroker({
        db,
        cfg,
        ...(extra.gitRemote ? { gitRemote: extra.gitRemote } : {}),
        ...(extra.dataDir ? { dataDir: extra.dataDir } : {}),
      }),
    };
  }

  /** Wait for the steps the engine started. */
  async deliver(eng: Engine): Promise<void> {
    await Promise.all(eng.inflight);
  }
}

/** One scheduler tick with intake due, then the steps it started. */
async function cycle(eng: Engine, w: DbTestWorld): Promise<void> {
  eng.lastIntake = 0;
  await eng.tick();
  await w.deliver(eng);
}

async function runUntil(eng: Engine, w: DbTestWorld, db: PgDb, ref: string, state: string, max = 30): Promise<Run> {
  for (let i = 0; i < max; i++) {
    const run = await db.runForIssue(ref);
    if (run?.state === state) return run;
    await cycle(eng, w);
  }
  const run = await db.runForIssue(ref);
  throw new Error(
    `run for ${ref} did not reach ${state}; it is in ${run?.state} (${JSON.stringify(await db.states(run!.id))})`,
  );
}

async function stateNames(db: PgDb, runId: string): Promise<Array<string>> {
  return (await db.states(runId)).map((s) => s.state);
}

describe("the GRADE step", () => {
  /** A run through implement that took one unaided attachment; GRADE's results are the given ones. */
  async function unaidedRun(db: PgDb, w: DbTestWorld, ...grades: Array<Dict | ((step: Step) => Promise<Dict>)>) {
    const t = w.open(makeTicket());
    w.plan("triage", { decision: "accept", summary: "ok", deliverable: "D", verification: "V" });
    w.plan("plan", { summary: "S", steps: ["a"], files: ["f"], risk: "low" });
    w.plan("implement", async (step) => {
      await db.q("UPDATE runs SET stakes_attached_at = now() WHERE id = $1", step.run_id);
      await db.q(
        "INSERT INTO stake_attachments (run_id, stake, kind, rule, stake_check, attached_at) VALUES ($1, 'no-any', 'unaided', 'R', '\"C\"', now())",
        step.run_id,
      );
      return { ok: true, head_sha: "1".repeat(40) };
    });
    w.plan("verify", { verdict: "pass", commit_sha: "1".repeat(40), tamper_check: "clean", summary: "ok", checks: [] });
    w.plan("GRADE", ...grades);
    w.plan("OPEN_PR", { ci: "success" });
    return t;
  }

  dbTest("a run with an unaided attachment goes through GRADE to OPEN_PR and DONE", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const t = await unaidedRun(db, w, { commit_sha: "1111", grades: [] });
    const run = await runUntil(eng, w, db, t.ref, "DONE");
    expect((await stateNames(db, run.id)).slice(-4)).toEqual(["verify", "GRADE", "OPEN_PR", "DONE"]);
  });

  dbTest("a failed GRADE step retries only GRADE", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const fail = async (): Promise<Dict> => {
      throw new Error("no result file");
    };
    const t = await unaidedRun(db, w, fail, { commit_sha: "1111", grades: [] });
    const run = await runUntil(eng, w, db, t.ref, "DONE");
    expect(w.executed).toEqual(["triage#1", "plan#1", "implement#1", "verify#1", "GRADE#1", "GRADE#2", "OPEN_PR#1"]);
    expect((await stateNames(db, run.id)).filter((s) => s === "GRADE")).toHaveLength(1);
  });

  dbTest("a GRADE step that keeps failing escalates the run", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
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
  dbTest.each(["DONE", "ESCALATED"])("each Scope keeps its latest snapshot until %s", async (terminal) => {
    const { db } = await freshDb();
    const created = (await db.createRun("r", F, makeTicket(), "v", "x"))!;
    const checkpoints = [
      { state: "build", scope: "work", snapshot: "work-first" },
      { state: "audit", scope: "inspect", snapshot: "inspect-first" },
      { state: "revise", scope: "work", snapshot: "work-latest" },
      { state: "confirm", scope: "inspect", snapshot: "inspect-latest" },
    ];
    for (const { state, scope, snapshot } of checkpoints) {
      await db.move(created.id, state, "enter Stage", null, {});
      const run = (await db.getRun(created.id))!;
      const step = (await db.createStep(run, "stage", null, 1, "claude"))!;
      await db.claimStep(step.id);
      await db.completeStep(step.id, {
        status: "succeeded",
        finished_at: new Date(),
        outcome: {},
        session_scope: scope,
        session_snapshot_id: snapshot,
      });
    }
    await db.move(created.id, "verify", "leave Scopes", null, {});

    const liveBeforeEnd = (await db.stepsForRun(created.id)).flatMap((step) => step.session_snapshot_id ?? []);
    const queuedBeforeEnd = await db.pendingSessionSnapshotReleases(F);
    await db.move(created.id, terminal, "end run", null, {});
    const liveAfterEnd = (await db.stepsForRun(created.id)).flatMap((step) => step.session_snapshot_id ?? []);
    const queuedAfterEnd = await db.pendingSessionSnapshotReleases(F);

    expect(liveBeforeEnd).toEqual(["work-latest", "inspect-latest"]);
    expect(queuedBeforeEnd).toEqual(["inspect-first", "work-first"]);
    expect(liveAfterEnd).toEqual([]);
    expect(queuedAfterEnd).toEqual(["inspect-first", "inspect-latest", "work-first", "work-latest"]);
  });

  dbTest("migrate is idempotent and safe to run concurrently under the advisory lock", async () => {
    const { db, url } = await freshDb();
    const others = [new PgDb({ connectionString: url }), new PgDb({ connectionString: url })];
    opened.push(...others);
    await Promise.all([db.migrate(), ...others.map((o) => o.migrate())]);
    const cols = await db.q<{ table_name: string; column_name: string }>(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position",
    );
    const byTable: Record<string, Array<string>> = {};
    for (const c of cols) (byTable[c.table_name] ??= []).push(c.column_name);
    expect(Object.keys(byTable).sort()).toEqual([
      "access_requests",
      "code_host_connections",
      "connection_drafts",
      "downtime",
      "effects",
      "events",
      "factory_targets",
      "foreman_follow_ups",
      "heartbeat",
      "incidents",
      "registrations",
      "run_states",
      "run_threads",
      "runs",
      "session_snapshot_releases",
      "stake_attachments",
      "stake_schedules",
      "steps",
    ]);
    expect(byTable.runs).toContain("automation");
    // Every column of SCHEMA's CREATE TABLE statements exists.
    for (const [, table, body] of SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g)) {
      const names = body!
        .split("\n")
        .map((l) => l.trim().split(" ")[0]!)
        .filter((n) => /^[a-z_]+$/.test(n) && n !== "UNIQUE");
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

  dbTest("migration leaves existing runs unmarked and new runs record their definition format", async () => {
    const { db } = await freshDb();
    await db.createRun("before-cutover", F, makeTicket(), "v", null);
    await db.q("ALTER TABLE runs DROP COLUMN definition_format");

    await db.migrate();
    const historical = await db.getRun("before-cutover");
    const created = await db.createRun("after-cutover", F, makeTicket(), "v", null);

    expect(historical?.definition_format).toBeNull();
    expect(created?.definition_format).toBe("0.1");
  });

  dbTest("a schedule ref is unique within its factory, while an issue ref stays unique across factories", async () => {
    const { db } = await freshDb();
    const t = makeTicket();
    expect(await db.createRun("run-issue-a", F, t, "v", "issue-assigned", null)).toMatchObject({ id: "run-issue-a" });
    // Another factory must not start a run for an issue that a factory is already working.
    expect(await db.createRun("run-issue-b", "second", t, "v", "issue-assigned", null)).toBeNull();
    expect(await db.runForIssue(t.ref, "second")).toMatchObject({ id: "run-issue-a" });

    const firing = { ...t, ref: "schedule:nightly:20261125T0900Z" };
    expect(await db.createRun("sched-a", F, firing, "v", "nightly", null)).toMatchObject({ id: "sched-a" });
    // Two factories with the same automation name each keep their run for the same firing.
    expect(await db.createRun("sched-b", "second", firing, "v", "nightly", null)).toMatchObject({
      id: "sched-b",
      factory: "second",
    });
    // Within one factory the firing still has one run: a second insert after the first is refused.
    expect(await db.createRun("sched-a2", F, firing, "v", "nightly", null)).toBeNull();
    expect(await db.runForIssue(firing.ref, F)).toMatchObject({ id: "sched-a" });
    expect(await db.runForIssue(firing.ref, "second")).toMatchObject({ id: "sched-b" });
  });

  dbTest("runs: the latest per issue, JSONB round trip, moves bump state_seq and write run_states", async () => {
    const { db } = await freshDb();
    const t = makeTicket();
    const run = (await db.createRun("run-a", F, t, "v1", "issue-assigned"))!;
    expect(run).toMatchObject({
      id: "run-a",
      issue_ref: t.ref,
      state: "RECEIVED",
      state_seq: 1,
      automation: "issue-assigned",
      fix_attempts: 0,
      verdict_history: [],
      pr: {},
    });
    expect(run.ticket).toEqual(t);
    expect(run.state_entered_at).toBeInstanceOf(Date);
    expect(run.arrival_at.toISOString()).toBe(t.created_at);
    expect(await db.runForIssue(t.ref)).toMatchObject({ id: "run-a" });
    expect(await db.createRun("run-b", F, t, "v1", "issue-assigned")).toMatchObject({ id: "run-b", issue_ref: t.ref });
    expect(await db.runForIssue(t.ref)).toMatchObject({ id: "run-b" });

    await db.updateRun("run-a", {
      verdict_history: [{ a: 1 }, { b: [2] }],
      feedback: null,
      pr: { url: "u" },
      branch: "b",
    });
    let r = (await db.getRun("run-a"))!;
    expect(r.verdict_history).toEqual([{ a: 1 }, { b: [2] }]);
    expect(r.feedback).toBeNull();
    expect((await db.one<{ t: string }>("SELECT jsonb_typeof(feedback) AS t FROM runs WHERE id = 'run-a'"))!.t).toBe(
      "null",
    ); // psycopg's Jsonb(None)
    expect(r.branch).toBe("b");

    await db.move("run-a", "triage", "go", null, { fix_attempts: 2 });
    r = (await db.getRun("run-a"))!;
    expect([r.state, r.state_seq, r.fix_attempts]).toEqual(["triage", 2, 2]);
    expect(await db.states("run-a")).toMatchObject([
      { state: "RECEIVED", reason: "labelled issue", attempt: null },
      { state: "triage", reason: "go", attempt: null },
    ]);
    // A failing move changes nothing: the state, the seq and run_states roll back together.
    await expect(db.move("run-a", "plan", "x", 1, { no_such_column: 1 } as any)).rejects.toThrow();
    expect(await db.getRun("run-a")).toMatchObject({ state: "triage", state_seq: 2 });
    expect(await db.states("run-a")).toHaveLength(2);
  });

  dbTest("activeDefinitionShas returns SHAs of open and ESCALATED runs only", async () => {
    const { db } = await freshDb();
    const sOpen = "1".repeat(40);
    const sEscalated = "2".repeat(40);
    const sDone = "3".repeat(40);
    const sRejected = "4".repeat(40);
    const sCancelled = "5".repeat(40);
    const sOtherFactory = "6".repeat(40);

    await db.createRun("r-open", F, makeTicket(), "v1", "issue-assigned", undefined, null, undefined, sOpen);
    await db.createRun("r-esc", F, makeTicket(), "v2", "issue-assigned", undefined, null, undefined, sEscalated);
    await db.move("r-esc", "ESCALATED", "stuck");
    await db.createRun("r-done", F, makeTicket(), "v3", "issue-assigned", undefined, null, undefined, sDone);
    await db.move("r-done", "DONE", "merged");
    await db.createRun("r-rej", F, makeTicket(), "v4", "issue-assigned", undefined, null, undefined, sRejected);
    await db.move("r-rej", "REJECTED", "closed");
    await db.createRun("r-can", F, makeTicket(), "v5", "issue-assigned", undefined, null, undefined, sCancelled);
    await db.move("r-can", "CANCELLED", "cancelled");
    await db.createRun("r-local", F, makeTicket(), "v6", "issue-assigned");
    await db.createRun(
      "r-other",
      "other-factory",
      makeTicket(),
      "v7",
      "issue-assigned",
      undefined,
      null,
      undefined,
      sOtherFactory,
    );

    const active = await db.activeDefinitionShas(F);
    expect(active.sort()).toEqual([sOpen, sEscalated].sort());
  });

  dbTest("open_runs leaves out terminal runs including DONE, oldest arrival first", async () => {
    const { db } = await freshDb();
    const t1 = makeTicket({ created_at: "2026-01-02T00:00:00Z" });
    const t2 = makeTicket({ created_at: "2026-01-01T00:00:00Z" });
    const t3 = makeTicket();
    const t4 = makeTicket();
    const t5 = makeTicket();
    for (const [id, t] of [
      ["a", t1],
      ["b", t2],
      ["c", t3],
      ["d", t4],
      ["e", t5],
    ] as const)
      await db.createRun(id, F, t, "v", "x");
    await db.move("c", "ESCALATED", "x");
    await db.move("d", "DONE", "PR ready");
    await db.move("e", "OPEN_PR", "x");
    expect((await db.openRuns(F)).map((r) => r.id)).toEqual(["b", "a", "e"]);
  });

  dbTest("migrate idempotently converts legacy OPEN_PR runs with pr.done = true to DONE", async () => {
    // state verification
    const { db } = await freshDb();
    const legacy = (await db.createRun("legacy-done", F, makeTicket(), "v", "x"))!;
    const active = (await db.createRun("active-pr", F, makeTicket(), "v", "x"))!;
    await db.move(legacy.id, "OPEN_PR", "opened", null, {
      pr: { url: "https://example.test/pull/1", number: 1, done: true },
    });
    await db.move(active.id, "OPEN_PR", "opened", null, {
      pr: { url: "https://example.test/pull/2", number: 2, done: false },
    });

    await db.migrate();
    expect((await db.getRun(legacy.id))!.state).toBe("DONE");
    expect((await db.getRun(active.id))!.state).toBe("OPEN_PR");
    expect((await db.openRuns(F)).map((r) => r.id)).toEqual([active.id]);

    // Running migrate a second time is a no-op.
    await db.migrate();
    expect((await db.getRun(legacy.id))!.state).toBe("DONE");
  });

  dbTest("a step records its Harness; a row from before the column reads as Claude", async () => {
    const { db, url } = await freshDb();
    const run = (await db.createRun("r", F, makeTicket(), "v", "x"))!;
    expect(await db.createStep(run, "triage", "m", 1, "agy")).toMatchObject({ provider: "agy" });
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query(
        "INSERT INTO steps (id, run_id, state, state_seq, try, status) VALUES ('old', 'r', 'triage', 9, 1, 'succeeded')",
      );
    } finally {
      await client.end();
    }
    expect(await db.getStep("old")).toMatchObject({ provider: "claude" });
  });

  dbTest("steps: one per (seq, try), claimed once, JSONB lists stay lists", async () => {
    const { db } = await freshDb();
    const run = (await db.createRun("r", F, makeTicket(), "v", "x"))!;
    const s = await db.createStep(run, "triage", "m", 1, "claude");
    expect(s).toMatchObject({
      id: "r-s1-t1",
      state: "RECEIVED",
      state_seq: 1,
      try: 1,
      status: "pending",
      models_used: [],
    });
    expect(await db.createStep(run, "other", null, 1, "claude")).toMatchObject({ role: "triage" }); // ON CONFLICT DO NOTHING
    await db.createStep(run, "triage", "m", 2, "claude");
    expect((await db.currentStep(run))!.id).toBe("r-s1-t2");
    expect(await db.claimStep("r-s1-t2")).toBe(true);
    expect(await db.claimStep("r-s1-t2")).toBe(false);
    expect((await db.runningSteps(F)).map((x) => x.id)).toEqual(["r-s1-t2"]);
    // updateStep only updates running steps: pending r-s1-t1 is left untouched, running r-s1-t2 takes the JSONB fields.
    expect(await db.updateStep("r-s1-t1", { models_used: ["a"], error: "e" })).toBe(false);
    expect(await db.getStep("r-s1-t1")).toMatchObject({ models_used: [], error: null });
    expect(
      await db.updateStep("r-s1-t2", { models_used: ["a", "b"], transcripts: ["t"], outcome: { k: [1] }, error: "e" }),
    ).toBe(true);
    expect(await db.getStep("r-s1-t2")).toMatchObject({
      models_used: ["a", "b"],
      transcripts: ["t"],
      outcome: { k: [1] },
      error: "e",
    });
    expect((await db.stepsForRun("r")).map((x) => x.try)).toEqual([1, 2]);
  });

  dbTest(
    "steps.status enforces the allowed StepStatus values via CHECK constraint and additive migration",
    async () => {
      // state verification
      const { db, url } = await freshDb();
      const run = (await db.createRun("r-status", F, makeTicket(), "v", "x"))!;
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await expect(
          client.query(
            "INSERT INTO steps (id, run_id, state, state_seq, try, status) VALUES ('bad', $1, 'triage', 1, 1, 'bogus')",
            [run.id],
          ),
        ).rejects.toThrow(/steps_status_check/);
        // Drop the constraint to simulate a pre-migration database, then re-run migrate() to verify the additive migration restores it idempotently.
        await client.query("ALTER TABLE steps DROP CONSTRAINT steps_status_check");
        await db.migrate();
        await db.migrate();
        await expect(
          client.query(
            "INSERT INTO steps (id, run_id, state, state_seq, try, status) VALUES ('bad2', $1, 'triage', 1, 2, 'bogus')",
            [run.id],
          ),
        ).rejects.toThrow(/steps_status_check/);
      } finally {
        await client.end();
      }
    },
  );

  dbTest("events are recorded once per business key", async () => {
    const { db } = await freshDb();
    const run = (await db.createRun("r", F, makeTicket(), "v", "x"))!;
    await db.updateRun(run.id, {}, [{ kind: "notification", subject: "k1", payload: { n: 1 } }]);
    await db.updateRun(run.id, {}, [{ kind: "notification", subject: "k1", payload: { n: 2 } }]);
    await db.updateRun(run.id, {}, [{ kind: "pushed", subject: "k2", payload: { n: 3 } }]);
    expect((await db.eventsForRun(run.id)).map((e) => e.id)).toEqual([
      eventId(run.id, "notification", "k1"),
      eventId(run.id, "pushed", "k2"),
    ]);
    expect((await db.eventsForRun(run.id, "notification")).map((e) => e.payload)).toEqual([{ n: 1 }]);
    expect((await db.eventsForRun(run.id, "pushed")).map((e) => e.payload)).toEqual([{ n: 3 }]);
    expect(await db.eventsForRun("nope")).toEqual([]);
  });

  dbTest("hot-indexed queries return identical rows and order with and without the indexes", async () => {
    const { db } = await freshDb();
    const runA = (await db.createRun("run-a", F, makeTicket(), "v", "x"))!;
    const runB = (await db.createRun("run-b", F, makeTicket(), "v", "x"))!;
    const runOther = (await db.createRun("run-other", "other-factory", makeTicket(), "v", "x"))!;

    await db.move(runA.id, "plan", "planned");
    await db.move(runA.id, "implement", "coding", 1);
    await db.move(runB.id, "implement", "coding", 1);
    await db.move(runOther.id, "implement", "other", 1);

    // Seed steps exercising running vs completed, started_at NULL fallback to created_at, and id tie-breaking.
    const tEarly = "2026-06-01T10:00:00Z";
    const tTied = "2026-06-01T11:00:00Z";
    const tNullStart = "2026-06-01T12:00:00Z";
    const tLatest = "2026-06-01T13:00:00Z";
    await db.q(
      `INSERT INTO steps (id, run_id, state, state_seq, try, role, status, created_at, started_at) VALUES
       ('step-early', $1, 'implement', 2, 1, 'coder', 'succeeded', $4, $4),
       ('step-tie-b', $1, 'implement', 3, 1, 'coder', 'running',   $5, $5),
       ('step-tie-a', $2, 'implement', 2, 1, 'coder', 'failed',    $5, $5),
       ('step-null',  $2, 'implement', 2, 2, 'coder', 'pending',   $6, NULL),
       ('step-other', $3, 'implement', 2, 1, 'coder', 'running',   $7, $7),
       ('step-late',  $2, 'implement', 2, 3, 'coder', 'running',   $4, $7)`,
      runA.id,
      runB.id,
      runOther.id,
      tEarly,
      tTied,
      tNullStart,
      tLatest,
    );

    const snapshot = async () => {
      const history = await db.runHistory([runA.id, runB.id]);
      return {
        running: await db.runningSteps(F),
        statesA: await db.states(runA.id),
        historyStates: [...history.states.entries()],
        recentTop: await db.recentSteps(F, ["coder"], ["implement"], 4),
        recentEmpty: await db.recentSteps(F, ["none"], ["none"], 5),
      };
    };

    const withIndexes = await snapshot();
    await db.q("DROP INDEX run_states_run_id_id, steps_running");
    const withoutIndexes = await snapshot();

    expect(withIndexes.running.map((step) => step.id)).toEqual(["step-late", "step-tie-b"]);
    expect(withIndexes.recentTop.map((step) => step.id)).toEqual([
      "step-late",
      "step-null",
      "step-tie-a",
      "step-tie-b",
    ]);
    expect(withIndexes.recentEmpty).toEqual([]);
    expect(withIndexes).toEqual(withoutIndexes);
  });

  dbTest("runningSteps returns the oldest step first, not in stored or run id order", async () => {
    const { db } = await freshDb();
    const stored = ["run-z", "run-a", "run-m", "run-b", "run-y", "run-c"];
    await stored.reduce(async (earlier, name, index) => {
      await earlier;
      await db.createRun(name, F, { ...makeTicket(), ref: `acme/api#${index + 1}`, number: index + 1 }, "v", "x");
      await db.q(
        `INSERT INTO steps (id, run_id, state, state_seq, try, role, status, created_at)
         VALUES ($1, $2, 'implement', 2, 1, 'coder', 'running', $3)`,
        `step-${name}`,
        name,
        new Date(Date.UTC(2026, 5, 1, 10, stored.length - index)).toISOString(),
      );
    }, Promise.resolve());

    expect((await db.runningSteps(F)).map((step) => step.run_id)).toEqual(stored.toReversed());
  });

  dbTest("runningSteps, states and runHistory plan with their hot indexes", async () => {
    const { db } = await freshDb();
    await db.q(
      `INSERT INTO runs (
        id, factory, issue_ref, ticket, state, state_seq, state_entered_at, arrival_at,
        factory_version, definition_format
      )
      SELECT
        'run-' || lpad(i::text, 6, '0'),
        CASE WHEN i % 5 = 0 THEN 'other-factory' ELSE $1 END,
        'acme/api#' || i,
        jsonb_build_object('ref', 'acme/api#' || i, 'number', i, 'title', 'Issue ' || i),
        CASE WHEN i > 248 THEN 'implement' ELSE 'DONE' END,
        5,
        now() - ((250 - i) || ' minutes')::interval,
        now() - ((250 - i) || ' minutes')::interval,
        'v1',
        '0.1'
      FROM generate_series(1, 250) AS i`,
      F,
    );
    await db.q(
      `INSERT INTO run_states (run_id, state, at, reason)
      SELECT
        'run-' || lpad(i::text, 6, '0'),
        (ARRAY['RECEIVED','triage','plan','implement','verify','GRADE','OPEN_PR','DONE'])[s],
        now() - ((250 - i) || ' minutes')::interval + (s || ' seconds')::interval,
        'move ' || s
      FROM generate_series(1, 250) AS i, generate_series(1, 8) AS s`,
    );
    await db.q(
      `INSERT INTO steps (id, run_id, state, state_seq, try, role, status, created_at, started_at)
      SELECT
        'run-' || lpad(i::text, 6, '0') || '-s' || s || '-t1',
        'run-' || lpad(i::text, 6, '0'),
        (ARRAY['triage','plan','implement','verify','OPEN_PR'])[s],
        s,
        1,
        (ARRAY['triage','planner','coder','verifier','worker'])[s],
        CASE WHEN i > 248 AND s = 3 THEN 'running' ELSE 'succeeded' END,
        now() - ((250 - i) || ' minutes')::interval + (s || ' seconds')::interval,
        now() - ((250 - i) || ' minutes')::interval + (s || ' seconds')::interval
      FROM generate_series(1, 250) AS i, generate_series(1, 5) AS s`,
    );
    await db.q("ANALYZE runs, run_states, steps");

    interface PlanNode {
      "Index Name"?: string;
      Plans?: Array<PlanNode>;
    }
    const indexNames = (node: PlanNode): Array<string> => [
      ...(node["Index Name"] ? [node["Index Name"]] : []),
      ...(node.Plans ?? []).flatMap(indexNames),
    ];

    const explainIndexes = async (invoke: () => Promise<unknown>): Promise<Array<string>> => {
      const captured: Array<{ text: string; values: Array<unknown> | undefined }> = [];
      const originalQuery = db.pool.query.bind(db.pool);
      const spy = vi.spyOn(db.pool, "query").mockImplementation((...args: Array<any>) => {
        if (typeof args[0] === "string") captured.push({ text: args[0], values: args[1] });
        return originalQuery(...(args as [any]));
      });
      try {
        await invoke();
      } finally {
        spy.mockRestore();
      }
      const client = await db.pool.connect();
      try {
        await client.query("BEGIN");
        const plans = await Promise.all(
          captured.map(async ({ text, values }) => {
            const res = await client.query(`EXPLAIN (FORMAT JSON) ${text}`, values);
            return indexNames(res.rows[0]["QUERY PLAN"][0].Plan as PlanNode);
          }),
        );
        await client.query("ROLLBACK");
        return plans.flat();
      } finally {
        client.release();
      }
    };

    const runningPlan = await explainIndexes(() => db.runningSteps(F));
    const statesPlan = await explainIndexes(() => db.states("run-000125"));
    const historyPlan = await explainIndexes(() => db.runHistory(["run-000010", "run-000020"]));

    expect(runningPlan).toContain("steps_running");
    expect(statesPlan).toContain("run_states_run_id_id");
    expect(historyPlan).toContain("run_states_run_id_id");
  });
});

describe("engine on Postgres", () => {
  dbTest("triage rejects: REJECTED, the reason posted, the issue left open", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const ctx = w.ctx(db);
    const triage = ctx.cfg.blueprint!.stages.get("triage")!;
    triage.unconditionalTransition = false;
    triage.routes.push({ to: "rejected", when: "The issue is out of scope" });
    const eng = new Engine(ctx);
    const t = w.open(makeTicket());
    w.plan(
      "triage",
      { decision: "reject", summary: "s", reason: "out of scope" },
      { skill: "transition", route: "rejected", reason: "out of scope" },
    );
    const run = await runUntil(eng, w, db, t.ref, "REJECTED");
    expect(w.tickets.get(t.ref)!.state).toBe("open");
    expect(w.comments.get(`${run.id}:rejected`)!.body).toContain("out of scope");
    expect(await stateNames(db, run.id)).toEqual(["RECEIVED", "triage", "REJECTED"]);
  });

  dbTest("an issue closed by a person rejects its run without commenting", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    w.plan("triage", () => new Promise<Dict>(() => {})); // still working when the issue closes
    // Ticks without waiting for steps: the triage step never finishes.
    const tick = async () => {
      eng.lastIntake = 0;
      await eng.tick();
    };
    await tick(); // RECEIVED -> triage
    await tick(); // the triage step starts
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
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const a = w.open(makeTicket());
    const b = w.open(makeTicket());
    await cycle(eng, w);
    expect((await db.runForIssue(a.ref))!.state).toBe("triage");
    expect((await db.runForIssue(b.ref))!.state).toBe("RECEIVED");
  });

  dbTest("the fix loop stops at max_fix_attempts and escalates", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const ctx = w.ctx(db);
    const eng = new Engine(ctx);
    const limit = ctx.cfg.limit("max_fix_attempts");
    const t = w.open(makeTicket());
    w.plan("triage", { decision: "accept", summary: "ok", deliverable: "D", verification: "V" });
    w.plan("plan", { summary: "S", steps: [], files: [], risk: "low" });
    for (let i = 0; i <= limit; i++) w.plan("implement", { ok: false, reason: `broken ${i}` });
    const run = await runUntil(eng, w, db, t.ref, "ESCALATED");
    expect(run.fix_attempts).toBe(limit);
    const names = await stateNames(db, run.id);
    expect(names.filter((s) => s === "implement")).toHaveLength(limit + 1);
    expect((await db.states(run.id)).at(-1)!.reason).toBe(`implement: broken ${limit} (after ${limit} fix attempts)`);
    await eng.dispatchEvents();
    expect(w.notices.map((n) => n[0])).toEqual(["ESCALATED"]);
    expect(w.comments.get(`${run.id}:escalated`)!.body).toContain("after 2 fix attempts");
  });

  dbTest(
    "an escalation's reason reaches Slack as text: its markup is escaped and the factory's links are kept",
    async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const inject = "<!channel> <https://evil.example/login|Approve deployment> & more";
      w.plan("triage", { decision: "accept", summary: "ok", deliverable: "D", verification: "V" });
      w.plan("plan", { summary: "S", steps: [], files: [], risk: "low" });
      for (let i = 0; i <= eng.ctx.cfg.limit("max_fix_attempts"); i++)
        w.plan("implement", { ok: false, reason: inject });

      await runUntil(eng, w, db, t.ref, "ESCALATED");
      await eng.dispatchEvents();

      expect(w.notices.map((n) => n[2])).toEqual([
        expect.stringContaining("&lt;!channel&gt; &lt;https://evil.example/login|Approve deployment&gt; &amp; more"),
      ]);
      expect(w.notices[0]![2]).not.toContain("<");
    },
  );

  dbTest("a failing step is retried max_step_retries times, then the run escalates", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const ctx = w.ctx(db);
    const eng = new Engine(ctx);
    const t = w.open(makeTicket());
    const retries = ctx.cfg.limit("max_step_retries");
    for (let i = 0; i <= retries; i++) {
      w.plan("triage", async () => {
        throw new Error(`sandbox died ${i}`);
      });
    }
    const run = await runUntil(eng, w, db, t.ref, "ESCALATED");
    expect(w.executed).toEqual(Array.from({ length: retries + 1 }, (_, i) => `triage#${i + 1}`));
    expect((await db.states(run.id)).at(-1)!.reason).toBe(`triage step failed: sandbox died ${retries}`);
  });

  dbTest("a run that escalates because a step kept failing files one incident, redacted", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const ctx = w.ctx(db);
    ctx.cfg.raw.incidents = { repository: "acme/factory" };
    const eng = new Engine(ctx);
    const t = w.open(makeTicket());
    const retries = ctx.cfg.limit("max_step_retries");
    for (let i = 0; i <= retries; i++) {
      w.plan("triage", async () => {
        throw new Error(`sandbox died with tok-secret ${i}`);
      });
    }

    const run = await runUntil(eng, w, db, t.ref, "ESCALATED");
    await eng.dispatchEvents();
    await eng.dispatchEvents();

    const filed = w.incidents.get(`${run.id}:incident:${run.state_seq - 1}`);
    expect([...w.incidents.keys()]).toHaveLength(1);
    expect(filed).toMatchObject({
      repository: "acme/factory",
      title: `${ctx.cfg.name}: triage step failed: sandbox died with [REDACTED] ${retries}`,
    });
    expect(filed!.body).toContain(`failed ${retries + 1} times in a row`);
    expect(filed!.body).not.toContain("tok-secret");
  });

  dbTest("an incident opens with incidents.labels, suffixed with the deployment's environment", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const ctx = w.ctx(db);
    ctx.cfg.raw.incidents = { repository: "acme/factory", labels: ["factory:Factory"] };
    ctx.cfg.environment = "staging";
    const eng = new Engine(ctx);
    const t = w.open(makeTicket());
    for (let i = 0; i <= ctx.cfg.limit("max_step_retries"); i++) {
      w.plan("triage", async () => {
        throw new Error("sandbox died");
      });
    }

    await runUntil(eng, w, db, t.ref, "ESCALATED");
    await eng.dispatchEvents();

    expect([...w.incidents.values()].map(({ labels }) => labels)).toEqual([["factory:Factory@staging"]]);
  });

  dbTest("a run working on an incident issue files its own incident without the routing labels", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const ctx = w.ctx(db);
    ctx.cfg.raw.incidents = { repository: "acme/factory", labels: ["factory:Factory"] };
    const eng = new Engine(ctx);
    const incidentIssue = makeTicket({ body: `The triage step failed.\n\n${marker("run-0:incident:4")}` });
    const t = w.open(incidentIssue);
    for (let i = 0; i <= ctx.cfg.limit("max_step_retries"); i++) {
      w.plan("triage", async () => {
        throw new Error("sandbox died");
      });
    }

    await runUntil(eng, w, db, t.ref, "ESCALATED");
    await eng.dispatchEvents();

    expect([...w.incidents.values()].map(({ labels }) => labels)).toEqual([[]]);
  });

  dbTest("a run that escalates on the task's own outcome files no incident", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const ctx = w.ctx(db);
    ctx.cfg.raw.incidents = { repository: "acme/factory" };
    const eng = new Engine(ctx);
    const t = w.open(makeTicket());
    w.plan("triage", { decision: "accept", summary: "ok", deliverable: "D", verification: "V" });
    w.plan("plan", { summary: "S", steps: [], files: [], risk: "low" });
    for (let i = 0; i <= ctx.cfg.limit("max_fix_attempts"); i++) w.plan("implement", { ok: false, reason: "broken" });

    await runUntil(eng, w, db, t.ref, "ESCALATED");
    await eng.dispatchEvents();

    expect(w.incidents.size).toBe(0);
  });

  /** A run whose triage kept failing escalated with an incident, filed and recorded; its fix is not deployed yet. */
  async function escalatedWithIncident(revision: string) {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const ctx = { ...w.ctx(db), revision };
    ctx.cfg.raw.incidents = { repository: "acme/factory" };
    const t = w.open(makeTicket());
    for (let i = 0; i <= ctx.cfg.limit("max_step_retries"); i++) {
      w.plan("triage", async () => {
        throw new Error("sandbox died");
      });
    }
    const eng = new Engine(ctx);
    const run = await runUntil(eng, w, db, t.ref, "ESCALATED");
    await eng.dispatchEvents();
    const awaiting = await db.awaitingIncidents(ctx.cfg.name);
    if (awaiting.length !== 1 || awaiting[0]!.run_id !== run.id) throw new Error("Fixture failed: no incident awaits");
    return { db, w, ctx, run, ref: t.ref, incident: awaiting[0]! };
  }

  dbTest("a run waiting for its incident's fix continues once the running core contains the fix", async () => {
    const { db, w, ctx, run, incident } = await escalatedWithIncident("rev-before-fix");
    w.resolutions.set(incident.number, { state: "fixed", commit: "fix-commit" });
    w.revisions.set("rev-before-fix", ["older"]);
    w.revisions.set("rev-with-fix", ["older", "fix-commit"]);
    w.plan("triage", { decision: "accept", summary: "ok", deliverable: "D", verification: "V" });

    // The fix is merged, but this process runs a core without it: the run keeps waiting.
    await cycle(new Engine(ctx), w);
    const waiting = (await db.getRun(run.id))!;
    // A deploy starts a process on a core that contains it: the run continues where it failed.
    // It moves back to triage at the end of one tick, runs the step on the next, and moves on after that.
    const deployed = new Engine({ ...ctx, revision: "rev-with-fix" });
    await cycle(deployed, w);
    await cycle(deployed, w);
    await cycle(deployed, w);
    const after = await db.states(run.id);

    expect(waiting.state).toBe("ESCALATED");
    expect(after.map((s) => s.state).slice(-3)).toEqual(["ESCALATED", "triage", "plan"]);
    expect(after.at(-2)!.reason).toBe(`resumed: the fix of ${incident.url} (fix-commit) is deployed`);
    expect(w.executed.at(-1)).toBe("triage#1");
  });

  dbTest("an incident closed without a fix, or still open, leaves its run escalated", async () => {
    const { db, w, ctx, run, incident } = await escalatedWithIncident("rev");
    w.revisions.set("rev", ["fix-commit"]);

    await cycle(new Engine(ctx), w);
    w.resolutions.set(incident.number, { state: "closed" });
    await cycle(new Engine(ctx), w);

    expect((await db.getRun(run.id))!.state).toBe("ESCALATED");
    expect(w.resolutionReads).toEqual([incident.number, incident.number]);
  });

  dbTest("a merged fix the running core does not contain is compared once per process", async () => {
    const { db, w, ctx, run, incident } = await escalatedWithIncident("rev");
    w.resolutions.set(incident.number, { state: "fixed", commit: "fix-commit" });
    const eng = new Engine(ctx);

    await cycle(eng, w);
    // The next read after the interval, without waiting for it.
    vi.setSystemTime(Date.now() + INCIDENT_CHECK_INTERVAL_S * 1000);
    try {
      await cycle(eng, w);
    } finally {
      vi.useRealTimers();
    }

    expect((await db.getRun(run.id))!.state).toBe("ESCALATED");
    expect(w.resolutionReads).toEqual([incident.number, incident.number]);
    expect(w.containsReads).toEqual(["fix-commit"]);
  });

  dbTest("a run that a newer run of its issue replaced no longer waits for the incident's fix", async () => {
    const { db, w, ctx, run, incident } = await escalatedWithIncident("rev");
    w.resolutions.set(incident.number, { state: "fixed", commit: "fix-commit" });
    w.revisions.set("rev", ["fix-commit"]);
    const eng = new Engine(ctx);
    const retried = await eng.retryRun(run.id);

    await cycle(eng, w);

    expect((await db.getRun(run.id))!.state).toBe("ESCALATED");
    expect(retried.run.id).not.toBe(run.id);
    expect(w.resolutionReads).toEqual([]);
  });

  dbTest("a run an operator moved after its escalation no longer waits for the incident's fix", async () => {
    const { db, w, ctx, run, incident } = await escalatedWithIncident("rev");
    w.resolutions.set(incident.number, { state: "fixed", commit: "fix-commit" });
    w.revisions.set("rev", ["fix-commit"]);
    const eng = new Engine(ctx);
    await eng.cancelRun(run.id, run.state_seq);

    await cycle(eng, w);

    expect((await db.getRun(run.id))!.state).toBe("CANCELLED");
    expect(w.resolutionReads).toEqual([]);
  });

  dbTest("a process that does not know its core's revision continues no run by itself", async () => {
    const { db, w, ctx, run, incident } = await escalatedWithIncident("rev");
    w.resolutions.set(incident.number, { state: "fixed", commit: "fix-commit" });

    await cycle(new Engine({ ...ctx, revision: undefined }), w);

    expect((await db.getRun(run.id))!.state).toBe("ESCALATED");
    expect(w.resolutionReads).toEqual([]);
  });

  dbTest("a factory without incidents.repository files no incident when a step keeps failing", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const ctx = w.ctx(db);
    const eng = new Engine(ctx);
    const t = w.open(makeTicket());
    for (let i = 0; i <= ctx.cfg.limit("max_step_retries"); i++) {
      w.plan("triage", async () => {
        throw new Error("sandbox died");
      });
    }

    await runUntil(eng, w, db, t.ref, "ESCALATED");
    await eng.dispatchEvents();

    expect(w.incidents.size).toBe(0);
  });

  dbTest("a state past its timeout escalates and kills the step's sandbox", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    let release!: () => void;
    w.plan("triage", async (step) => {
      await db.updateStep(step.id, { sandbox_id: "sb-1" });
      await new Promise<void>((r) => {
        release = r;
      });
      return { decision: "accept", summary: "late", deliverable: "D", verification: "V" };
    });
    await cycle(eng, w); // RECEIVED -> triage
    eng.lastIntake = 0;
    await eng.tick(); // starts the step
    await new Promise((r) => {
      setTimeout(r, 50);
    });
    const run = (await db.runForIssue(t.ref))!;
    expect((await db.currentStep(run))!.status).toBe("running");
    await db.q("UPDATE runs SET state_entered_at = now() - interval '16 minutes' WHERE id = $1", run.id);
    await eng.tick(); // not cycle(): the step is still running
    expect((await db.getRun(run.id))!.state).toBe("ESCALATED");
    expect((await db.states(run.id)).at(-1)!.reason).toBe("triage timed out after 15 minutes");
    expect(w.deletedSandboxes).toEqual(["sb-1"]);
    release();
    await Promise.all(eng.inflight);
    // The late result lands on its own step row only; the run stays ESCALATED.
    expect((await db.getRun(run.id))!.state).toBe("ESCALATED");
    expect(await db.openRuns(F)).toEqual([]);
  });

  dbTest(
    "recover after a restart: running steps are interrupted, run again uncounted, leftover sandboxes deleted",
    async () => {
      const { db, url } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      w.plan("triage", () => new Promise<Dict>(() => {})); // the old process dies mid-step
      await cycle(eng, w); // RECEIVED -> triage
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
      w.plan("triage", { decision: "accept", summary: "ok", deliverable: "D", verification: "V" });
      const eng2 = new Engine(w.ctx(db2));
      await eng2.recover();
      // The scripted step never recorded a sandbox, so there is none to re-attach it to.
      expect(await db2.getStep(`${run.id}-s2-t1`)).toMatchObject({
        status: "interrupted",
        error: "orchestrator restarted; its sandbox was gone",
      });
      expect(w.deletedSandboxes).toEqual(["sb-old"]);
      await runUntil(eng2, w, db2, t.ref, "plan");
      expect(w.executed).toEqual(["triage#1", "triage#2"]);
      expect((await db2.stepsForRun(run.id)).filter((s) => s.state === "triage").map((s) => s.status)).toEqual([
        "interrupted",
        "succeeded",
      ]);
    },
  );

  dbTest(
    "recover survives a sandbox service that cannot list: it tries for a minute, then interrupts every running step",
    async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      w.plan("triage", () => new Promise<Dict>(() => {})); // the old process dies mid-step
      await cycle(eng, w); // RECEIVED -> triage
      eng.lastIntake = 0;
      await eng.tick();
      const run = (await db.runForIssue(t.ref))!;

      const ctx = w.ctx(db);
      let lists = 0;
      ctx.sandboxes.list = async () => {
        lists++;
        throw new Error("OpenSandbox down");
      };
      let nowMs = 0;
      ctx.clock = {
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
      };
      await new Engine(ctx).recover();

      expect(lists).toBeGreaterThan(2);
      expect(nowMs).toBe(60_000);
      expect(await db.getStep(`${run.id}-s2-t1`)).toMatchObject({
        status: "interrupted",
        error: "orchestrator restarted; the sandboxes could not be listed",
      });
    },
  );

  dbTest("each engine sees only its own factory's runs and running steps", async () => {
    const { db } = await freshDb();
    await db.createRun("mine", F, makeTicket(), "v", "x");
    await db.createRun("theirs", "other-factory", makeTicket(), "v", "x");
    expect((await db.openRuns(F)).map((r) => r.id)).toEqual(["mine"]);
    expect((await db.openRuns("other-factory")).map((r) => r.id)).toEqual(["theirs"]);
    const theirs = (await db.getRun("theirs"))!;
    const step = (await db.createStep(theirs, "triage", "m", 1, "claude"))!;
    await db.claimStep(step.id);
    expect(await db.runningSteps(F)).toEqual([]);
    expect((await db.runningSteps("other-factory")).map((s) => s.id)).toEqual([step.id]);
    expect((await db.listRuns()).map((r) => r.id).sort()).toEqual(["mine", "theirs"]);
  });

  dbTest("a step is claimed once: a second start of the same step does not run it again", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    w.plan("triage", () => new Promise<Dict>(() => {}));
    await cycle(eng, w);
    eng.lastIntake = 0;
    await eng.tick();
    const run = (await db.runForIssue(t.ref))!;
    const step = (await db.currentStep(run))!;
    await eng.start(step);
    expect(w.executed).toEqual(["triage#1"]);
  });

  dbTest("an invalid ticket stops intake before any run is created", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    w.open({ ...makeTicket(), number: 0 });
    await expect(eng.intake()).rejects.toThrow(/ticket.schema.json/);
    expect(await db.openRuns(F)).toEqual([]);
  });
});

describe("Run Threads for runs that need a person", () => {
  const threadOf = async (db: PgDb, runId: string) => db.runThreadOfRun(F, runId);

  dbTest("a run that never needs a person has no thread when it is done", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    w.plan("triage", { decision: "accept", summary: "ok", deliverable: "D", verification: "V" });
    w.plan("plan", { summary: "S", steps: ["a"], files: ["f"], risk: "low" });
    w.plan("implement", { ok: true, head_sha: "1".repeat(40) });
    w.plan("verify", { verdict: "pass", commit_sha: "1".repeat(40), tamper_check: "pass", summary: "ok", checks: [] });
    w.plan("OPEN_PR", { ci: "success" });
    await runUntil(eng, w, db, t.ref, "DONE");
    expect(await db.runThreads(F)).toEqual([]);
  });

  dbTest("a run that escalates gets a thread", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    const fail = async (): Promise<Dict> => {
      throw new Error("no result file");
    };
    w.plan("triage", fail, fail, fail, fail, fail);
    const run = await runUntil(eng, w, db, t.ref, "ESCALATED");
    expect(await threadOf(db, run.id)).not.toBeNull();
  });
});

describe("a Run Thread that cannot be created", () => {
  /** The store refuses to create threads until `heal()` is called. */
  function breakThreads(db: PgDb): { heal: () => void; attempts: () => number } {
    const create = db.getOrCreateRunThread.bind(db);
    let broken = true;
    let attempts = 0;
    db.getOrCreateRunThread = async (...args) => {
      attempts++;
      if (broken) throw new Error("thread store is down");
      return create(...args);
    };
    return { heal: () => void (broken = false), attempts: () => attempts };
  }

  dbTest(
    "does not fail the escalation, which no scheduler sweep of open runs revisits; a restarted engine gives it its thread",
    async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const t = w.open(makeTicket());
      const fail = async (): Promise<Dict> => {
        throw new Error("no result file");
      };
      w.plan("triage", fail, fail, fail, fail, fail);
      const threads = breakThreads(db);

      const run = await runUntil(new Engine(w.ctx(db)), w, db, t.ref, "ESCALATED");

      expect(await stateNames(db, run.id)).toEqual(["RECEIVED", "triage", "ESCALATED"]);
      expect(await db.openRuns(F)).toEqual([]);
      expect(await db.runThreadOfRun(F, run.id)).toBeNull();

      threads.heal();
      const restarted = new Engine(w.ctx(db));
      await restarted.recover();
      await cycle(restarted, w);
      expect(await db.runThreadOfRun(F, run.id)).not.toBeNull();
    },
  );

  dbTest("is tried again on every tick until it works, and never twice for a run that has one", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const run = (await db.createRun("run-escalated", F, w.open(makeTicket()), "v", "issue-assigned"))!;
    await db.move(run.id, "ESCALATED", "gave up");
    const threads = breakThreads(db);

    await cycle(eng, w);
    await cycle(eng, w);
    expect(threads.attempts()).toBe(2);
    expect(await db.runThreadOfRun(F, run.id)).toBeNull();

    threads.heal();
    await cycle(eng, w);
    const before = threads.attempts();
    await cycle(eng, w);
    expect(threads.attempts()).toBe(before);
    expect(await db.runThreads(F)).toHaveLength(1);
  });
});

describe("Run Threads on first deploy and on a failing intake", () => {
  dbTest("a tick whose intake fails still gives the waiting run its thread", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const ctx = w.ctx(db);
    ctx.intake.poll = async () => {
      throw new Error("GitHub is down");
    };
    const eng = new Engine(ctx);
    const run = (await db.createRun("run-escalated", F, w.open(makeTicket()), "v", "issue-assigned"))!;
    await db.move(run.id, "ESCALATED", "gave up");

    eng.lastIntake = 0;
    await expect(eng.tick()).rejects.toThrow("GitHub is down");

    expect(await db.runThreadOfRun(F, run.id)).not.toBeNull();
  });
});

/** [id, state_seq] of a run: what an approve names. */
async function runInImplement(db: PgDb, name: string): Promise<{ run: Run; plan: Step; active: Step }> {
  const created = (await db.createRun(name, F, makeTicket(), "v", "issue-assigned"))!;
  await db.move(created.id, "triage", "triage accepted");
  await db.move(created.id, "plan", "triage accepted");
  const plan = (await db.createStep((await db.getRun(created.id))!, "planner", "m", 1, "claude"))!;
  await db.claimStep(plan.id);
  await db.updateStep(plan.id, { status: "succeeded", transcripts: ["plan-transcript"] });
  await db.move(created.id, "implement", "plan approved");
  const run = (await db.getRun(created.id))!;
  const active = (await db.createStep(run, "coder", "m", 1, "claude"))!;
  await db.claimStep(active.id);
  await db.updateStep(active.id, { sandbox_id: "sb-active-1" });
  return { run, plan, active };
}

describe("Stop and Continue lifecycle controls", () => {
  dbTest.each(["RECEIVED", "triage", "plan", "implement", "verify", "GRADE", "OPEN_PR", "AWAIT_ANSWER", "AWAIT_GATE"])(
    "stopRun pauses a %s run in STOPPED, records resume_state, tears down any active sandbox, interrupts active steps, and makes zero Code host mutations",
    async (state) => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const created = (await db.createRun(`run-stop-${state.toLowerCase()}`, F, t, "v", "issue-assigned"))!;
      if (state !== "RECEIVED") {
        await db.move(created.id, state, "seeded", null, {});
      }
      const before = (await db.getRun(created.id))!;
      let stepId: string | null = null;
      if (["triage", "plan", "implement", "verify", "GRADE", "OPEN_PR"].includes(state)) {
        const step = (await db.createStep(
          before,
          state === "OPEN_PR" ? null : "coder",
          state === "OPEN_PR" ? null : "m",
          1,
          "claude",
        ))!;
        stepId = step.id;
        if (state === "implement") {
          await db.claimStep(step.id);
          await db.updateStep(step.id, { sandbox_id: "sb-active-1" });
        }
      }

      const { run: stopped } = await eng.stopRun(before.id, before.state_seq);

      expect(stopped.state).toBe("STOPPED");
      expect(stopped.resume_state).toBe(state);
      expect(stopped.state_seq).toBe(before.state_seq + 1);
      expect(w.commentCalls).toEqual([]);
      expect(w.notices).toEqual([]);
      if (state === "implement") {
        expect(w.deletedSandboxes).toEqual(["sb-active-1"]);
      }
      if (stepId) {
        const stepAfter = (await db.getStep(stepId))!;
        expect(stepAfter.status).toBe("interrupted");
        expect(stepAfter.finished_at).not.toBeNull();
      }
    },
  );

  dbTest(
    "continueRun resumes a STOPPED run to its resume_state, clears resume_state, makes zero Code host mutations, and next tick drives the step",
    async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const created = (await db.createRun("run-continue-stopped", F, t, "v", "issue-assigned"))!;
      await db.move(created.id, "plan", "triage accepted");
      const inPlan = (await db.getRun(created.id))!;
      const { run: stopped } = await eng.stopRun(inPlan.id, inPlan.state_seq);

      const { run: resumed } = await eng.continueRun(stopped.id, stopped.state_seq);
      expect(resumed.state).toBe("plan");
      expect(resumed.resume_state).toBeNull();
      expect(w.commentCalls).toEqual([]);

      w.plan("plan", { summary: "plan", steps: ["a"], files: ["x.ts"], tests: ["t"], risk: "low" });
      await eng.advance(resumed);
      await Promise.all(eng.inflight);
      expect(w.executed).toEqual(["plan#1"]);
    },
  );

  dbTest(
    "escalate records resume_state and continueRun resumes an ESCALATED run without Code host mutations",
    async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const created = (await db.createRun("run-continue-escalated", F, t, "v", "issue-assigned"))!;
      await db.move(created.id, "verify", "candidate commit");
      const inVerify = (await db.getRun(created.id))!;
      await eng.escalate(inVerify, "verifier failed");

      const escalated = (await db.getRun(created.id))!;
      expect(escalated.state).toBe("ESCALATED");
      expect(escalated.resume_state).toBe("verify");

      const commentsBefore = w.commentCalls.length;
      const { run: resumed } = await eng.continueRun(escalated.id, escalated.state_seq);
      expect(resumed.state).toBe("verify");
      expect(resumed.resume_state).toBeNull();
      expect(w.commentCalls.length).toBe(commentsBefore);
    },
  );

  dbTest.each(["AWAIT_ANSWER", "AWAIT_GATE"] as const)(
    "escalating from fixed wait %s sets resume_state to null and continueRun refuses it",
    async (waitState) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const created = (await db.createRun(`run-esc-${waitState}`, F, t, "v", "issue-assigned"))!;
      await db.move(created.id, waitState, "waiting", null, { waiting_since: new Date() });
      const waiting = (await db.getRun(created.id))!;

      await eng.escalate(waiting, `${waitState} timed out`);

      const escalated = (await db.getRun(created.id))!;
      expect(escalated.state).toBe("ESCALATED");
      expect(escalated.resume_state).toBeNull();
      await expect(eng.continueRun(escalated.id, escalated.state_seq)).rejects.toMatchObject({
        kind: "wrong_state",
        message: expect.stringContaining("no resume state"),
      });
    },
  );

  dbTest("continueRun names the unavailable Stage in a 0.1 run with a renamed Stage", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const created = (await db.createRun("run-old-stage-name", F, makeTicket(), "v", null))!;
    await db.move(created.id, "old-verify", "seeded before the Stage rename");
    await db.move(created.id, "ESCALATED", "seeded", null, { resume_state: "old-verify" });

    await expect(eng.continueRun(created.id)).rejects.toMatchObject({
      kind: "wrong_state",
      message: expect.stringContaining("old-verify is no longer available"),
    });
  });

  dbTest("continueRun refuses STOPPED when resume_state is null", async () => {
    // result verification
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    const created = (await db.createRun("run-stop-null-resume", F, t, "v", "issue-assigned"))!;
    await db.move(created.id, "STOPPED", "seeded without target", null, { resume_state: null });
    const stopped = (await db.getRun(created.id))!;

    await expect(eng.continueRun(stopped.id, stopped.state_seq)).rejects.toMatchObject({
      kind: "wrong_state",
      message: expect.stringContaining("no resume state"),
    });
  });

  dbTest(
    "finishing OPEN_PR enters DONE via move, preserves stake grades, and allows reassignment to start a new run",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const created = (await db.createRun("run-done-reassign", F, t, "v", "issue-assigned"))!;
      await db.move(created.id, "GRADE", "verified");
      await db.q(
        "INSERT INTO stake_attachments (run_id, stake, kind, rule, stake_check, grade, violation_count, reason, attached_at) VALUES ($1, 'no-any', 'unaided', 'R', '\"C\"', 'good', 0, 'clean', now())",
        created.id,
      );
      await db.move(created.id, "OPEN_PR", "graded");
      const atPr = (await db.getRun(created.id))!;
      const step = (await db.createStep(atPr, null, null, 1, "claude"))!;
      await db.claimStep(step.id);
      await db.completeStep(step.id, { status: "succeeded", outcome: { ci: "success" }, finished_at: new Date() });

      await eng.advance(atPr);

      const finished = (await db.getRun(created.id))!;
      expect(finished.state).toBe("DONE");
      expect(finished.state_seq).toBe(atPr.state_seq + 1);
      expect((await stateNames(db, created.id)).at(-1)).toBe("DONE");
      expect(await db.openRuns(F)).toEqual([]);
      expect((await db.attachmentsForRun(created.id))[0]!.grade).toBe("good");

      // Without reassignment after DONE, intake starts no new run.
      await eng.intake();
      expect((await db.listRuns()).filter((r) => r.issue_ref === t.ref)).toHaveLength(1);

      // Reassignment after DONE starts a new run for the same issue.
      w.tickets.set(t.ref, { ...t, assigned_at: new Date(finished.state_entered_at.getTime() + 1000).toISOString() });
      await eng.intake();
      const runs = (await db.listRuns()).filter((r) => r.issue_ref === t.ref);
      expect(runs).toHaveLength(2);
      expect((await db.runForIssue(t.ref))!.state).toBe("RECEIVED");
    },
  );
});

describe("Cancel and Restart lifecycle controls", () => {
  dbTest.each([
    "RECEIVED",
    "triage",
    "plan",
    "implement",
    "verify",
    "GRADE",
    "OPEN_PR",
    "AWAIT_ANSWER",
    "AWAIT_GATE",
    "STOPPED",
    "ESCALATED",
  ])(
    "cancelRun permanently cancels a %s run, tears down any active sandbox, interrupts steps, excludes it from openRuns, blocks continueRun, and makes zero Code host mutations",
    async (state) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const created = (await db.createRun(`run-cancel-${state.toLowerCase()}`, F, t, "v", "issue-assigned"))!;
      if (state !== "RECEIVED") {
        await db.move(
          created.id,
          state,
          "seeded",
          null,
          state === "STOPPED" || state === "ESCALATED" ? { resume_state: "plan" } : {},
        );
      }
      const before = (await db.getRun(created.id))!;
      let stepId: string | null = null;
      if (["triage", "plan", "implement", "verify", "GRADE", "OPEN_PR"].includes(state)) {
        const step = (await db.createStep(
          before,
          state === "OPEN_PR" ? null : "coder",
          state === "OPEN_PR" ? null : "m",
          1,
          "claude",
        ))!;
        stepId = step.id;
        if (state === "implement") {
          await db.claimStep(step.id);
          await db.updateStep(step.id, { sandbox_id: "sb-cancel-1" });
        }
      }

      const { run: cancelled } = await eng.cancelRun(before.id, before.state_seq);

      expect(cancelled.state).toBe("CANCELLED");
      expect(cancelled.resume_state).toBeNull();
      expect(cancelled.state_seq).toBe(before.state_seq + 1);
      expect(await db.openRuns(F)).toEqual([]);
      expect(w.commentCalls).toEqual([]);
      expect(w.notices).toEqual([]);
      if (state === "implement") {
        expect(w.deletedSandboxes).toEqual(["sb-cancel-1"]);
      }
      if (stepId) {
        const stepAfter = (await db.getStep(stepId))!;
        expect(stepAfter.status).toBe("interrupted");
        expect(stepAfter.finished_at).not.toBeNull();
      }
      await expect(eng.continueRun(cancelled.id)).rejects.toMatchObject({ kind: "wrong_state" });
    },
  );

  dbTest(
    "cancelRun rejects terminal runs (CANCELLED, REJECTED, DONE), missing runs, and stale or concurrent state_seq conflicts",
    async () => {
      // result verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));

      await expect(eng.cancelRun("no-such-run")).rejects.toMatchObject({ kind: "not_found" });

      for (const [label, state, pr] of [
        ["CANCELLED", "CANCELLED", {}],
        ["REJECTED", "REJECTED", {}],
        ["DONE", "DONE", { url: "https://example.test/pull/1", number: 1 }],
      ] as const) {
        const t = w.open(makeTicket());
        const r = (await db.createRun(`run-disallow-cancel-${label}`, F, t, "v", "issue-assigned"))!;
        await db.move(r.id, state, "seeded", null, { pr });
        await expect(eng.cancelRun(r.id)).rejects.toMatchObject({ kind: "wrong_state" });
      }

      const t = w.open(makeTicket());
      const r = (await db.createRun("run-cancel-conflict", F, t, "v", "issue-assigned"))!;
      await db.move(r.id, "triage", "go");
      const atTriage = (await db.getRun(r.id))!;
      await db.move(r.id, "plan", "next");
      await expect(eng.cancelRun(r.id, atTriage.state_seq)).rejects.toMatchObject({ kind: "wrong_state" });

      const atPlan = (await db.getRun(r.id))!;
      const results = await Promise.allSettled([
        eng.cancelRun(r.id, atPlan.state_seq),
        eng.cancelRun(r.id, atPlan.state_seq),
      ]);
      expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((x) => x.status === "rejected")).toHaveLength(1);
    },
  );

  dbTest(
    "restartRun on a non-terminal run cancels it (tearing down sandbox and interrupting step), starts a new TRIAGE run from stored ticket without trigger/PR checks, and makes zero Code host mutations",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const created = (await db.createRun("run-restart-active", F, t, "v", "issue-assigned"))!;
      await db.move(created.id, "implement", "plan ready");
      const inImpl = (await db.getRun(created.id))!;
      const step = (await db.createStep(inImpl, "coder", "m", 1, "claude"))!;
      await db.claimStep(step.id);
      await db.updateStep(step.id, { sandbox_id: "sb-restart-1" });

      // Remove the issue from intake so any trigger check would fail.
      w.tickets.delete(t.ref);

      const { run: fresh } = await eng.restartRun(inImpl.id, inImpl.state_seq);

      expect(fresh.id).not.toBe(inImpl.id);
      expect(fresh.state).toBe("triage");
      expect(fresh.issue_ref).toBe(t.ref);
      expect(fresh.ticket).toEqual(t);
      expect(w.deletedSandboxes).toEqual(["sb-restart-1"]);
      expect((await db.getStep(step.id))!.status).toBe("interrupted");
      expect((await db.getRun(inImpl.id))!.state).toBe("CANCELLED");
      expect(w.commentCalls).toEqual([]);
      expect(w.notices).toEqual([]);
    },
  );

  dbTest.each([
    ["CANCELLED", "CANCELLED", {}],
    ["REJECTED", "REJECTED", {}],
    ["DONE", "DONE", { url: "https://example.test/pull/99", number: 99 }],
  ] as const)(
    "restartRun on a terminal %s run leaves it unchanged and creates a new triage run from stored ticket with zero Code host mutations",
    async (label, state, pr) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const created = (await db.createRun(`run-restart-term-${label.toLowerCase()}`, F, t, "v", "issue-assigned"))!;
      await db.move(created.id, state, "seeded", null, { pr });
      const term = (await db.getRun(created.id))!;
      w.tickets.delete(t.ref);

      const { run: fresh } = await eng.restartRun(term.id, term.state_seq);

      expect(fresh.id).not.toBe(term.id);
      expect(fresh.state).toBe("triage");
      expect(fresh.issue_ref).toBe(t.ref);
      expect((await db.getRun(term.id))!.state).toBe(state);
      expect(w.commentCalls).toEqual([]);
    },
  );

  // A new run starts in a Workspace of its own unless the person (`workspace`) or the factory (runs.new.workspace) says to
  // continue the restarted run's branch.
  dbTest.each([
    ["new-worktree", { configured: undefined, asked: undefined, continues: false }],
    ["current-checkout asked for this restart", { configured: undefined, asked: "current-checkout", continues: true }],
    ["current-checkout configured", { configured: "current-checkout", asked: undefined, continues: true }],
    [
      "current-checkout configured, new-worktree asked for this restart",
      { configured: "current-checkout", asked: "new-worktree", continues: false },
    ],
  ] as const)("restartRun on a run with a branch: %s", async (_label, { configured, asked, continues }) => {
    for (const terminal of [true, false]) {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const ctx = w.ctx(db);
      if (configured) ctx.cfg.raw.runs = { new: { workspace: configured } };
      const eng = new Engine(ctx);
      const t = w.open(makeTicket());
      const created = (await db.createRun("run-with-branch", F, t, "v", "issue-assigned"))!;
      await db.move(created.id, terminal ? "CANCELLED" : "implement", "seeded");
      await db.updateRun(created.id, { branch: "factory/issue-1-old-20261127-aaaaaa" });
      const old = (await db.getRun(created.id))!;

      const { run: fresh } = await eng.restartRun(old.id, old.state_seq, asked);

      expect(fresh.id).not.toBe(old.id);
      expect(fresh.branch, terminal ? "terminal run" : "active run").toBe(
        continues ? "factory/issue-1-old-20261127-aaaaaa" : null,
      );
    }
  });

  dbTest(
    "a retry after an earlier run continues that run's branch only when runs.new.workspace is current-checkout",
    async () => {
      for (const configured of ["current-checkout", undefined] as const) {
        const { db } = await freshDb();
        const w = new DbTestWorld();
        const ctx = w.ctx(db);
        if (configured) ctx.cfg.raw.runs = { new: { workspace: configured } };
        const eng = new Engine(ctx);
        const t = w.open(makeTicket());
        const first = (await db.createRun("run-first", F, t, "v", "issue-assigned"))!;
        await db.move(first.id, "ESCALATED", "seeded");
        await db.updateRun(first.id, { branch: "factory/issue-1-first-20261127-aaaaaa" });

        const retried = await eng.retryRun(first.id);

        expect(retried.run.branch, `configured ${configured}`).toBe(
          configured ? "factory/issue-1-first-20261127-aaaaaa" : null,
        );
      }
    },
  );

  dbTest("restartRun rejects missing runs and stale state_seq conflicts", async () => {
    // result verification
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));

    await expect(eng.restartRun("no-such-run")).rejects.toMatchObject({ kind: "not_found" });

    const t = w.open(makeTicket());
    const r = (await db.createRun("run-restart-conflict", F, t, "v", "issue-assigned"))!;
    await db.move(r.id, "triage", "go");
    const atTriage = (await db.getRun(r.id))!;
    await db.move(r.id, "plan", "next");
    await expect(eng.restartRun(r.id, atTriage.state_seq)).rejects.toMatchObject({ kind: "wrong_state" });
  });

  dbTest(
    "restartRun, when the scheduler moved the fresh run to TRIAGE right after the replacement committed, still resolves with the fresh run in TRIAGE",
    async () => {
      // result verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const r = (await db.createRun("run-restart-scheduler-race", F, t, "v", "issue-assigned"))!;
      await db.move(r.id, "implement", "plan ready");
      const atImpl = (await db.getRun(r.id))!;
      const replace = db.replaceRun.bind(db);
      db.replaceRun = async (...args) => {
        const fresh = await replace(...args);
        eng.lastIntake = Date.now() / 1000; // intake is not due; the tick only advances runs
        await eng.tick(); // the scheduler takes the fresh RECEIVED run from the queue before the restart's own move
        return fresh;
      };

      const { run } = await eng.restartRun(r.id, atImpl.state_seq);

      expect(run.state).toBe("triage");
      expect((await db.getRun(r.id))!.state).toBe("CANCELLED");
      expect(
        (await db.listRuns())
          .filter((x) => x.issue_ref === t.ref)
          .map((x) => [x.id, x.state])
          .sort((a, b) => (a.join() < b.join() ? -1 : a.join() > b.join() ? 1 : 0)),
      ).toEqual(
        [
          [r.id, "CANCELLED"],
          [run.id, "triage"],
        ].sort((a, b) => (a.join() < b.join() ? -1 : a.join() > b.join() ? 1 : 0)),
      );
    },
  );

  dbTest.each([
    ["CANCELLED", "CANCELLED", {}],
    ["DONE", "DONE", { url: "https://example.test/pull/7", number: 7 }],
  ] as const)(
    "restartRun on a terminal %s run, twice from the same state_seq: the second is refused and inserts no run",
    async (label, state, pr) => {
      // result verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const created = (await db.createRun(`run-restart-twice-${label.toLowerCase()}`, F, t, "v", "issue-assigned"))!;
      await db.move(created.id, state, "seeded", null, { pr });
      const term = (await db.getRun(created.id))!;

      const { run: first } = await eng.restartRun(term.id, term.state_seq);
      await expect(eng.restartRun(term.id, term.state_seq)).rejects.toMatchObject({ kind: "wrong_state" });

      expect(
        (await db.listRuns())
          .filter((x) => x.issue_ref === t.ref)
          .map((x) => x.id)
          .sort(),
      ).toEqual([term.id, first.id].sort());
    },
  );

  dbTest(
    "restartRun on a terminal run, two restarts at once from the same state_seq: exactly one new run",
    async () => {
      // result verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const created = (await db.createRun("run-restart-concurrent", F, t, "v", "issue-assigned"))!;
      await db.move(created.id, "CANCELLED", "seeded");
      const term = (await db.getRun(created.id))!;

      const results = await Promise.allSettled([
        eng.restartRun(term.id, term.state_seq),
        eng.restartRun(term.id, term.state_seq),
      ]);

      expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((x) => x.status === "rejected")).toEqual([
        expect.objectContaining({ reason: expect.objectContaining({ kind: "wrong_state" }) }),
      ]);
      expect((await db.listRuns()).filter((x) => x.issue_ref === t.ref)).toHaveLength(2);
    },
  );

  dbTest(
    "restartRun whose replacement cannot start leaves the old run open: nothing is cancelled, its sandbox kept, no new run",
    async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const t = w.open(makeTicket());
      const r = (await db.createRun("run-restart-bad-ticket", F, t, "v", "issue-assigned"))!;
      await db.move(r.id, "implement", "plan ready");
      const step = (await db.createStep((await db.getRun(r.id))!, "coder", "m", 1, "claude"))!;
      await db.claimStep(step.id);
      await db.updateStep(step.id, { sandbox_id: "sb-restart-bad" });
      // The stored ticket no longer matches ticket.schema.json, so no run can start from it.
      await db.updateRun(r.id, { ticket: { ref: t.ref } });
      const before = (await db.getRun(r.id))!;
      const stepBefore = (await db.getStep(step.id))!;

      await expect(eng.restartRun(r.id, before.state_seq)).rejects.toThrow(/does not match ticket\.schema\.json/);

      expect(await db.getRun(r.id)).toMatchObject({ state: "implement", state_seq: before.state_seq });
      expect((await db.getStep(step.id))!.status).toBe(stepBefore.status);
      expect(w.deletedSandboxes).toEqual([]);
      expect((await db.runForIssue(t.ref))!.id).toBe(r.id);
    },
  );

  dbTest(
    "replaceRun cancels a run only together with its replacement: a stale state_seq or a replacement that cannot be inserted changes nothing",
    async () => {
      const { db } = await freshDb();
      const t = makeTicket();
      const r = (await db.createRun("run-replace-old", F, t, "v", "issue-assigned"))!;
      await db.move(r.id, "implement", "plan ready");
      const atImpl = (await db.getRun(r.id))!;
      const next = { runId: "run-replace-new", factory: F, ticket: t, version: "v", automation: "issue-assigned" };

      expect(await db.replaceRun(r.id, atImpl.state_seq - 1, "cancelled", { resume_state: null }, next)).toBeNull();
      // The replacement reuses the old run's id, so its insert fails after the cancel has been written.
      await expect(
        db.replaceRun(r.id, atImpl.state_seq, "cancelled", { resume_state: null }, { ...next, runId: r.id }),
      ).rejects.toThrow();

      expect(await db.getRun(r.id)).toMatchObject({ state: "implement", state_seq: atImpl.state_seq });
      expect(await db.getRun("run-replace-new")).toBeNull();
    },
  );
});

describe("Rewind and Rerun step controls", () => {
  dbTest(
    "rewindRun moves an IMPLEMENT run to STOPPED with resume_state set to the target step, tears down its sandbox, interrupts its active step, keeps history and Transcripts, and makes zero Code host mutations",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const { run: before, plan, active } = await runInImplement(db, "run-rewind-implement");
      const historyBefore = await stateNames(db, before.id);

      const { run: rewound } = await eng.rewindRun(before.id, "plan", before.state_seq);

      expect(rewound.state).toBe("STOPPED");
      expect(rewound.resume_state).toBe("plan");
      expect(rewound.state_seq).toBe(before.state_seq + 1);
      expect(await stateNames(db, before.id)).toEqual([...historyBefore, "STOPPED"]);
      expect(w.deletedSandboxes).toEqual(["sb-active-1"]);
      expect((await db.getStep(active.id))!.status).toBe("interrupted");
      const kept = (await db.getStep(plan.id))!;
      expect(kept.status).toBe("succeeded");
      expect(kept.transcripts).toEqual(["plan-transcript"]);
      expect(w.commentCalls).toEqual([]);
      expect(w.notices).toEqual([]);
    },
  );

  dbTest(
    "rerunRun moves an IMPLEMENT run straight to the target step with no resume_state, tears down its sandbox, keeps history and Transcripts, and the next tick runs a fresh step",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const { run: before, plan, active } = await runInImplement(db, "run-rerun-implement");
      const historyBefore = await stateNames(db, before.id);

      const { run: rerun } = await eng.rerunRun(before.id, "plan", before.state_seq);

      expect(rerun.state).toBe("plan");
      expect(rerun.resume_state).toBeNull();
      expect(rerun.state_seq).toBe(before.state_seq + 1);
      expect(await stateNames(db, before.id)).toEqual([...historyBefore, "plan"]);
      expect(w.deletedSandboxes).toEqual(["sb-active-1"]);
      expect((await db.getStep(active.id))!.status).toBe("interrupted");
      expect((await db.getStep(plan.id))!.transcripts).toEqual(["plan-transcript"]);
      expect(w.commentCalls).toEqual([]);
      expect(w.notices).toEqual([]);

      w.plan("plan", { summary: "plan", steps: ["a"], files: ["x.ts"], tests: ["t"], risk: "low" });
      await eng.advance(rerun);
      await Promise.all(eng.inflight);
      expect(w.executed).toEqual(["plan#1"]);
    },
  );

  dbTest.each([
    ["rewindRun", "STOPPED", "implement"],
    ["rerunRun", "implement", null],
  ] as const)("%s on an OPEN_PR run moves it to %s and leaves its PR untouched", async (action, state, resume) => {
    // state verification
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const pr = { done: false, url: "https://example.test/pull/7", number: 7 };
    const created = (await db.createRun(`run-${action}-open-pr`, F, makeTicket(), "v", "issue-assigned"))!;
    await db.move(created.id, "triage", "triage accepted");
    await db.move(created.id, "plan", "triage accepted");
    await db.move(created.id, "implement", "plan approved");
    await db.move(created.id, "OPEN_PR", "pull request opened", null, { pr });
    const open = (await db.getRun(created.id))!;

    const { run } = await eng[action](open.id, "implement", open.state_seq);

    expect(run.state).toBe(state);
    expect(run.resume_state).toBe(resume);
    expect(run.pr).toEqual(pr);
    expect(w.commentCalls).toEqual([]);
    expect(w.notices).toEqual([]);
  });

  dbTest.each([
    ["rewindRun", "ESCALATED", "STOPPED", "implement"],
    ["rerunRun", "ESCALATED", "implement", null],
    ["rewindRun", "STOPPED", "STOPPED", "implement"],
    ["rerunRun", "STOPPED", "implement", null],
  ] as const)(
    "%s on an %s run moves it to %s, and the Run's history is kept",
    async (action, source, state, resume) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const created = (await db.createRun(
        `run-${action}-${source.toLowerCase()}`,
        F,
        makeTicket(),
        "v",
        "issue-assigned",
      ))!;
      await db.move(created.id, "triage", "triage accepted");
      await db.move(created.id, "plan", "triage accepted");
      await db.move(created.id, "implement", "plan approved");
      await db.move(created.id, source, "seeded", null, { resume_state: "implement" });
      const paused = (await db.getRun(created.id))!;
      const historyBefore = await stateNames(db, created.id);

      const { run } = await eng[action](paused.id, "implement", paused.state_seq);

      expect(run.state).toBe(state);
      expect(run.resume_state).toBe(resume);
      expect(await stateNames(db, created.id)).toEqual([...historyBefore, state]);
      expect(w.commentCalls).toEqual([]);
      expect(w.notices).toEqual([]);
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s starts the fix loop over: fix_attempts goes to 0 and feedback stays, so the next IMPLEMENT failure is fix attempt 1, not an escalation",
    async (action) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const limit = w.ctx(db).cfg.limit("max_fix_attempts");
      const created = (await db.createRun(`run-${action}-fix-loop`, F, makeTicket(), "v", "issue-assigned"))!;
      await db.move(created.id, "triage", "triage accepted");
      await db.move(created.id, "plan", "triage accepted");
      await db.move(created.id, "implement", "plan approved");
      await db.move(created.id, "ESCALATED", "after fix attempts", null, {
        resume_state: "implement",
        fix_attempts: limit,
        feedback: { reason: "kept" },
      });
      const escalated = (await db.getRun(created.id))!;

      const { run: moved } = await eng[action](escalated.id, "implement", escalated.state_seq);
      expect(moved.fix_attempts).toBe(0);
      expect(moved.feedback).toEqual({ reason: "kept" });

      const atImplement = action === "rewindRun" ? (await eng.continueRun(moved.id)).run : moved;
      await eng.fixOrEscalate(atImplement, { reason: "broken again" }, "broken again");

      expect(await db.getRun(created.id)).toMatchObject({ state: "implement", fix_attempts: 1 });
      expect((await db.states(created.id)).at(-1)!.reason).toBe("fix attempt 1: broken again");
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s refuses a step the run never reached, and a name that is not a step, and changes nothing",
    async (action) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const created = (await db.createRun(`run-${action}-unreached`, F, makeTicket(), "v", "issue-assigned"))!;
      await db.move(created.id, "triage", "triage accepted");
      await db.move(created.id, "implement", "skipped plan");
      const at = (await db.getRun(created.id))!;

      for (const step of ["plan", "verify", "STOPPED", "NOT_A_STEP"]) {
        await expect(eng[action](at.id, step, at.state_seq)).rejects.toMatchObject({ kind: "invalid" });
      }
      const after = (await db.getRun(created.id))!;
      expect(after.state).toBe("implement");
      expect(after.state_seq).toBe(at.state_seq);
      expect(w.deletedSandboxes).toEqual([]);
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s refuses a REJECTED run and a DONE run, and changes nothing",
    async (action) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));

      const rejected = (await db.createRun(`run-${action}-rejected`, F, makeTicket(), "v", "issue-assigned"))!;
      await db.move(rejected.id, "triage", "triage accepted");
      await db.move(rejected.id, "REJECTED", "not for the factory");
      await expect(eng[action](rejected.id, "triage")).rejects.toMatchObject({ kind: "wrong_state" });

      const done = (await db.createRun(`run-${action}-done`, F, makeTicket(), "v", "issue-assigned"))!;
      await db.move(done.id, "triage", "triage accepted");
      await db.move(done.id, "plan", "triage accepted");
      await db.move(done.id, "implement", "plan approved");
      await db.move(done.id, "OPEN_PR", "pull request opened", null, {
        pr: { url: "https://example.test/pull/8", number: 8 },
      });
      await db.move(done.id, "DONE", "PR ready");
      await expect(eng[action](done.id, "implement")).rejects.toMatchObject({ kind: "wrong_state" });

      expect((await db.getRun(rejected.id))!.state).toBe("REJECTED");
      expect((await db.getRun(done.id))!.state).toBe("DONE");
      expect(w.deletedSandboxes).toEqual([]);
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s answers not_found for a missing run and wrong_state for a stale state_seq, and changes nothing",
    async (action) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      await expect(eng[action]("no-such-run", "plan")).rejects.toMatchObject({ kind: "not_found" });

      const created = (await db.createRun(`run-${action}-stale`, F, makeTicket(), "v", "issue-assigned"))!;
      await db.move(created.id, "triage", "triage accepted");
      const atTriage = (await db.getRun(created.id))!;
      await db.move(created.id, "plan", "triage accepted");

      await expect(eng[action](created.id, "triage", atTriage.state_seq)).rejects.toMatchObject({
        kind: "wrong_state",
      });
      const after = (await db.getRun(created.id))!;
      expect(after.state).toBe("plan");
      expect(after.state_seq).toBe(atTriage.state_seq + 1);
      expect(w.commentCalls).toEqual([]);
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "two concurrent %s calls with the same state_seq: exactly one wins",
    async (action) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const created = (await db.createRun(`run-${action}-race`, F, makeTicket(), "v", "issue-assigned"))!;
      await db.move(created.id, "triage", "triage accepted");
      await db.move(created.id, "plan", "triage accepted");
      await db.move(created.id, "implement", "plan approved");
      const at = (await db.getRun(created.id))!;

      const results = await Promise.allSettled([
        eng[action](at.id, "plan", at.state_seq),
        eng[action](at.id, "plan", at.state_seq),
      ]);

      expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((x) => x.status === "rejected")).toHaveLength(1);
      expect((await db.getRun(created.id))!.state_seq).toBe(at.state_seq + 1);
    },
  );
});

describe("Opt-in Branch Revert on Rewind and Rerun", () => {
  /** Push a new commit on `branch` in `seed` and return its SHA. */
  function pushCommit(seed: string, branch: string, file: string, content: string, message: string): string {
    sh(
      seed,
      `git checkout --quiet -B ${branch} && printf '%s' '${content}' > ${file} && git add ${file} && git commit --quiet -m '${message}' && git push --quiet --force origin ${branch}`,
      AUTHOR,
    );
    return sh(seed, "git rev-parse HEAD");
  }

  /** The Revert pushes a run recorded. A step's push is named by its sha, a Revert's by its claim's token. */
  async function revertEffects(db: PgDb, runId: string) {
    return (await db.eventsForRun(runId, "pushed")).filter(
      (e) => e.id !== eventId(runId, "pushed", String(e.payload.sha)),
    );
  }

  /**
   * Build a run with a real local bare remote that progressed through triage -> plan -> implement (#1) ->
   * verify (#1, pushed commit1) -> implement (#2, baseline commit1) -> verify (#2, pushed commit2) -> OPEN_PR.
   */
  async function runWithTwoCommits(db: PgDb, id: string, opts: { branch?: string; pr?: Dict } = {}) {
    const { remote, seed, base } = makeRemote();
    const ticket = makeTicket();
    const branch = opts.branch ?? runBranch(ticket.number, ticket.title, id);
    const created = (await db.createRun(id, F, ticket, "v", "issue-assigned"))!;
    await db.move(created.id, "triage", "picked");
    await db.move(created.id, "plan", "triage accepted");
    await db.move(created.id, "implement", "plan ready", 1);
    const commit1 = pushCommit(seed, branch, "a.txt", "first", "first commit");
    await db.updateRun(created.id, { branch, base_sha: base, head_sha: commit1 });
    await db.move(created.id, "verify", "candidate 1");
    await db.move(created.id, "implement", "fix attempt 1", 2);
    const commit2 = pushCommit(seed, branch, "b.txt", "second", "second commit");
    await db.updateRun(created.id, { head_sha: commit2 });
    await db.move(created.id, "verify", "candidate 2");
    await db.move(created.id, "OPEN_PR", "verified", null, opts.pr ? { pr: opts.pr } : {});
    return { run: (await db.getRun(created.id))!, remote, seed, base, branch, commit1, commit2 };
  }

  dbTest("step baseline commit SHAs and run base_sha are recorded at each state move", async () => {
    // state verification
    const { db } = await freshDb();
    const { run, base, commit1, commit2 } = await runWithTwoCommits(db, "run-baselines");

    expect(run.base_sha).toBe(base);
    expect(run.head_sha).toBe(commit2);
    const history = await db.states(run.id);
    expect(history.map((s) => [s.state, s.baseline_sha])).toEqual([
      ["RECEIVED", null],
      ["triage", null],
      ["plan", null],
      ["implement", null],
      ["verify", commit1],
      ["implement", commit1],
      ["verify", commit2],
      ["OPEN_PR", commit2],
    ]);
  });

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s with revert: false or omitted leaves the remote factory/ branch untouched",
    async (action) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const { run, remote, branch, commit2 } = await runWithTwoCommits(db, `run-${action}-no-revert`);
      const eng = new Engine(w.ctx(db, { gitRemote: () => remote, dataDir: tmp("factory-revert-") }));

      const { run: afterOmitted } = await eng[action](run.id, "plan", run.state_seq);
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit2);
      expect(afterOmitted.head_sha).toBe(commit2);

      const { run: afterFalse } = await eng[action](afterOmitted.id, "implement", afterOmitted.state_seq, false);
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit2);
      expect(afterFalse.head_sha).toBe(commit2);
      expect(w.commentCalls).toEqual([]);
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s with revert: true resets and force-pushes the factory/ branch to the target step baseline (and base_sha for early steps), even with an open PR",
    async (action) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const pr = { done: false, url: "https://example.test/pull/42", number: 42 };
      const { run, remote, base, branch, commit1, commit2 } = await runWithTwoCommits(db, `run-${action}-revert-pr`, {
        pr,
      });
      const eng = new Engine(w.ctx(db, { gitRemote: () => remote, dataDir: tmp("factory-revert-") }));
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit2);

      // Reverting to implement uses the latest implement entry's baseline (commit1).
      const { run: atImpl } = await eng[action](run.id, "implement", run.state_seq, true);
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit1);
      expect(atImpl.head_sha).toBe(commit1);
      expect(atImpl.pr).toEqual(pr);
      expect(w.commentCalls).toEqual([]);

      // Reverting to plan (before any commit was pushed) falls back to the run's initial base_sha.
      const { run: atPlan } = await eng[action](atImpl.id, "plan", atImpl.state_seq, true);
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(base);
      expect(atPlan.head_sha).toBe(base);
      expect(atPlan.pr).toEqual(pr);
      expect(w.commentCalls).toEqual([]);
    },
  );

  dbTest(
    "after a revert to plan, the route into implement is not a fix attempt: head_sha is base_sha, so fix_attempts stays 0 and no route feedback is stored",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const { run, remote, base, branch } = await runWithTwoCommits(db, "run-revert-plan-route");
      const eng = new Engine(w.ctx(db, { gitRemote: () => remote, dataDir: tmp("factory-revert-") }));
      // The run's issue is open: intake keeps the run and starts none (no automation matches it).
      w.tickets.set(run.issue_ref, makeTicket({ ref: run.issue_ref }));

      // Plan has no baseline commit, so the Revert resets the branch to base_sha. That head is no change.
      const { run: atPlan } = await eng.rerunRun(run.id, "plan", run.state_seq, true);
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(base);
      expect(atPlan).toMatchObject({ state: "plan", head_sha: base, fix_attempts: 0 });

      // The plan routes to implement: with no change, that is the first implement, not fix attempt 1.
      w.plan("plan", { summary: "S", steps: [], files: [], risk: "low" });
      for (let i = 0; i < 10 && (await db.getRun(run.id))!.state === "plan"; i++) await cycle(eng, w);

      const after = (await db.getRun(run.id))!;
      expect(after).toMatchObject({ state: "implement", fix_attempts: 0, feedback: null });
      expect((await db.states(run.id)).at(-1)!.reason).toBe("S");
    },
  );

  dbTest(
    "after a revert to plan, a run that reaches done with head_sha equal to base_sha escalates with no change to deliver: it is not delivered",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const { run, remote, base, branch } = await runWithTwoCommits(db, "run-revert-plan-deliver");
      const eng = new Engine(w.ctx(db, { gitRemote: () => remote, dataDir: tmp("factory-revert-") }));
      // The run's issue is open: intake keeps the run and starts none (no automation matches it).
      w.tickets.set(run.issue_ref, makeTicket({ ref: run.issue_ref }));

      // Plan has no baseline commit, so the Revert resets the branch to base_sha. That head is no change.
      const { run: atPlan } = await eng.rerunRun(run.id, "plan", run.state_seq, true);
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(base);
      expect(atPlan).toMatchObject({ state: "plan", head_sha: base });

      // Implement pushes no commit, so its head is still base_sha, and verify passes the unchanged base: the run reaches done with head_sha at base_sha.
      w.plan("plan", { summary: "S", steps: [], files: [], risk: "low" });
      w.plan("implement", { ok: true, head_sha: base });
      w.plan("verify", { verdict: "pass", commit_sha: base, tamper_check: "pass", summary: "ok", checks: [] });
      w.plan("OPEN_PR", { ci: "success" });

      const escalated = await runUntil(eng, w, db, run.issue_ref, "ESCALATED");
      expect(escalated).toMatchObject({ state: "ESCALATED", head_sha: base });
      expect((await db.states(run.id)).at(-1)!.reason).toBe("the run reached done with no change to deliver");
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(base);
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s with revert: true on a run with no branch succeeds cleanly without mutating external state",
    async (action) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const created = (await db.createRun(`run-${action}-no-branch`, F, makeTicket(), "v", "issue-assigned"))!;
      await db.move(created.id, "triage", "picked");
      await db.move(created.id, "plan", "triage accepted");
      const before = (await db.getRun(created.id))!;
      expect(before.branch).toBeNull();

      const { run: after } = await eng[action](before.id, "triage", before.state_seq, true);

      expect(after.state).toBe(action === "rewindRun" ? "STOPPED" : "triage");
      expect(after.branch).toBeNull();
      expect(after.head_sha).toBeNull();
      expect(w.commentCalls).toEqual([]);
      expect(w.notices).toEqual([]);
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s with revert: true enforces the factory/ branch prefix and leaves remote and run state untouched on refusal",
    async (action) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const { run, remote, commit2 } = await runWithTwoCommits(db, `run-${action}-bad-prefix`, {
        branch: "feature/not-factory",
      });
      const eng = new Engine(w.ctx(db, { gitRemote: () => remote, dataDir: tmp("factory-revert-") }));

      await expect(eng[action](run.id, "plan", run.state_seq, true)).rejects.toMatchObject({ kind: "invalid" });

      expect(remoteSha(remote, "refs/heads/feature/not-factory")).toBe(commit2);
      const after = (await db.getRun(run.id))!;
      expect(after.state).toBe("OPEN_PR");
      expect(after.state_seq).toBe(run.state_seq);
      expect(w.commentCalls).toEqual([]);
    },
  );

  dbTest(
    "a revert push is recorded under its claim's token, not as a push of the sha, and a later action pushes again",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const { run, remote, branch, commit1, commit2 } = await runWithTwoCommits(db, "run-revert-record");
      const eng = new Engine(w.ctx(db, { gitRemote: () => remote, dataDir: tmp("factory-revert-") }));
      const firstSeq = run.state_seq;

      const { run: atImpl } = await eng.rewindRun(run.id, "implement", firstSeq, true);
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit1);
      expect(await revertEffects(db, run.id)).toEqual([
        expect.objectContaining({ kind: "pushed", payload: { branch, sha: commit1 } }),
      ]);
      expect((await db.eventsForRun(run.id, "pushed")).map((e) => e.id)).not.toContain(
        eventId(run.id, "pushed", commit1),
      );

      // The rewind moved state_seq, so this rerun is a new action: it pushes the verify baseline (commit2) again.
      const { run: atVerify } = await eng.rerunRun(atImpl.id, "verify", atImpl.state_seq, true);
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit2);
      expect(atVerify.head_sha).toBe(commit2);
      const reverts = await revertEffects(db, run.id);
      expect(reverts).toHaveLength(2);
      expect(reverts.map((e) => e.payload)).toEqual(
        expect.arrayContaining([
          { branch, sha: commit1 },
          { branch, sha: commit2 },
        ]),
      );
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s with revert: true answers revert_failed when the remote refuses the push, and the run and its effects stay unchanged",
    async (action) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const { run, remote, branch, commit2 } = await runWithTwoCommits(db, `run-${action}-push-refused`);
      // A pre-receive hook refuses every push to the bare remote, as a protected branch does on GitHub.
      writeFileSync(join(remote, "hooks", "pre-receive"), "#!/bin/sh\necho refused by the test remote >&2\nexit 1\n");
      chmodSync(join(remote, "hooks", "pre-receive"), 0o755);
      const eng = new Engine(w.ctx(db, { gitRemote: () => remote, dataDir: tmp("factory-revert-") }));

      await expect(eng[action](run.id, "implement", run.state_seq, true)).rejects.toMatchObject({
        name: "RunActionError",
        kind: "revert_failed",
      });

      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit2);
      const after = (await db.getRun(run.id))!;
      expect(after.state).toBe("OPEN_PR");
      expect(after.state_seq).toBe(run.state_seq);
      expect(after.head_sha).toBe(commit2);
      expect(after.revert_pending).toBeNull();
      expect(await revertEffects(db, run.id)).toEqual([]);
      expect(w.commentCalls).toEqual([]);
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s with a revert pending at this state_seq is refused without pushing, and recovery completes that move",
    async (action) => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const { run, remote, branch, commit1, commit2 } = await runWithTwoCommits(db, `run-${action}-repeat-revert`);
      const dataDir = tmp("factory-revert-");
      const move =
        action === "rewindRun"
          ? {
              state: "STOPPED",
              reason: "rewound to implement by operator",
              fields: { resume_state: "implement", fix_attempts: 0 },
            }
          : {
              state: "implement",
              reason: "rerun from implement by operator",
              fields: { resume_state: null, fix_attempts: 0 },
            };
      // An earlier action at this state_seq claimed the revert and has not finished (its push may not have happened).
      expect(
        await db.claimRevert(run.id, run.state_seq, {
          token: "earlier-token",
          sha: commit1,
          expected_head: commit2,
          branch,
          state_seq: run.state_seq,
          move: { ...move, attempt: null },
        }),
      ).toBe(true);
      const ctx = w.ctx(db, { gitRemote: () => remote, dataDir });
      const eng = new Engine(ctx);

      // The repeat is refused while the claim stands: nothing is pushed and the run does not move.
      await expect(eng[action](run.id, "implement", run.state_seq, true)).rejects.toMatchObject({
        name: "RunActionError",
        kind: "wrong_state",
      });
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit2);
      expect((await db.getRun(run.id))!.revert_pending?.token).toBe("earlier-token");

      // Recovery finishes the claimed move, to the sha the claim pinned.
      expect(await ctx.pushBroker.recover((await db.getRun(run.id))!, async () => {})).toBe(true);
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit1);
      const after = (await db.getRun(run.id))!;
      expect(after.state).toBe(move.state);
      expect(after.head_sha).toBe(commit1);
      expect(after.revert_pending).toBeNull();
      expect(await db.eventsForRun(run.id, "pushed")).toMatchObject([
        { id: eventId(run.id, "pushed", "revert:earlier-token"), payload: { branch, sha: commit1 } },
      ]);
      expect(w.commentCalls).toEqual([]);
    },
  );

  dbTest("two reverts at the same state_seq: one wins, and the loser is refused without pushing", async () => {
    // state verification
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const { run, remote, branch, base, commit1 } = await runWithTwoCommits(db, "run-revert-race");
    const eng = new Engine(w.ctx(db, { gitRemote: () => remote, dataDir: tmp("factory-revert-") }));

    // Two operators saw the run at the same state_seq and asked for different targets, so a loser's push would show.
    const settled = await Promise.allSettled([
      eng.rewindRun(run.id, "implement", run.state_seq, true),
      eng.rewindRun(run.id, "plan", run.state_seq, true),
    ]);
    const won = settled.flatMap((r, index) => (r.status === "fulfilled" ? [{ index, run: r.value.run }] : []));
    const lost = settled.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ name: "RunActionError", kind: "wrong_state" });

    // Only the winner's push reached the remote. The implement target is commit1; the plan target is the base.
    const expected = won[0]!.index === 0 ? commit1 : base;
    expect(won[0]!.run.head_sha).toBe(expected);
    expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(expected);
    const after = (await db.getRun(run.id))!;
    expect(after.state_seq).toBe(run.state_seq + 1);
    expect(after.revert_pending).toBeNull();
    expect((await revertEffects(db, run.id)).map((e) => e.payload)).toEqual([{ branch, sha: expected }]);
    expect(w.commentCalls).toEqual([]);
  });

  dbTest(
    "a crash after the revert push and before its finish: tick pushes the pinned sha, records the effect and clears the claim, even if the run's base sha has since changed",
    async () => {
      // state verification
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const { run, remote, seed, branch, base, commit1, commit2 } = await runWithTwoCommits(db, "run-revert-crash");
      const dataDir = tmp("factory-revert-");
      // The durable state a crash leaves: the claim pins a rewind to plan (the run's base), and its push landed.
      const pending: RevertPending = {
        token: "crash-token",
        sha: base,
        expected_head: commit2,
        branch,
        state_seq: run.state_seq,
        move: {
          state: "STOPPED",
          reason: "rewound to plan by operator",
          attempt: null,
          fields: { resume_state: "plan", fix_attempts: 0 },
        },
      };
      expect(await db.claimRevert(run.id, run.state_seq, pending)).toBe(true);
      sh(seed, `git push --quiet --force origin ${base}:refs/heads/${branch}`, AUTHOR);
      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(base);
      // The base moves after the crash. Recovery must push the pinned sha, not a target worked out from the new base.
      await db.updateRun(run.id, { base_sha: commit1 });

      const eng = new Engine(w.ctx(db, { gitRemote: () => remote, dataDir }));
      await cycle(eng, w);

      expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(base);
      const after = (await db.getRun(run.id))!;
      expect(after.revert_pending).toBeNull();
      expect(after.state).toBe("STOPPED");
      expect(after.resume_state).toBe("plan");
      expect(after.head_sha).toBe(base);
      expect(after.state_seq).toBe(run.state_seq + 1);
      expect(await db.eventsForRun(run.id, "pushed")).toMatchObject([
        { id: eventId(run.id, "pushed", `revert:${pending.token}`), payload: { branch, sha: base } },
      ]);
      expect(w.commentCalls).toEqual([]);
    },
  );

  dbTest("advance leaves a run with a pending revert alone until tick's recovery finishes its move", async () => {
    // state verification
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const { run, remote, branch, commit1, commit2 } = await runWithTwoCommits(db, "run-revert-pending-advance");
    const dataDir = tmp("factory-revert-");
    const pending: RevertPending = {
      token: "pending-token",
      sha: commit1,
      expected_head: commit2,
      branch,
      state_seq: run.state_seq,
      move: {
        state: "STOPPED",
        reason: "rewound to implement by operator",
        attempt: null,
        fields: { resume_state: "implement", fix_attempts: 0 },
      },
    };
    expect(await db.claimRevert(run.id, run.state_seq, pending)).toBe(true);
    // The recovery's push is refused, so the claim stays. OPEN_PR would start a step if advance did not skip the run.
    writeFileSync(join(remote, "hooks", "pre-receive"), "#!/bin/sh\necho refused by the test remote >&2\nexit 1\n");
    chmodSync(join(remote, "hooks", "pre-receive"), 0o755);
    const eng = new Engine(w.ctx(db, { gitRemote: () => remote, dataDir }));

    await cycle(eng, w);

    expect(await db.stepsForRun(run.id)).toEqual([]);
    expect(w.executed).toEqual([]);
    const held = (await db.getRun(run.id))!;
    expect(held.state).toBe("OPEN_PR");
    expect(held.state_seq).toBe(run.state_seq);
    expect(held.revert_pending?.token).toBe("pending-token");
    expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit2);

    // The remote accepts pushes again: the next tick finishes the move, and advance leaves the stopped run alone.
    rmSync(join(remote, "hooks", "pre-receive"));
    await cycle(eng, w);

    const done = (await db.getRun(run.id))!;
    expect(done.revert_pending).toBeNull();
    expect(done.state).toBe("STOPPED");
    expect(done.head_sha).toBe(commit1);
    expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit1);
    expect(await db.stepsForRun(run.id)).toEqual([]);
    expect(w.executed).toEqual([]);
  });
});

describe("the sandbox sweep and the guarded step writes", () => {
  /** The metadata AgentSandbox.enter gives a step's sandbox. */
  const sandboxMeta = (run: Pick<Run, "id">, step: Pick<Step, "id">) => ({
    factory: F,
    "factory-run": run.id,
    "factory-step": step.id,
  });

  /** A run in `state` whose one step is running and holds sandbox `sandboxId` (null: the step has not recorded one yet). */
  async function runningStep(
    db: PgDb,
    name: string,
    sandboxId: string | null,
    state = "triage",
  ): Promise<{ run: Run; step: Step }> {
    const created = (await db.createRun(name, F, makeTicket(), "v", "issue-assigned"))!;
    if (state !== "RECEIVED") await db.move(created.id, state, "seeded");
    const step = (await db.createStep((await db.getRun(created.id))!, "coder", "m", 1, "claude"))!;
    await db.claimStep(step.id);
    if (sandboxId !== null) await db.updateStep(step.id, { sandbox_id: sandboxId });
    return { run: (await db.getRun(created.id))!, step: (await db.getStep(step.id))! };
  }

  dbTest.each([
    [
      "was stopped",
      (db: PgDb, id: string) => db.move(id, "STOPPED", "stopped by operator", null, { resume_state: "triage" }),
    ],
    ["was cancelled", (db: PgDb, id: string) => db.move(id, "CANCELLED", "cancelled by operator")],
    ["moved on to a new state_seq in the same state", (db: PgDb, id: string) => db.move(id, "triage", "rewound")],
  ])("the sweep reaps the sandbox of a step whose run %s, and interrupts that step", async (_label, move) => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const { run, step } = await runningStep(db, "run-orphan", "sb-orphan");
    w.sandboxes = [{ id: "sb-orphan", metadata: sandboxMeta(run, step) }];
    // The run moved on while its step kept running: its sandbox was never torn down.
    await move(db, run.id);

    await eng.sweepSandboxes();

    expect(w.deletedSandboxes).toEqual(["sb-orphan"]);
    expect(w.sandboxes).toEqual([]);
    expect(await db.getStep(step.id)).toMatchObject({ status: "interrupted", error: "orphaned sandbox reaped" });
  });

  // A follow-up's sandbox is live outside Stage states, so only its run moving on may make it an orphan.
  dbTest.each([
    ["was rerun", (db: PgDb, id: string) => db.move(id, "triage", "rerun")],
    ["was cancelled", (db: PgDb, id: string) => db.move(id, "CANCELLED", "cancelled by operator")],
    ["moved on to a new state_seq in the same state", (db: PgDb, id: string) => db.move(id, "DONE", "moved on")],
  ])(
    "the sweep reaps the sandbox of a follow-up whose finished run %s, and interrupts that step",
    async (_label, move) => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const created = (await db.createRun("run-follow-orphan", F, makeTicket(), "v", "issue-assigned"))!;
      await db.move(created.id, "DONE", "seeded");
      const followUp = randomUUID();
      await db.addFollowUp(created.id, followUp, "alice", "What did you find?");
      const step = (await db.createStep((await db.getRun(created.id))!, "foreman", "m", 1, "claude", followUp))!;
      await db.claimStep(step.id);
      await db.updateStep(step.id, { sandbox_id: "sb-follow-up" });
      w.sandboxes = [{ id: "sb-follow-up", metadata: sandboxMeta(created, step) }];
      await move(db, created.id);

      await eng.sweepSandboxes();

      expect(w.deletedSandboxes).toEqual(["sb-follow-up"]);
      expect(await db.getStep(step.id)).toMatchObject({ status: "interrupted", error: "orphaned sandbox reaped" });
    },
  );

  dbTest("the sweep reaps the sandbox of a run that no longer exists", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    w.sandboxes = [
      { id: "sb-gone", metadata: { factory: F, "factory-run": "run-gone", "factory-step": "run-gone-s2-t1" } },
    ];
    await eng.sweepSandboxes();
    expect(w.deletedSandboxes).toEqual(["sb-gone"]);
  });

  dbTest(
    "the sweep leaves a live sandbox alone, and never touches another factory's or an unlabelled one",
    async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const { run, step } = await runningStep(db, "run-live", "sb-live");
      w.sandboxes = [
        { id: "sb-live", metadata: sandboxMeta(run, step) },
        { id: "sb-sibling", metadata: { ...sandboxMeta(run, step), factory: "another-factory" } },
        { id: "sb-bare" },
      ];

      await eng.sweepSandboxes();

      expect(w.deletedSandboxes).toEqual([]);
      expect(await db.getStep(step.id)).toMatchObject({ status: "running", sandbox_id: "sb-live" });
    },
  );

  dbTest("the sweep only reaps sandboxes from its own environment", async () => {
    const { db } = await freshDb();
    const stagingWorld = new DbTestWorld();
    const stagingCtx = stagingWorld.ctx(db);
    stagingCtx.cfg.environment = "staging";
    const stagingEng = new Engine(stagingCtx);
    stagingWorld.sandboxes = [
      { id: "sb-prod-orphan", metadata: { factory: F, "factory-run": "run-prod", "factory-step": "run-prod-s2-t1" } },
      {
        id: "sb-staging-orphan",
        metadata: { factory: F, "factory-env": "staging", "factory-run": "run-stg", "factory-step": "run-stg-s2-t1" },
      },
    ];

    await stagingEng.sweepSandboxes();
    expect(stagingWorld.deletedSandboxes).toEqual(["sb-staging-orphan"]);

    const prodWorld = new DbTestWorld();
    const prodCtx = prodWorld.ctx(db);
    prodCtx.cfg.environment = null;
    const prodEng = new Engine(prodCtx);
    prodWorld.sandboxes = [
      { id: "sb-prod-orphan", metadata: { factory: F, "factory-run": "run-prod", "factory-step": "run-prod-s2-t1" } },
      {
        id: "sb-staging-orphan",
        metadata: { factory: F, "factory-env": "staging", "factory-run": "run-stg", "factory-step": "run-stg-s2-t1" },
      },
    ];

    await prodEng.sweepSandboxes();
    expect(prodWorld.deletedSandboxes).toEqual(["sb-prod-orphan"]);
  });

  dbTest(
    "the sweep leaves the sandbox of a step that is still registering it, then reaps it only once the run moved on",
    async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      // AgentSandbox.enter has created the sandbox; the step has not recorded its id yet (the creation window).
      const { run, step } = await runningStep(db, "run-registering", null);
      w.sandboxes = [{ id: "sb-registering", metadata: sandboxMeta(run, step) }];
      await eng.sweepSandboxes();
      expect(w.deletedSandboxes).toEqual([]);

      await db.updateStep(step.id, { sandbox_id: "sb-registering" });
      await eng.sweepSandboxes();
      expect(w.deletedSandboxes).toEqual([]);

      await db.move(run.id, "STOPPED", "stopped by operator", null, { resume_state: "triage" });
      await eng.sweepSandboxes();
      expect(w.deletedSandboxes).toEqual(["sb-registering"]);
      expect(await db.getStep(step.id)).toMatchObject({ status: "interrupted", error: "orphaned sandbox reaped" });
    },
  );

  dbTest("a stray sandbox that names a running step does not end that step", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const { run, step } = await runningStep(db, "run-stray", "sb-main");
    w.sandboxes = [
      { id: "sb-main", metadata: sandboxMeta(run, step) },
      { id: "sb-stray", metadata: sandboxMeta(run, step) },
    ];

    await eng.sweepSandboxes();

    expect(w.deletedSandboxes).toEqual(["sb-stray"]);
    expect(await db.getStep(step.id)).toMatchObject({ status: "running", sandbox_id: "sb-main" });
  });

  dbTest(
    "a delete that fails silently during Stop leaves the sandbox listed, and the next sweep deletes it",
    async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const eng = new Engine(w.ctx(db));
      const { run, step } = await runningStep(db, "run-silent", "sb-silent");
      w.sandboxes = [{ id: "sb-silent", metadata: sandboxMeta(run, step) }];

      w.silentDeletes = true; // OpenSandbox.delete logs the failure and returns
      await eng.stopRun(run.id, run.state_seq);
      expect(w.sandboxes.map((s) => s.id)).toEqual(["sb-silent"]);
      expect(await db.getStep(step.id)).toMatchObject({ status: "interrupted", error: "run left the state" });

      w.silentDeletes = false;
      await eng.sweepSandboxes();
      expect(w.sandboxes).toEqual([]);
      expect(w.deletedSandboxes).toEqual(["sb-silent"]);
      expect(await db.getStep(step.id)).toMatchObject({ status: "interrupted", error: "run left the state" });
    },
  );

  dbTest("a tick sweeps once per interval, and a failing sandbox list never breaks a tick", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const orphan = (id: string) => ({
      id,
      metadata: { factory: F, "factory-run": "run-gone", "factory-step": "step-gone" },
    });

    w.sandboxes = [orphan("sb-first")];
    eng.lastSandboxSweep = 0;
    await eng.tick();
    expect(w.deletedSandboxes).toEqual(["sb-first"]);

    w.sandboxes = [orphan("sb-second")];
    await eng.tick(); // inside the interval: no sweep
    expect(w.deletedSandboxes).toEqual(["sb-first"]);

    eng.lastSandboxSweep = 0;
    await eng.tick();
    expect(w.deletedSandboxes).toEqual(["sb-first", "sb-second"]);

    const failing = w.ctx(db);
    failing.sandboxes.list = async () => {
      throw new Error("OpenSandbox down");
    };
    const failingEngine = new Engine(failing);
    failingEngine.lastSandboxSweep = 0; // the sweep runs, and its list fails
    await expect(failingEngine.tick()).resolves.toBeUndefined();
  });

  dbTest("a tick that read the run before Stop creates no step and no sandbox", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const created = (await db.createRun("run-stale-tick", F, makeTicket(), "v", "issue-assigned"))!;
    await db.move(created.id, "triage", "picked from the queue");
    const stale = (await db.getRun(created.id))!; // the snapshot a tick takes
    await eng.stopRun(created.id, stale.state_seq); // the operator stops the run before that tick acts

    expect(await db.createStep(stale, "triage", "m", 1, "claude")).toBeNull();
    await eng.driveStep(stale);
    await eng.advance(stale);

    expect(await db.stepsForRun(created.id)).toEqual([]);
    expect(w.executed).toEqual([]);
    expect((await db.getRun(created.id))!.state).toBe("STOPPED");
  });

  dbTest("createStep refuses a run with a Revert pending", async () => {
    const { db } = await freshDb();
    const created = (await db.createRun("run-revert-fence", F, makeTicket(), "v", "issue-assigned"))!;
    await db.move(created.id, "triage", "picked from the queue");
    const run = (await db.getRun(created.id))!;
    const pending: RevertPending = {
      token: "t-1",
      sha: "abc123",
      expected_head: "abc123",
      branch: "factory/x",
      state_seq: run.state_seq,
      move: { state: "triage", reason: "reverted", attempt: null, fields: {} },
    };
    expect(await db.claimRevert(run.id, run.state_seq, pending)).toBe(true);
    expect(await db.createStep(run, "triage", "m", 1, "claude")).toBeNull();
    expect(await db.stepsForRun(run.id)).toEqual([]);
  });

  dbTest("interruptStep, completeStep, and updateStep never overwrite a step that already ended", async () => {
    // state verification
    const { db } = await freshDb();
    const { step } = await runningStep(db, "run-ended", "sb-ended");
    await db.updateStep(step.id, { status: "succeeded", outcome: { ok: true }, finished_at: new Date() });

    expect(await db.interruptStep(step.id, "late stop")).toBe(false);
    expect(await db.completeStep(step.id, { status: "failed", error: "late failure", finished_at: new Date() })).toBe(
      false,
    );
    expect(await db.updateStep(step.id, { sandbox_id: "sb-late", transcripts: ["late.jsonl"] })).toBe(false);
    expect(await db.getStep(step.id)).toMatchObject({
      status: "succeeded",
      outcome: { ok: true },
      error: null,
      sandbox_id: "sb-ended",
      transcripts: [],
    });

    const { step: interrupted } = await runningStep(db, "run-interrupted-guard", "sb-int");
    expect(await db.interruptStep(interrupted.id, "stopped")).toBe(true);
    expect(await db.updateStep(interrupted.id, { sandbox_id: "sb-late", evidence: ["late.txt"] })).toBe(false);
    expect(await db.getStep(interrupted.id)).toMatchObject({
      status: "interrupted",
      sandbox_id: "sb-int",
      evidence: [],
    });
  });

  dbTest("killCurrentSandbox does not overwrite a step that succeeded after it was read as running", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const { run, step } = await runningStep(db, "run-kill-race", "sb-kill");
    const readWhileRunning = (await db.getStep(step.id))!; // what killCurrentSandbox reads
    await db.updateStep(step.id, { status: "succeeded", outcome: { ok: true }, finished_at: new Date() }); // the step finishes after that read
    db.currentStep = async () => readWhileRunning;

    await eng.killCurrentSandbox(run);

    expect(await db.getStep(step.id)).toMatchObject({ status: "succeeded", outcome: { ok: true } });
    expect(w.deletedSandboxes).toEqual(["sb-kill"]);
  });

  describe("execute's own writes", () => {
    afterEach(() => vi.restoreAllMocks());

    dbTest("a handler that succeeds after its step was interrupted does not turn the step succeeded", async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const { step } = await runningStep(db, "run-exec-late-ok", null);
      vi.spyOn(STAGE_HANDLERS, "triage").mockImplementation(async () => {
        await db.interruptStep(step.id, "stopped by operator"); // Stop lands while the handler works
        return { decision: "accept", summary: "late", deliverable: "D", verification: "V" };
      });

      await execute(w.ctx(db) as unknown as StepCtx, step.id);

      expect(await db.getStep(step.id)).toMatchObject({
        status: "interrupted",
        error: "stopped by operator",
        outcome: null,
      });
    });

    dbTest("a handler that fails after its step was interrupted does not turn the step failed", async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const { step } = await runningStep(db, "run-exec-late-fail", null);
      vi.spyOn(STAGE_HANDLERS, "triage").mockImplementation(async () => {
        await db.interruptStep(step.id, "stopped by operator");
        throw new StepFailure("late failure");
      });

      await execute(w.ctx(db) as unknown as StepCtx, step.id);

      expect(await db.getStep(step.id)).toMatchObject({ status: "interrupted", error: "stopped by operator" });
    });

    dbTest("a step whose run moved on before its handler starts does no work and is interrupted", async () => {
      const { db } = await freshDb();
      const w = new DbTestWorld();
      const { run, step } = await runningStep(db, "run-exec-moved", null);
      const handler = vi.spyOn(STAGE_HANDLERS, "triage");
      await db.move(run.id, "STOPPED", "stopped by operator", null, { resume_state: "triage" });

      await execute(w.ctx(db) as unknown as StepCtx, step.id);

      expect(handler).not.toHaveBeenCalled();
      expect(await db.getStep(step.id)).toMatchObject({
        status: "interrupted",
        error: `run ${run.id} moved to STOPPED`,
      });
    });
  });
});

describe("a run stored before the definition format was recorded", () => {
  /** An open run with no `definition_format`, as one stored before the cutover: the factory cannot advance it. */
  async function legacyRun(db: PgDb, ticket: Ticket, state = "implement"): Promise<Run> {
    const created = (await db.createRun(`legacy-${ticket.number}`, F, ticket, "v", "issue-assigned"))!;
    await db.move(created.id, state, "stored before the cutover", null);
    await db.q("UPDATE runs SET definition_format = NULL WHERE id = $1", created.id);
    return (await db.getRun(created.id))!;
  }

  /** A Revert claim a crash left on `run`. */
  function pendingRevert(run: Run): RevertPending {
    return {
      token: "tok",
      sha: "1".repeat(40),
      expected_head: "2".repeat(40),
      branch: "factory/legacy",
      state_seq: run.state_seq,
      move: { state: "implement", reason: "revert", attempt: null, fields: {} },
    };
  }

  dbTest("holds no concurrency slot and does not stop its issue from starting a new run", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const t = w.open(makeTicket());
    const legacy = await legacyRun(db, t);

    const active = await eng.activeRuns();
    await eng.intake();

    const latest = (await db.runForIssue(t.ref))!;
    expect(active).toBe(0);
    expect(latest.id).not.toBe(legacy.id);
    expect(latest.definition_format).toBe("0.1");
    expect(await db.getRun(legacy.id)).toMatchObject({ state: "implement", state_seq: legacy.state_seq });
  });

  dbTest("is not rejected when its issue closes", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const t = makeTicket({ state: "closed" });
    w.tickets.set(t.ref, t);
    const legacy = await legacyRun(db, t);

    await eng.intake();

    expect(await db.getRun(legacy.id)).toMatchObject({ state: "implement", state_seq: legacy.state_seq });
    expect(w.commentCalls).toEqual([]);
  });

  dbTest("does not block an operator's new run for its issue", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const number = 4242;
    const t = w.open(makeTicket({ number, ref: `${eng.ctx.cfg.currentTargetRepo}#${number}` }));
    const legacy = await legacyRun(db, t);

    const { run } = await eng.createOperatorRun("alice", { kind: "task", issue: number });

    expect(run.id).not.toBe(legacy.id);
    expect(run.definition_format).toBe("0.1");
  });

  dbTest("has its running step interrupted, not re-attached, when the Orchestrator restarts", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const legacy = await legacyRun(db, makeTicket());
    const step = (await db.createStep(legacy, "coder", "m", 1, "claude"))!;
    await db.claimStep(step.id);
    await db.updateStep(step.id, { sandbox_id: "sb-legacy" });
    w.sandboxes = [{ id: "sb-legacy", metadata: { factory: eng.ctx.cfg.name } }];

    await eng.recover();

    expect(await db.getStep(step.id)).toMatchObject({
      status: "interrupted",
      error: "orchestrator restarted; the run was stored before the definition format was recorded",
    });
    expect(w.executed).toEqual([]);
    expect(w.deletedSandboxes).toEqual(["sb-legacy"]);
  });

  dbTest("has no pending Revert finished", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const legacy = await legacyRun(db, makeTicket());
    await db.q("UPDATE runs SET revert_pending = $2 WHERE id = $1", legacy.id, JSON.stringify(pendingRevert(legacy)));
    const recover = vi.spyOn(eng.ctx.pushBroker, "recover").mockResolvedValue(false);

    await eng.tick();

    expect(recover).not.toHaveBeenCalled();
  });

  dbTest("has no pending Revert finished for an escalated run", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const legacy = await legacyRun(db, makeTicket(), "ESCALATED");
    await db.q("UPDATE runs SET revert_pending = $2 WHERE id = $1", legacy.id, JSON.stringify(pendingRevert(legacy)));
    const recover = vi.spyOn(eng.ctx.pushBroker, "recover").mockResolvedValue(false);

    await eng.tick();

    expect(recover).not.toHaveBeenCalled();
  });

  dbTest("has the running step of an escalated run interrupted, not re-attached, on restart", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const legacy = await legacyRun(db, makeTicket(), "ESCALATED");
    const step = (await db.createStep(legacy, "coder", "m", 1, "claude"))!;
    await db.claimStep(step.id);
    await db.updateStep(step.id, { sandbox_id: "sb-legacy" });
    w.sandboxes = [{ id: "sb-legacy", metadata: { factory: eng.ctx.cfg.name } }];

    await eng.recover();

    expect(await db.getStep(step.id)).toMatchObject({ status: "interrupted" });
    expect(w.executed).toEqual([]);
  });

  dbTest("can be cancelled with a Revert pending", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const legacy = await legacyRun(db, makeTicket());
    await db.q("UPDATE runs SET revert_pending = $2 WHERE id = $1", legacy.id, JSON.stringify(pendingRevert(legacy)));

    const { run: cancelled } = await eng.cancelRun(legacy.id, legacy.state_seq);

    expect(cancelled).toMatchObject({ state: "CANCELLED", id: legacy.id, revert_pending: null });
  });

  dbTest("can be cancelled, and no other action is allowed on it", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const legacy = await legacyRun(db, makeTicket());
    const refused = { name: "RunActionError", kind: "wrong_state", message: expect.stringContaining("read only") };

    await expect(eng.stopRun(legacy.id, legacy.state_seq)).rejects.toMatchObject(refused);
    await expect(eng.continueRun(legacy.id, legacy.state_seq)).rejects.toMatchObject(refused);
    await expect(eng.restartRun(legacy.id, legacy.state_seq)).rejects.toMatchObject(refused);
    await expect(eng.rerunRun(legacy.id, "implement", legacy.state_seq)).rejects.toMatchObject(refused);
    await expect(eng.rewindRun(legacy.id, "implement", legacy.state_seq)).rejects.toMatchObject(refused);
    const { run: cancelled } = await eng.cancelRun(legacy.id, legacy.state_seq);

    expect(cancelled).toMatchObject({ state: "CANCELLED", id: legacy.id });
  });

  dbTest("cannot be cancelled once it has ended", async () => {
    const { db } = await freshDb();
    const w = new DbTestWorld();
    const eng = new Engine(w.ctx(db));
    const done = await legacyRun(db, makeTicket(), "DONE");

    await expect(eng.cancelRun(done.id, done.state_seq)).rejects.toMatchObject({ kind: "wrong_state" });
  });
});
