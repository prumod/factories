/**
 * TEMPORARY. Checks that the factory supports the flow of warp-factory-examples example 12
 * (https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/12-github-assigned-issue).
 * Delete this file once the behavior it checks is covered by the permanent tests.
 *
 * Seam: the real engine, step handlers and Postgres; GitHub, SuperPlane, OpenSandbox and
 * Claude Code are fakes (as in full-run.test.ts). Needs FACTORY_TEST_DATABASE_URL.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

import { GitHubIntake } from "../src/adapters/github.js";
import { NullNotifier } from "../src/adapters/notify.js";
import { load, type Config } from "../src/config.js";
import type { Clock, EngineCtx, StepCtx } from "../src/ctx.js";
import { PgDb } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { issueBranch } from "../src/gitops.js";
import { Redactor } from "../src/redact.js";
import { execute } from "../src/steps.js";
import { cannedAgent, FakeGitHub, FakeSuperPlane, LocalSandboxes, makeRemote, remoteSha, tmp, type AgentCall } from "./fakes.js";

type Dict = Record<string, any>;

const ADMIN_URL = process.env.FACTORY_TEST_DATABASE_URL;
const dbTest = ADMIN_URL ? test : test.skip;

const saved: Dict = {};
beforeAll(() => {
  for (const k of ["FACTORY_GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) saved[k] = process.env[k];
  process.env.FACTORY_GITHUB_TOKEN = "ghp_test";
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-test";
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const opened: PgDb[] = [];
const created: string[] = [];
async function freshDb(): Promise<PgDb> {
  const name = `factory_ex_${randomBytes(6).toString("hex")}`;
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
  return db;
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

const ISSUE = 12;
const TITLE = "Add subtraction";
const OUT_OF_SCOPE = "Scope check failed: the issue asks a question, not for a change. Rewrite it as a change to make.";

const ACCEPT = { skill: "triage", decision: "accept", summary: "clear", deliverable: "A subtract function", verification: "unit test" };
const REJECT = { skill: "triage", decision: "reject", summary: "out of scope", reason: OUT_OF_SCOPE };
const PLAN = { skill: "plan", summary: "Add subtract", steps: ["write it"], files: ["src/sub.js"], tests: ["test/index.test.js"], risk: "low" };

function implement(call: AgentCall): Dict {
  writeFileSync(join(call.root, "workspace/repo/src/sub.js"), "module.exports = (a, b) => a - b;\n");
  return { skill: "implement", status: "done", summary: "added subtract", commit_message: "Add subtract", notes: "" };
}
function verify(call: AgentCall): Dict {
  const head = JSON.parse(readFileSync(join(call.root, "workspace/.factory/verify-context.json"), "utf-8")).head_sha;
  return { skill: "verify", verdict: "pass", tamper_check: "clean", commit_sha: head, summary: "ok", checks: [{ name: "unit tests", result: "pass", detail: "1 passed" }], evidence: [] };
}

class FakeClock implements Clock {
  t = 1_000_000;
  now(): number {
    return this.t;
  }
  async sleep(ms: number): Promise<void> {
    this.t += ms;
  }
}
class RunSuperPlane extends FakeSuperPlane {
  pending: Array<[string, string]> = [];
  override async dispatch(orderId: string, state: string): Promise<void> {
    this.dispatched.push([orderId, state]);
    this.pending.push([orderId, state]);
  }
}

interface World {
  cfg: Config;
  gh: FakeGitHub;
  sb: LocalSandboxes;
  sp: RunSuperPlane;
  remote: string;
  login: string;
  label: string;
  triage: Dict[];
  eng: Engine<StepCtx>;
  db: PgDb;
}

/** The factory with this repo's definition, an empty issue list, and triage results used in order. */
async function world(triage: Dict[]): Promise<World> {
  const cfg = load();
  cfg.raw.test_command = "sh run-tests.sh";
  const { remote } = makeRemote();
  const trig = cfg.issueTriggers()[0]!;
  const gh = new FakeGitHub(cfg.targetRepo);
  const agent = cannedAgent({ triage: () => triage.shift()!, plan: () => PLAN, implement, verify });
  const sb = new LocalSandboxes(agent);
  const sp = new RunSuperPlane();
  const db = await freshDb();
  const ctx: EngineCtx<StepCtx> = {
    cfg,
    db,
    intake: new GitHubIntake(gh, gh.repo, [[trig.name, trig.filter.assignees, trig.filter.labels]]),
    notifier: new NullNotifier(),
    redactor: new Redactor(),
    superplane: sp,
    sandboxes: sb,
    gh,
    dataDir: tmp("factory-data-"),
    gitRemote: () => remote,
    clock: new FakeClock(),
    execute,
  };
  return { cfg, gh, sb, sp, remote, login: trig.filter.assignees[0]!, label: trig.filter.labels[0]!, triage, eng: new Engine<StepCtx>(ctx), db };
}

