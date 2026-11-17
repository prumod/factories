/**
 * One run through the whole pipeline, TRIAGE -> PLAN -> IMPLEMENT -> VERIFY -> OPEN_PR.
 *
 * The factory's own parts are real: the engine, the step handlers, the redaction, Postgres
 * and a git remote on disk. Only the outside services are fakes: GitHub, SuperPlane,
 * OpenSandbox and Claude Code. The factory process dies while OPEN_PR waits for CI, after
 * the PR exists and its link is posted. A new process then takes the run over from the
 * database. Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

import { GitHubIntake } from "../src/adapters/github.js";
import { NullNotifier } from "../src/adapters/notify.js";
import { load, type Config } from "../src/config.js";
import type { Clock, EngineCtx, StepCtx } from "../src/ctx.js";
import { PgDb, type Run } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { issueBranch } from "../src/gitops.js";
import { Redactor } from "../src/redact.js";
import { execute } from "../src/steps.js";
import { cannedAgent, FakeGitHub, FakeSuperPlane, LocalSandboxes, makeRemote, remoteSha, sh, tmp, walkFiles, writeIn, type AgentCall } from "./fakes.js";

type Dict = Record<string, any>;

const ADMIN_URL = process.env.FACTORY_TEST_DATABASE_URL;
if (!ADMIN_URL) {
  console.warn("full-run.test.ts: FACTORY_TEST_DATABASE_URL is not set; the full run is skipped (run test/with-postgres.sh).");
}
const dbTest = ADMIN_URL ? test : test.skip;

const GH_TOKEN = "ghp_" + "A1b2C3d4".repeat(5);
const OAUTH = "sk-ant-oat01-" + "Zz9".repeat(12);
const ISSUE = 7;
const TITLE = "Add subtraction";
const CI_OK = [{ name: "ci", status: "completed", conclusion: "success", html_url: "https://ci.example.test/1" }];

const saved: Dict = {};
beforeAll(() => {
  for (const k of ["FACTORY_GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) saved[k] = process.env[k];
  process.env.FACTORY_GITHUB_TOKEN = GH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = OAUTH;
  process.env.ANTHROPIC_API_KEY = "must-never-reach-a-sandbox";
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// ---- the database: a fresh one per test, dropped at the end ----

const opened: PgDb[] = [];
const created: string[] = [];

async function freshDb(): Promise<{ db: PgDb; url: string }> {
  const name = `factory_fr_${randomBytes(6).toString("hex")}`;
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
  for (const db of opened.splice(0)) await db.close().catch(() => undefined);
});

afterAll(async () => {
  if (!ADMIN_URL || created.length === 0) return;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  for (const name of created) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
});

// ---- the agent's work, as Claude Code would leave it in the sandbox ----

const TRIAGE = {
  skill: "triage",
  decision: "accept",
  summary: "clear",
  deliverable: `A subtract function; the key used in the check is ${GH_TOKEN}`,
  verification: "unit test",
};
const PLAN = { skill: "plan", summary: "Add subtract", steps: ["write it", "test it"], files: ["src/sub.js"], tests: ["test/index.test.js"], risk: "low" };

function implementOk(call: AgentCall): Dict {
  writeFileSync(join(call.root, "workspace/repo/src/sub.js"), "module.exports = (a, b) => a - b;\n");
  return { skill: "implement", status: "done", summary: "added subtract", commit_message: "Add subtract", notes: "" };
}

function verifyOk(call: AgentCall): Dict {
  const head = JSON.parse(readFileSync(join(call.root, "workspace/.factory/verify-context.json"), "utf-8")).head_sha;
  // The agent saw the token in its own run output; the factory redacts it before storing or publishing.
  writeIn(call.root, "workspace/.factory/evidence/notes.txt", `checked with ${GH_TOKEN}\n`);
  return {
    skill: "verify",
    verdict: "pass",
    tamper_check: "clean",
    commit_sha: head,
    summary: "looks right",
    checks: [{ name: "unit tests", result: "pass", detail: "1 passed" }],
    evidence: [{ kind: "log", path: ".factory/evidence/notes.txt" }],
  };
}

// ---- the outside world: the same services for the whole run, across the factory's restart ----

/** A clock whose sleeps only advance time, so the 1.5 s comment ordering and CI waits cost nothing. */
class FakeClock implements Clock {
  t = 1_000_000;
  slept: number[] = [];
  now(): number {
    return this.t;
  }
  async sleep(ms: number): Promise<void> {
    this.slept.push(ms);
    this.t += ms;
  }
}

