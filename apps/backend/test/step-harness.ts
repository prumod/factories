/**
 * The shared harness for the step-handler tests (src/steps.ts) and the restart-takeover scenario:
 * a real local git remote, a real Redactor and real definition, and fakes for OpenSandbox
 * (commands run in a local directory), Claude Code, and GitHub. Importing it sets the Claude
 * credentials in the environment for the file's tests and loads the definition.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";

import { GitHubIntake } from "../src/adapters/github.js";
import { NullNotifier } from "../src/adapters/notify.js";
import { assignmentFor, RECORD_ROLE } from "../src/blueprint.js";
import { load } from "../src/config.js";
import type { Config } from "../src/config.js";
import type { Clock, StepCtx } from "../src/ctx.js";
import { createPushBroker } from "../src/push-broker.js";
import { PgDb } from "../src/db.js";
import type { Run, Step } from "../src/db.js";
import { runBranch } from "../src/gitops.js";
import { Redactor } from "../src/redact.js";
import { cannedAgent, FakeGitHub, makeRemote, MemDb, tmp, walkFiles, writeIn } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import type { AgentCall } from "./fakes/local-sandboxes.js";
import { REDACTION } from "./helpers.js";
import { ENGINE_DEF } from "./engine-definition.js";

export type Dict = Record<string, any>;

export const GH_TOKEN = "ghp_" + "A1b2C3d4".repeat(5);
export const OAUTH = "sk-ant-oat01-" + "Zz9".repeat(12);
const saved: Dict = {};

beforeAll(() => {
  for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) saved[k] = process.env[k];
  process.env.CLAUDE_CODE_OAUTH_TOKEN = OAUTH;
  process.env.ANTHROPIC_API_KEY = "must-never-reach-a-sandbox";
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

export let CFG: Config;
beforeAll(() => {
  CFG = load(ENGINE_DEF, undefined, { repo: "prumod/factory-test", path: ".prumod-factory", sha: "a".repeat(40) });
});

export function fakeClock(): Clock & { slept: Array<number>; t: number } {
  const c = {
    t: 1_000_000,
    slept: [] as Array<number>,
    now: () => c.t,
    sleep: async (ms: number) => {
      c.slept.push(ms);
      c.t += ms;
    },
  };
  return c;
}

export const TRIAGE_OK = {
  skill: "triage",
  decision: "accept",
  summary: "clear",
  deliverable: "A subtract function",
  verification: "unit test",
};
export const PLAN_OK = {
  skill: "plan",
  summary: "Add subtract",
  steps: ["write it", "test it"],
  files: ["src/index.js"],
  tests: ["test/index.test.js"],
  risk: "low",
};

export function verifyResult(call: AgentCall, over: Dict = {}): Dict {
  const ctxFile = JSON.parse(readFileSync(join(call.root, "workspace/.factory/verify-context.json"), "utf8"));
  writeIn(call.root, "workspace/.factory/evidence/notes.txt", `checked with ${GH_TOKEN}\n`);
  writeIn(call.root, "workspace/.factory/evidence/shot.png", "\u0089PNG raw " + GH_TOKEN);
  return {
    skill: "verify",
    verdict: "pass",
    tamper_check: "clean",
    commit_sha: ctxFile.head_sha,
    summary: "looks right",
    checks: [{ name: "unit | tests", result: "pass", detail: "1 | 1 passed" }],
    evidence: [
      { kind: "log", path: ".factory/evidence/notes.txt" },
      { kind: "screenshot", path: ".factory/evidence/shot.png" },
    ],
    ...over,
  };
}

export function implementResult(
  call: AgentCall,
  edit: (repo: string) => void = (repo) =>
    writeFileSync(join(repo, "src/sub.js"), "module.exports = (a, b) => a - b;\n"),
): Dict {
  edit(join(call.root, "workspace/repo"));
  return { skill: "implement", status: "done", summary: "added subtract", commit_message: "Add subtract", notes: "" };
}

export interface World {
  ctx: StepCtx;
  mem: MemDb;
  gh: FakeGitHub;
  sb: LocalSandboxes;
  clock: ReturnType<typeof fakeClock>;
  remote: string;
  base: string;
  run: Run;
  branch: string;
  agentCalls: Array<AgentCall>;
  results: Record<string, (call: AgentCall) => Dict>;
}

export async function world(state = "triage", runOver: Partial<Run> = {}, cfg = CFG): Promise<World> {
  cfg.raw.test_command = "sh run-tests.sh";
  const { remote, base } = makeRemote();
  const repo = cfg.targetRepo;
  const trig = cfg.automations.size === 0 ? undefined : cfg.issueTriggers()[0];
  const gh = new FakeGitHub(repo);
  gh.issue(7, { title: "Add subtraction", labels: trig ? [trig.filter.labels[0], "other"] : ["other"] });
  const intake = new GitHubIntake(
    gh,
    repo,
    trig
      ? [
          {
            name: trig.name,
            event: "issue_assigned",
            assignees: trig.filter.assignees,
            labels: trig.filter.labels,
            authors: [],
          },
        ]
      : [],
  );
  const mem = new MemDb();
  const ticket = await intake.get(`${repo}#7`);
  const run = mem.addRun({ id: "run-1", ticket, state, automation: trig?.name ?? null, ...runOver });
  const agentCalls: Array<AgentCall> = [];
  const results: Record<string, (call: AgentCall) => Dict> = {
    triage: () => TRIAGE_OK,
    plan: () => PLAN_OK,
    implement: (c) => implementResult(c),
    verify: (c) => verifyResult(c),
  };
  const agent = cannedAgent(results, `token ${GH_TOKEN}`);
  const sb = new LocalSandboxes((call) => {
    agentCalls.push(call);
    return agent(call);
  });
  const clock = fakeClock();
  const db = mem.asDb();
  const githubToken = async () => GH_TOKEN;
  const dataDir = tmp("factory-data-");
  const gitRemote = () => remote;
  const ctx: StepCtx = {
    cfg,
    db,
    intake,
    notifier: new NullNotifier(),
    redactor: new Redactor(REDACTION),
    sandboxes: sb,
    pushBroker: createPushBroker({ db, cfg, githubToken, dataDir, gitRemote }),
    gh,
    githubToken,
    dataDir,
    gitRemote,
    clock,
  };
  return {
    ctx,
    mem,
    gh,
    sb,
    clock,
    remote,
    base,
    run,
    branch: runBranch(7, "Add subtraction", "run-1"),
    agentCalls,
    results,
  };
}

/** The role the engine records for a step in `state` (OPEN_PR and states with no stage run no agent). */
export function roleFor(cfg: Config, state: string): string | null {
  if (state === "OPEN_PR") return null;
  try {
    return RECORD_ROLE[assignmentFor(cfg, state).kind];
  } catch {
    return null;
  }
}