async function cycles(w: World, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    w.eng.lastIntake = 0;
    await w.eng.tick();
    for (const [wo, state] of w.sp.pending.splice(0)) await w.eng.startFromSuperplane(wo, state);
    await Promise.all([...w.eng.inflight]);
  }
}

const by = (login: string) => ({ actor: { type: "User", login } });
const at = () => ({ created_at: new Date().toISOString() });

function factoryComments(w: World): string[] {
  return w.gh.comments.filter((c) => c.issue === ISSUE).map((c) => c.body);
}

describe("example 12: a maintainer assigns a labeled issue to the factory", () => {
  dbTest("an in-scope issue: the restatement comes first, then a labeled PR that closes the issue, then its link", async () => {
    const w = await world([ACCEPT]);
    try {
      w.gh.issue(ISSUE, {
        title: TITLE,
        labels: [w.label],
        assignees: [w.login],
        events: [
          { event: "labeled", label: { name: w.label }, ...at() },
          { event: "assigned", assignee: { login: w.login }, ...by("maintainer"), ...at() },
        ],
      });
      await cycles(w, 15);

      const comments = factoryComments(w);
      expect(comments).toHaveLength(2);
      expect(comments[0]).toContain("A subtract function");
      expect(w.gh.pulls).toHaveLength(1);
      const pr = w.gh.pulls[0]!;
      expect(pr.head).toBe(issueBranch(ISSUE, TITLE));
      expect(pr.head).toMatch(/^factory\/issue-12-/);
      expect(pr.labels).toEqual([w.label]);
      expect(pr.body).toContain(`Closes #${ISSUE}.`);
      expect(comments[1]).toContain(pr.html_url);
    } finally {
      w.sb.cleanup();
    }
  }, 60_000);

  dbTest("an unmatched assignment starts no run and posts nothing", async () => {
    const w = await world([]);
    try {
      // No routing label at assignment time; then an assignment by a bot after labeling.
      w.gh.issue(ISSUE, {
        title: TITLE,
        labels: [w.label],
        assignees: [w.login],
        events: [
          { event: "assigned", assignee: { login: w.login }, ...by("maintainer"), ...at() },
          { event: "labeled", label: { name: w.label }, ...at() },
          { event: "assigned", assignee: { login: w.login }, actor: { type: "Bot", login: "bot" }, ...at() },
        ],
      });
      await cycles(w, 3);

      expect(await w.db.runForIssue(`${w.gh.repo}#${ISSUE}`)).toBeNull();
      expect(factoryComments(w)).toEqual([]);
    } finally {
      w.sb.cleanup();
    }
  }, 60_000);

  dbTest("an out-of-scope issue: one comment that names the failed check, the issue stays open, no branch", async () => {
    const w = await world([REJECT]);
    try {
      w.gh.issue(ISSUE, {
        title: TITLE,
        labels: [w.label],
        assignees: [w.login],
        events: [
          { event: "labeled", label: { name: w.label }, ...at() },
          { event: "assigned", assignee: { login: w.login }, ...by("maintainer"), ...at() },
        ],
      });
      await cycles(w, 5);

      const comments = factoryComments(w);
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain(OUT_OF_SCOPE);
      expect(w.gh.issues.get(ISSUE)!.state).toBe("open");
      expect(remoteSha(w.remote, `refs/heads/${issueBranch(ISSUE, TITLE)}`)).toBeNull();
      expect(w.gh.pulls).toEqual([]);
    } finally {
      w.sb.cleanup();
    }
  }, 60_000);

  dbTest("retry: after an out-of-scope comment, editing the issue and reassigning the factory starts a new run that opens a PR", async () => {
    const w = await world([REJECT, ACCEPT]);
    try {
      const issue = w.gh.issue(ISSUE, {
        title: TITLE,
        labels: [w.label],
        assignees: [w.login],
        events: [
          { event: "labeled", label: { name: w.label }, ...at() },
          { event: "assigned", assignee: { login: w.login }, ...by("maintainer"), ...at() },
        ],
      });
      await cycles(w, 5);
      expect(factoryComments(w)).toHaveLength(1);

      // Nothing changes while the issue only stays assigned.
      await cycles(w, 2);
      expect(factoryComments(w)).toHaveLength(1);

      // The maintainer edits the issue, unassigns and reassigns the factory.
      await new Promise((r) => setTimeout(r, 5));
      issue.body = "Add a subtract(a, b) function.";
      issue.events.push(
        { event: "unassigned", assignee: { login: w.login }, ...by("maintainer"), ...at() },
        { event: "assigned", assignee: { login: w.login }, ...by("maintainer"), ...at() },
      );
      await cycles(w, 15);

      expect(w.gh.pulls).toHaveLength(1);
      expect(w.gh.pulls[0]!.body).toContain(`Closes #${ISSUE}.`);
      expect(factoryComments(w)).toHaveLength(3);
    } finally {
      w.sb.cleanup();
    }
  }, 60_000);
});