/** SuperPlane records each dispatch; the factory's lines call back for them (deliver below). */
class RunSuperPlane extends FakeSuperPlane {
  pending: Array<[string, string]> = [];
  override async dispatch(orderId: string, state: string): Promise<void> {
    this.dispatched.push([orderId, state]);
    this.pending.push([orderId, state]);
  }
}

interface Outside {
  cfg: Config;
  gh: FakeGitHub;
  intake: GitHubIntake;
  sb: LocalSandboxes;
  sp: RunSuperPlane;
  clock: FakeClock;
  remote: string;
  dataDir: string;
  agentCalls: AgentCall[];
}

function outside(): Outside {
  const cfg = load();
  cfg.raw.test_command = "sh run-tests.sh";
  const { remote } = makeRemote();
  const repo = cfg.targetRepo;
  const trig = cfg.issueTriggers()[0]!;
  const login = trig.filter.assignees[0]!;
  const label = trig.filter.labels[0]!;
  const gh = new FakeGitHub(repo);
  gh.issue(ISSUE, {
    title: TITLE,
    labels: [label, "other"],
    assignees: [login],
    events: [
      { event: "labeled", label: { name: label } },
      { event: "assigned", assignee: { login }, actor: { type: "User", login: "alice" } },
    ],
  });
  const agentCalls: AgentCall[] = [];
  const agent = cannedAgent({ triage: () => TRIAGE, plan: () => PLAN, implement: implementOk, verify: verifyOk }, `token ${GH_TOKEN}`);
  const sb = new LocalSandboxes((call) => {
    agentCalls.push(call);
    return agent(call);
  });
  return {
    cfg,
    gh,
    intake: new GitHubIntake(gh, repo, [[trig.name, trig.filter.assignees, trig.filter.labels]]),
    sb,
    sp: new RunSuperPlane(),
    clock: new FakeClock(),
    remote,
    dataDir: tmp("factory-data-"),
    agentCalls,
  };
}

/** The factory process: the real engine, the real step executor, and its own database connection. */
function factory(db: PgDb, o: Outside): Engine<StepCtx> {
  const ctx: EngineCtx<StepCtx> = {
    cfg: o.cfg,
    db,
    intake: o.intake,
    notifier: new NullNotifier(),
    redactor: new Redactor(),
    superplane: o.sp,
    sandboxes: o.sb,
    gh: o.gh,
    dataDir: o.dataDir,
    gitRemote: () => o.remote,
    clock: o.clock,
    execute,
  };
  return new Engine<StepCtx>(ctx);
}

/** SuperPlane's lines start each dispatched step by calling back; the started steps run to their end. */
async function deliver(eng: Engine<StepCtx>, sp: RunSuperPlane): Promise<void> {
  for (const [wo, state] of sp.pending.splice(0)) await eng.startFromSuperplane(wo, state);
  await Promise.all([...eng.inflight]);
}

/** One scheduler tick with intake due, then the callbacks and the steps they start. */
async function cycle(eng: Engine<StepCtx>, sp: RunSuperPlane): Promise<void> {
  eng.lastIntake = 0;
  await eng.tick();
  await deliver(eng, sp);
}

async function runUntilDone(eng: Engine<StepCtx>, sp: RunSuperPlane, db: PgDb, ref: string, max = 30): Promise<Run> {
  for (let i = 0; i < max; i++) {
    const run = await db.runForIssue(ref);
    if (run?.state === "OPEN_PR" && run.pr?.done) return run;
    await cycle(eng, sp);
  }
  const run = await db.runForIssue(ref);
  throw new Error(`run for ${ref} is not done; it is in ${run?.state} (${JSON.stringify(run?.pr)})`);
}

