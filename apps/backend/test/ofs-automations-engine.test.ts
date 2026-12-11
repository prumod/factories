/**
 * Warp's automation syntax in a 0.1 definition (issue #329), at the engine: the real engine, step handlers, Postgres and a
 * git remote on disk, with the automations loaded from a definition on disk. Only GitHub, OpenSandbox and Claude Code are
 * fakes. Each test ticks the engine and reads the run records, so it proves what an operator sees: one run per matching
 * event or firing however often the engine ticks, none for an event a filter rules out, and the Stage a run starts at.
 * Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";

import { automationIntake } from "../src/adapters/automations.js";
import { NullNotifier } from "../src/adapters/notify.js";
import { load } from "../src/config.js";
import type { Clock, EngineCtx, StepCtx } from "../src/ctx.js";
import type { PgDb } from "../src/db.js";
import type { Run } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { createPushBroker } from "../src/push-broker.js";
import { Redactor } from "../src/redact.js";
import { execute } from "../src/steps.js";
import { cannedAgent, FakeGitHub, makeRemote, tmp } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import type { AgentCall } from "./fakes/local-sandboxes.js";
import { flatOfs, writeOfsFile } from "./ofs-definition.js";
import { REDACTION } from "./helpers.js";
import { GH_TOKEN, usePostgres } from "./step-harness.js";
import type { Dict } from "./step-harness.js";

vi.setConfig({ testTimeout: 30_000 });

const { dbTest, freshDb } = usePostgres("ofs-automations-engine.test.ts");

const REPO = "example/api";
const NOON = new Date("2026-11-25T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOON.getTime() - minutes * 60_000);

const person = (login: string) => ({ type: "User", login });
const labeled = (name: string, at: string) => ({
  event: "labeled",
  label: { name },
  actor: person("alice"),
  created_at: at,
});
const assigned = (login: string, at: string) => ({
  event: "assigned",
  assignee: { login },
  actor: person("alice"),
  created_at: at,
});

class FakeClock implements Clock {
  t = 1_000_000;
  now(): number {
    return this.t;
  }
  async sleep(ms: number): Promise<void> {
    this.t += ms;
  }
}

function implementOk(call: AgentCall): Dict {
  writeFileSync(join(call.root, "workspace/repo/src/sub.js"), "module.exports = (a, b) => a - b;\n");
  return {
    skill: "implement",
    status: "done",
    summary: "added subtract",
    commit_message: "Add subtract",
    notes: "",
    route: "verify",
  };
}

function verdict(call: AgentCall): Dict {
  const head = JSON.parse(readFileSync(join(call.root, "workspace/.factory/verify-context.json"), "utf8")).head_sha;
  return {
    skill: "verify",
    verdict: "pass",
    tamper_check: "clean",
    commit_sha: head,
    summary: "looks right",
    checks: [{ name: "unit tests", result: "pass", detail: "1 passed" }],
    evidence: [],
    route: "end",
  };
}

interface World {
  gh: FakeGitHub;
  /** The time the schedule and the comment lookback see. */
  time: Date;
  engine: (db: PgDb) => Engine<StepCtx>;
}

/** A flat 0.1 definition whose automations are `automations` (front matter by name), served by the engine over a fake GitHub. */
function world(automations: Record<string, string>): World {
  const root = flatOfs();
  for (const [name, front] of Object.entries(automations)) {
    writeOfsFile(root, `automations/${name}/automation.md`, `---\n${front}---\nSTART-${name}.\n`);
  }
  const cfg = load(root);
  cfg.raw.test_command = "sh run-tests.sh";
  const { remote } = makeRemote();
  const gh = new FakeGitHub(cfg.targetRepo);
  const agent = cannedAgent({ implement: implementOk, verify: verdict }, `token ${GH_TOKEN}`);
  const sandboxes = new LocalSandboxes((call) => agent(call));
  const w: World = {
    gh,
    time: NOON,
    engine: (db) => {
      const githubToken = async () => GH_TOKEN;
      const dataDir = tmp("factory-data-");
      const ctx: EngineCtx<StepCtx> = {
        cfg,
        db,
        intake: automationIntake(cfg, gh, { now: () => w.time }),
        notifier: new NullNotifier(),
        redactor: new Redactor(REDACTION),
        sandboxes,
        pushBroker: createPushBroker({ db, cfg, githubToken, dataDir, gitRemote: () => remote }),
        gh,
        githubToken,
        dataDir,
        gitRemote: () => remote,
        clock: new FakeClock(),
        execute,
      };
      return new Engine<StepCtx>(ctx);
    },
  };
  return w;
}