/** A step of the run's current state, with the role the engine records for it. */
export function stepFor(w: World, over: Partial<Step> = {}): Step {
  const run = w.mem.runs.get(w.run.id)!;
  return w.mem.addStep(run, { role: roleFor(w.ctx.cfg, over.state ?? run.state), ...over });
}

/** Move the run to a state, as the engine's move would. */
export function moveRun(w: World, state: string, fields: Partial<Run> = {}): Run {
  const r = w.mem.runs.get(w.run.id)!;
  Object.assign(r, { state, state_seq: r.state_seq + 1, ...fields });
  return structuredClone(r);
}

/** Every text file the sandboxes saw, and every command and env, must be free of the GitHub token. */
export function expectNoGitHubToken(w: World): void {
  for (const c of w.sb.commands) {
    expect(c.command).not.toContain(GH_TOKEN);
    expect(JSON.stringify(c.opts.envs ?? {})).not.toContain(GH_TOKEN);
    expect(c.opts.envs ?? {}).not.toHaveProperty("FACTORY_GITHUB_TOKEN");
    expect(c.opts.envs ?? {}).not.toHaveProperty("ANTHROPIC_API_KEY");
  }
  for (const c of w.sb.created) expect(JSON.stringify(c)).not.toContain(GH_TOKEN);
  for (const root of w.sb.roots.values()) {
    for (const f of walkFiles(root)) {
      if (f.includes("/workspace/.factory/") && !f.endsWith(".json")) continue; // the fake agent's own output
      expect(readFileSync(f).includes(GH_TOKEN), f).toBe(false);
    }
  }
}

// ---- Postgres: a fresh database per test, dropped at the end ----

export interface Postgres {
  dbTest: typeof test.skip;
  freshDb: () => Promise<{ db: PgDb; url: string }>;
  opened: Array<PgDb>;
}

/**
 * Registers the file's Postgres hooks and returns `dbTest` (a `test` that is skipped without
 * FACTORY_TEST_DATABASE_URL, see test/with-postgres.sh), `freshDb` (a new, migrated database,
 * dropped after each test) and `opened` (the connections closed after each test).
 */
export function usePostgres(file: string): Postgres {
  const ADMIN_URL = process.env.FACTORY_TEST_DATABASE_URL;
  if (!ADMIN_URL) {
    console.warn(
      `${file}: FACTORY_TEST_DATABASE_URL is not set; the Postgres tests are skipped (run test/with-postgres.sh).`,
    );
  }
  const dbTest: typeof test.skip = ADMIN_URL ? test : test.skip;

  const opened: Array<PgDb> = [];
  const created: Array<string> = [];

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

    if (!ADMIN_URL || created.length === 0) return;
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    try {
      for (const name of created.splice(0)) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  return { dbTest, freshDb, opened };
}