describe("the whole run", () => {
  dbTest(
    "TRIAGE to OPEN_PR: one PR, each comment once, and redacted text, across a factory restart while OPEN_PR waits for CI",
    async () => {
      const o = outside();
      try {
        const ref = `${o.gh.repo}#${ISSUE}`;
        const branch = issueBranch(ISSUE, TITLE);
        const first = await freshDb();
        const db1 = first.db;

        // ---- phase A: the factory runs until OPEN_PR's first CI check, where the process dies ----
        let crashed = false;
        o.gh.workflowRuns = async () => {
          if (!crashed) {
            crashed = true;
            // The PR exists and its link is posted. From here the old process can record nothing.
            opened.splice(opened.indexOf(db1), 1);
            await db1.close();
          }
          return CI_OK;
        };
        const eng1 = factory(db1, o);
        for (let i = 0; i < 30 && !crashed; i++) await cycle(eng1, o.sp);
        expect(crashed).toBe(true);

        // ---- phase B: a new process on a new connection takes the run over ----
        const db = new PgDb({ connectionString: first.url });
        opened.push(db);
        await db.migrate();
        const died = (await db.runForIssue(ref))!;
        expect(died.state).toBe("OPEN_PR");
        expect(died.pr).toMatchObject({ done: false, ci: "pending" });
        expect(o.gh.pulls).toHaveLength(1);
        const eng2 = factory(db, o);
        await eng2.recover();
        expect((await db.stepsForRun(died.id)).filter((s) => s.state === "OPEN_PR").map((s) => s.status)).toEqual(["interrupted"]);

        const run = await runUntilDone(eng2, o.sp, db, ref);

        // ---- the run: the state history and the step rows ----
        expect(run.id).toBe(died.id);
        expect((await db.states(run.id)).map((s) => s.state)).toEqual(["RECEIVED", "TRIAGE", "PLAN", "IMPLEMENT", "VERIFY", "OPEN_PR"]);
        const steps = await db.stepsForRun(run.id);
        expect(steps.map((s) => `${s.state}:${s.status}`)).toEqual([
          "TRIAGE:succeeded",
          "PLAN:succeeded",
          "IMPLEMENT:succeeded",
          "VERIFY:succeeded",
          "OPEN_PR:interrupted",
          "OPEN_PR:succeeded",
        ]);
        expect(o.sp.orders).toEqual(["wo-1"]);
        expect(o.sp.dispatched.map(([, state]) => state)).toEqual(["TRIAGE", "PLAN", "IMPLEMENT", "VERIFY", "OPEN_PR", "OPEN_PR"]);
        expect(o.agentCalls.map((c) => c.skill)).toEqual(["triage", "plan", "implement", "verify"]);
        expect(await db.openRuns()).toEqual([]);

        // ---- the PR: created once, updated on the retry, labelled, and mirrored with the same number ----
        expect(o.gh.pulls).toHaveLength(1);
        const pr = o.gh.pulls[0]!;
        expect(pr).toMatchObject({ head: branch, base: o.cfg.baseBranch, title: `${TITLE} (factory #${ISSUE})`, labels: [o.cfg.issueTriggers()[0]!.filter.labels[0]] });
        expect(pr.body).toContain(`Closes #${ISSUE}.`);
        expect(pr.body).toContain("A human reviews and merges this PR.");
        expect(run.pr).toMatchObject({ number: pr.number, url: pr.html_url, branch, ci: "success", done: true });
        expect(run.head_sha).toBe(remoteSha(o.remote, `refs/heads/${branch}`));
        expect(steps.at(-1)!.outcome).toMatchObject({ pr_number: pr.number, pr_url: pr.html_url, ci: "success" });
        expect(o.gh.calls.filter((c) => c === `POST /repos/${o.gh.repo}/pulls`)).toHaveLength(1);
        expect(o.gh.calls.filter((c) => c.startsWith(`PATCH /repos/${o.gh.repo}/pulls/`))).toHaveLength(1);
        expect(o.sp.prs.map(([wo, repo, number]) => [wo, repo, number])).toEqual([
          ["wo-1", o.gh.repo, pr.number],
          ["wo-1", o.gh.repo, pr.number],
        ]);
        // The new PR is the only one that waits: a retry with a PR already open does not sleep before its link comment.
        expect(o.clock.slept).toEqual([1500]);

        // ---- the issue: every comment posted once, with its key ----
        expect(o.gh.comments).toHaveLength(2);
        expect(o.gh.calls.filter((c) => c === `POST /repos/${o.gh.repo}/issues/${ISSUE}/comments`)).toHaveLength(2);
        const markers = o.gh.markers(ISSUE);
        expect([...markers.keys()].sort()).toEqual([`${run.id}:deliverable:2`, `${run.id}:pr`].sort());
        for (const [key, count] of markers) expect([key, count]).toEqual([key, 1]);

        // ---- redaction: stored and posted text never carries the token; the redacted form does ----
        const postedText = [...o.gh.comments.map((c) => c.body), pr.title, pr.body].join("\n");
        expect(postedText).not.toContain(GH_TOKEN);
        expect(postedText).toContain("[REDACTED]");
        const stored = JSON.stringify([await db.getRun(run.id), steps, await db.states(run.id)]);
        expect(stored).not.toContain(GH_TOKEN);
        expect(stored).not.toContain(OAUTH);
        const triageTranscript = readFileSync(steps.find((s) => s.state === "TRIAGE")!.transcripts![0]!, "utf-8");
        expect(triageTranscript).toContain("[REDACTED]");
        expect(triageTranscript).not.toContain(GH_TOKEN);
        const evidenceBranch = `${branch}-evidence`;
        expect(sh(o.remote, `git show refs/heads/${evidenceBranch}:notes.txt`)).toBe("checked with [REDACTED]");

        // ---- the sandboxes: the token never reached one; Claude ran on the OAuth token alone; each was destroyed ----
        const claude = o.sb.commands.filter((c) => c.command.startsWith("unset ANTHROPIC_API_KEY;"));
        expect(claude).toHaveLength(4);
        for (const c of claude) {
          expect(c.opts.envs).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: OAUTH });
          expect(c.opts.envs).not.toHaveProperty("ANTHROPIC_API_KEY");
        }
        for (const c of o.sb.commands) {
          expect(c.command).not.toContain(GH_TOKEN);
          expect(JSON.stringify(c.opts.envs ?? {})).not.toContain(GH_TOKEN);
        }
        for (const c of o.sb.created) expect(JSON.stringify(c)).not.toContain(GH_TOKEN);
        for (const root of o.sb.roots.values()) {
          for (const f of walkFiles(root)) {
            if (f.includes("/workspace/.factory/")) continue; // the agent's own output, not the factory's
            expect(readFileSync(f).includes(GH_TOKEN), f).toBe(false);
          }
        }
        expect(o.sb.created).toHaveLength(4);
        expect([...o.sb.deleted].sort()).toEqual([...o.sb.roots.keys()].sort());

        // ---- the git remote: the run branch is the verified head; the evidence branch sits beside it ----
        expect(remoteSha(o.remote, `refs/heads/${evidenceBranch}`)).not.toBeNull();
        expect(existsSync(join(o.dataDir, "runs", run.id, "repo"))).toBe(true);

        // ---- one more tick after the run is done changes nothing ----
        await cycle(eng2, o.sp);
        expect(o.gh.pulls).toHaveLength(1);
        expect(o.gh.comments).toHaveLength(2);
        expect((await db.stepsForRun(run.id)).map((s) => `${s.state}:${s.status}`)).toEqual(steps.map((s) => `${s.state}:${s.status}`));
      } finally {
        o.sb.cleanup();
      }
    },
    60_000,
  );
});