async function tick(engine: Engine<StepCtx>, times = 1): Promise<void> {
  for (let i = 0; i < times; i++) {
    engine.lastIntake = 0;
    await engine.tick();
    await Promise.all(engine.inflight);
  }
}

const github = (event: string, filter: string) =>
  `triggers:\n  - provider: github\n    event: ${event}\n    filter: ${filter}\n`;
const schedule = (cron: string, extra = "") =>
  `triggers:\n  - provider: schedule\n    event: cron_fired\n    schedule: {cron: '${cron}'}\n${extra}`;

/** The (automation, issue ref) of every run the engine recorded, oldest first. */
async function runsOf(db: PgDb): Promise<Array<[string | null, string]>> {
  const runs: Array<Run> = (await db.listRuns()).reverse();
  return runs.map((run) => [run.automation, run.issue_ref]);
}

const firstStates = async (db: PgDb, run: Run): Promise<Array<string>> =>
  (await db.states(run.id)).slice(0, 2).map((state) => state.state);

describe("a matching event starts one run, however often the engine ticks", () => {
  const events = [labeled("go", "2026-11-25T10:00:00Z")];

  dbTest.each([
    ["a plain list", "{repos: [example/api], labels: [go]}", [1, 2]],
    ["in", "{repos: {in: [example/api]}, labels: {in: [go]}}", [1, 2]],
    ["in with not_in", "{repos: [example/api], labels: {in: [go], not_in: [blocked]}}", [1]],
  ])("%s starts a run for each issue it matches, once", async (_form, filter, started) => {
    const w = world({ auto: github("issue_labeled", filter) });
    w.gh.issue(1, { labels: ["go"], events });
    w.gh.issue(2, { labels: ["go", "blocked"], events });
    const { db } = await freshDb();
    await tick(w.engine(db), 4);
    expect(await runsOf(db)).toEqual(started.map((number) => ["auto", `${REPO}#${number}`]));
  });

  dbTest("an exclusion-only filter starts a run for each open issue it does not rule out", async () => {
    const w = world({ auto: github("issue_labeled", "{repos: [example/api], labels: {not_in: [blocked]}}") });
    w.gh.issue(1, { labels: ["urgent"], events: [labeled("urgent", "2026-11-25T10:00:00Z")] });
    w.gh.issue(2, { labels: ["urgent", "blocked"], events: [labeled("urgent", "2026-11-25T10:00:00Z")] });
    const { db } = await freshDb();
    await tick(w.engine(db), 3);
    expect(await runsOf(db)).toEqual([["auto", `${REPO}#1`]]);
  });

  dbTest("issue_assigned with repos and labels and no assignee filter starts a run", async () => {
    const w = world({ auto: github("issue_assigned", "{repos: [example/api], labels: [factory-ready]}") });
    w.gh.issue(1, {
      labels: ["factory-ready"],
      assignees: ["anyone"],
      events: [labeled("factory-ready", "2026-11-25T09:00:00Z"), assigned("anyone", "2026-11-25T09:01:00Z")],
    });
    const { db } = await freshDb();
    await tick(w.engine(db), 3);
    expect(await runsOf(db)).toEqual([["auto", `${REPO}#1`]]);
  });

  dbTest("issue_commented and pull_request_commented each start a run for their own kind of issue", async () => {
    const w = world({
      onissue: github("issue_commented", "{repos: [example/api]}"),
      onpull: github("pull_request_commented", "{repos: [example/api]}"),
    });
    w.gh.issue(1);
    w.gh.issue(2, { pull_request: true });
    w.gh.comment(1, "please look", { at: minutesAgo(5) });
    w.gh.comment(2, "please look", { at: minutesAgo(5) });
    const { db } = await freshDb();
    await tick(w.engine(db), 3);
    expect(await runsOf(db)).toEqual([
      ["onissue", `${REPO}#1`],
      ["onpull", `${REPO}#2`],
    ]);
  });

  dbTest("a comment from an excluded author in another case starts no run", async () => {
    const w = world({ auto: github("issue_commented", "{repos: [example/api], authors: {not_in: [alice]}}") });
    w.gh.issue(1);
    w.gh.issue(2);
    w.gh.comment(1, "excluded", { login: "Alice", at: minutesAgo(5) });
    w.gh.comment(2, "fine", { login: "bob", at: minutesAgo(5) });
    const { db } = await freshDb();
    await tick(w.engine(db), 3);
    expect(await runsOf(db)).toEqual([["auto", `${REPO}#2`]]);
  });
});

describe("a schedule starts one run per firing", () => {
  dbTest.each([
    ["@daily", "2026-11-25T00:01:00Z", "2026-11-26T00:02:00Z", ["20261125T0000Z", "20261126T0000Z"]],
    ["30 9 * * *", "2026-11-25T09:31:00Z", "2026-11-26T09:32:00Z", ["20261125T0930Z", "20261126T0930Z"]],
    ["@every 6h", "2026-11-25T06:01:00Z", "2026-11-25T12:02:00Z", ["20261125T0600Z", "20261125T1200Z"]],
  ])(
    "%s: repeated ticks inside a firing's window start one run, and the next firing starts another",
    async (cron, first, second, minutes) => {
      const w = world({ nightly: schedule(cron) });
      const { db } = await freshDb();
      const engine = w.engine(db);
      w.time = new Date(first);
      await tick(engine, 3);
      expect(await runsOf(db)).toEqual([["nightly", `schedule:nightly:${minutes[0]}`]]);
      w.time = new Date(second);
      await tick(engine, 3);
      expect(await runsOf(db)).toEqual(minutes.map((minute) => ["nightly", `schedule:nightly:${minute}`]));
    },
  );

  dbTest("a firing's run survives a restart of the engine without starting again", async () => {
    const w = world({ nightly: schedule("@daily") });
    const { db } = await freshDb();
    w.time = new Date("2026-11-25T00:01:00Z");
    await tick(w.engine(db), 2);
    await tick(w.engine(db), 2);
    expect(await runsOf(db)).toEqual([["nightly", "schedule:nightly:20261125T0000Z"]]);
  });
});

describe("an automation's runs start at its stage", () => {
  dbTest("a run of an automation with a stage starts there, and another at the Blueprint's start", async () => {
    const w = world({
      review: `stage: verify\n${github("issue_commented", "{repos: [example/api]}")}`,
      work: github("issue_labeled", "{repos: [example/api], labels: [go]}"),
    });
    w.gh.issue(1);
    w.gh.comment(1, "check it", { at: minutesAgo(5) });
    w.gh.issue(2, { labels: ["go"], events: [labeled("go", "2026-11-25T10:00:00Z")] });
    const { db } = await freshDb();
    await tick(w.engine(db), 6);
    const [review, work] = await Promise.all([db.runForIssue(`${REPO}#1`), db.runForIssue(`${REPO}#2`)]);
    expect([review?.automation, work?.automation]).toEqual(["review", "work"]);
    expect([await firstStates(db, review!), await firstStates(db, work!)]).toEqual([
      ["RECEIVED", "verify"],
      ["RECEIVED", "implement"],
    ]);
    expect(await runsOf(db)).toHaveLength(2);
  });
});
