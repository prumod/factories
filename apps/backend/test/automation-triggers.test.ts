/**
 * Automation triggers (issue #152): GitHub `issue_assigned`, `issue_labeled`, `issue_comment` and `pr_comment`, and
 * `schedule` (cron). Two layers:
 *
 * - The GitHub intake against the fake GitHub: which events match their filters and which are ignored.
 * - The engine, as an operator sees it: the real engine, step handlers, Postgres and a git remote on disk, with an
 *   automation loaded from a definition. Only GitHub, OpenSandbox and Claude Code are fakes. The tests prove that each
 *   trigger starts a run at its entry Stage with its instruction, that events that miss a filter start nothing, and
 *   that a scheduled firing starts one run however often the engine ticks or restarts.
 * The engine layer needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); it is skipped without it.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { automationIntake } from "../src/adapters/automations.js";
import { GitHubIntake } from "../src/adapters/github.js";
import type { EventTrigger } from "../src/adapters/github.js";
import type { IntakeAdapter } from "../src/adapters/intake.js";
import { NullNotifier } from "../src/adapters/notify.js";
import { load } from "../src/config.js";
import type { Config } from "../src/config.js";
import type { Clock, EngineCtx, StepCtx } from "../src/ctx.js";
import type { PgDb } from "../src/db.js";
import type { Run } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { runBranch } from "../src/gitops.js";
import { createPushBroker } from "../src/push-broker.js";
import { Redactor } from "../src/redact.js";
import { execute } from "../src/steps.js";
import { cannedAgent, FakeGitHub, makeRemote, remoteSha, tmp } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import type { AgentCall } from "./fakes/local-sandboxes.js";
import { variant } from "./engine-definition.js";
import { REDACTION, write } from "./helpers.js";
import { GH_TOKEN, usePostgres } from "./step-harness.js";
import type { Dict } from "./step-harness.js";

vi.setConfig({ testTimeout: 30_000 });

const { dbTest, freshDb } = usePostgres("automation-triggers.test.ts");

const REPO = "acme/api";
const NOW = new Date("2026-11-25T12:00:00Z");
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);

// ---- the GitHub intake against the fake GitHub ----

const person = (login: string) => ({ type: "User", login });
const bot = { type: "Bot", login: "some-app[bot]" };
const labeled = (name: string, actor: Dict, at: string) => ({
  event: "labeled",
  label: { name },
  actor,
  created_at: at,
});

function event(over: Partial<EventTrigger> & Pick<EventTrigger, "event">): EventTrigger {
  return { name: "auto", assignees: [], labels: [], authors: [], ...over };
}

function intake(gh: FakeGitHub, ...events: Array<EventTrigger>): GitHubIntake {
  return new GitHubIntake(gh, REPO, events, { now: () => NOW });
}

/** The (automation, issue number) pairs a poll found. */
async function found(i: IntakeAdapter): Promise<Array<[string, number]>> {
  return (await i.poll()).map(([name, t]) => [name, t.number]);
}

describe("issue_labeled", () => {
  const trigger = event({ event: "issue_labeled", labels: ["go"] });

  test("matches an open issue a person labeled, and carries the time of that labeling", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go"], events: [labeled("go", person("alice"), "2026-11-25T11:00:00Z")] });
    const [name, ticket] = (await intake(gh, trigger).poll())[0]!;
    expect([name, ticket.ref, ticket.assigned_at]).toEqual(["auto", `${REPO}#1`, "2026-11-25T11:00:00Z"]);
  });

  test("a label added again is a new labeling", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, {
      labels: ["go"],
      events: [
        labeled("go", person("alice"), "2026-11-24T00:00:00Z"),
        { event: "unlabeled", label: { name: "go" }, created_at: "2026-11-24T01:00:00Z" },
        labeled("go", person("alice"), "2026-11-25T11:30:00Z"),
      ],
    });
    expect((await intake(gh, trigger).poll())[0]![1].assigned_at).toBe("2026-11-25T11:30:00Z");
  });

  test("ignores an issue without the label, a label a bot added, a closed issue and a pull request", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["other"], events: [labeled("other", person("alice"), "2026-11-25T11:00:00Z")] });
    gh.issue(2, { labels: ["go"], events: [labeled("go", bot, "2026-11-25T11:00:00Z")] });
    gh.issue(3, { labels: ["go"], state: "closed", events: [labeled("go", person("alice"), "2026-11-25T11:00:00Z")] });
    gh.issue(4, {
      labels: ["go"],
      pull_request: true,
      events: [labeled("go", person("alice"), "2026-11-25T11:00:00Z")],
    });
    expect(await found(intake(gh, trigger))).toEqual([]);
  });

  test("the assignees and authors filters narrow it: a current assignee in the list, a labeler in the list", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, {
      labels: ["go"],
      assignees: ["dev"],
      events: [labeled("go", person("alice"), "2026-11-25T11:00:00Z")],
    });
    gh.issue(2, {
      labels: ["go"],
      assignees: ["someone-else"],
      events: [labeled("go", person("alice"), "2026-11-25T11:00:00Z")],
    });
    gh.issue(3, {
      labels: ["go"],
      assignees: ["dev"],
      events: [labeled("go", person("mallory"), "2026-11-25T11:00:00Z")],
    });
    gh.issue(4, { labels: ["go"], events: [labeled("go", person("alice"), "2026-11-25T11:00:00Z")] });
    expect(await found(intake(gh, { ...trigger, assignees: ["dev"], authors: ["alice"] }))).toEqual([["auto", 1]]);
  });
});

describe("issue_comment and pr_comment", () => {
  const onIssue = event({ event: "issue_comment" });
  const onPull = event({ event: "pr_comment" });

  test("issue_comment matches a comment on an issue and pr_comment one on a pull request, never the other way", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.issue(2, { pull_request: true });
    gh.comment(1, "please look", { at: minutesAgo(5) });
    gh.comment(2, "please look", { at: minutesAgo(5) });
    expect(await found(intake(gh, onIssue))).toEqual([["auto", 1]]);
    expect(await found(intake(gh, onPull))).toEqual([["auto", 2]]);
  });

  test("a comment a bot account wrote starts no run: only a person's comment does", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.issue(2);
    gh.comment(1, "CI report", { login: "ci-app[bot]", type: "Bot", at: minutesAgo(5) });
    gh.comment(2, "please look", { at: minutesAgo(5) });
    expect(await found(intake(gh, onIssue))).toEqual([["auto", 2]]);
  });

  test("the ticket carries the time of the newest matching comment", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.comment(1, "first", { at: minutesAgo(30) });
    gh.comment(1, "second", { at: minutesAgo(5) });
    expect((await intake(gh, onIssue).poll())[0]![1].assigned_at).toBe(minutesAgo(5).toISOString());
  });

  test("ignores the factory's own comments, comments older than a day, and closed issues", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.issue(2);
    gh.issue(3, { state: "closed" });
    gh.comment(1, "the factory said this <!-- factory:run-1:pr -->", { at: minutesAgo(5) });
    gh.comment(2, "an old one", { at: new Date(NOW.getTime() - 25 * 3_600_000) });
    gh.comment(3, "too late", { at: minutesAgo(5) });
    expect(await found(intake(gh, onIssue))).toEqual([]);
  });

  test("the authors, labels and assignees filters apply to the comment's author and the issue's labels and assignees", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go"], assignees: ["dev"] });
    gh.issue(2, { labels: ["go"], assignees: ["dev"] });
    gh.issue(3, { labels: ["nope"], assignees: ["dev"] });
    gh.issue(4, { labels: ["go"], assignees: ["other"] });
    gh.comment(1, "ok", { login: "maintainer", at: minutesAgo(5) });
    gh.comment(2, "wrong author", { login: "stranger", at: minutesAgo(5) });
    gh.comment(3, "wrong label", { login: "maintainer", at: minutesAgo(5) });
    gh.comment(4, "wrong assignee", { login: "maintainer", at: minutesAgo(5) });
    expect(
      await found(intake(gh, { ...onIssue, authors: ["maintainer"], labels: ["go"], assignees: ["dev"] })),
    ).toEqual([["auto", 1]]);
  });

  test("without an authors filter, only Owner or Member comments start a run", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1);
    gh.issue(2);
    gh.issue(3);
    gh.comment(1, "drive-by", { login: "stranger", author_association: "NONE", at: minutesAgo(5) });
    gh.comment(2, "from contributor", { login: "contrib", author_association: "CONTRIBUTOR", at: minutesAgo(5) });
    gh.comment(3, "from member", { login: "teammate", author_association: "MEMBER", at: minutesAgo(5) });
    expect(await found(intake(gh, onIssue))).toEqual([["auto", 3]]);
  });
});

describe("issue_assigned", () => {
  test("the authors filter is the person who assigned the issue", async () => {
    const gh = new FakeGitHub(REPO);
    const assigned = (by: string) => [
      labeled("go", person("alice"), "2026-11-25T10:00:00Z"),
      { event: "assigned", assignee: { login: "dev" }, actor: person(by), created_at: "2026-11-25T11:00:00Z" },
    ];
    gh.issue(1, { labels: ["go"], assignees: ["dev"], events: assigned("maintainer") });
    gh.issue(2, { labels: ["go"], assignees: ["dev"], events: assigned("stranger") });
    const i = new GitHubIntake(gh, REPO, [["auto", ["dev"], ["go"], ["maintainer"]]], { now: () => NOW });
    expect(await found(i)).toEqual([["auto", 1]]);
  });

  test("a trigger with its assignees and labels fires on the assignment a person made, through the definition's wiring", async () => {
    const cfg = load(definitionDir());
    const gh = new FakeGitHub(cfg.targetRepo);
    gh.issue(7, {
      labels: ["route:assigned"],
      assignees: ["dev"],
      events: [
        labeled("route:assigned", person("alice"), "2026-11-25T09:00:00Z"),
        { event: "assigned", assignee: { login: "dev" }, actor: person("alice"), created_at: "2026-11-25T09:01:00Z" },
      ],
    });
    const polled = await automationIntake(cfg, gh, { now: () => NOW }).poll();
    expect(polled.map(([name, t]) => [name, t.number, t.assigned_at])).toEqual([
      ["assigned", 7, "2026-11-25T09:01:00Z"],
    ]);
  });

  describe("a v1alpha2 definition keeps its own matching rules (the 0.1 policies do not reach it)", () => {
    const assignedBy = (by: string) => [
      { event: "assigned", assignee: { login: "dev" }, actor: person(by), created_at: "2026-11-25T09:01:00Z" },
    ];

    test("an assignment trigger with no labels starts no run", async () => {
      const cfg = load(definitionDir());
      cfg.automations.get("assigned")!.triggers[0]!.filter.labels = [];
      const gh = new FakeGitHub(cfg.targetRepo);
      gh.issue(7, { labels: ["anything"], assignees: ["dev"], events: assignedBy("alice") });
      expect(await automationIntake(cfg, gh, { now: () => NOW }).poll()).toEqual([]);
    });

    test("logins compare exactly", async () => {
      const cfg = load(definitionDir());
      const gh = new FakeGitHub(cfg.targetRepo);
      gh.issue(7, {
        labels: ["route:assigned"],
        assignees: ["Dev"],
        events: [
          labeled("route:assigned", person("alice"), "2026-11-25T09:00:00Z"),
          { event: "assigned", assignee: { login: "Dev" }, actor: person("alice"), created_at: "2026-11-25T09:01:00Z" },
        ],
      });
      expect(await automationIntake(cfg, gh, { now: () => NOW }).poll()).toEqual([]);
    });

    test("an authors list the 0.1 parser would discard keeps its original handling: the entries stay the allowlist", async () => {
      const cfg = load(definitionDir());
      cfg.automations.get("on-comment")!.triggers[0]!.filter.authors = ["alice", ""];
      const gh = new FakeGitHub(cfg.targetRepo);
      gh.issue(1);
      gh.issue(2);
      gh.comment(1, "from a listed collaborator", {
        login: "alice",
        author_association: "CONTRIBUTOR",
        at: minutesAgo(5),
      });
      gh.comment(2, "from an unlisted owner", { login: "bob", author_association: "OWNER", at: minutesAgo(5) });
      const polled = await automationIntake(cfg, gh, { now: () => NOW }).poll();
      expect(polled.map(([name, t]) => [name, t.number])).toEqual([["on-comment", 1]]);
    });

    test("a trigger that names no repository is not one of this factory's", async () => {
      const cfg = load(definitionDir());
      cfg.automations.get("on-label")!.triggers[0]!.filter.repos = [];
      expect(cfg.githubTriggers().map((t) => t.name)).not.toContain("on-label");
    });
  });

  test("a label added after the assignment still starts the run", async () => {
    const cfg = load(definitionDir());
    const gh = new FakeGitHub(cfg.targetRepo);
    gh.issue(8, {
      labels: ["route:assigned"],
      assignees: ["dev"],
      events: [
        { event: "assigned", assignee: { login: "dev" }, actor: person("alice"), created_at: "2026-11-25T09:01:00Z" },
        labeled("route:assigned", person("alice"), "2026-11-25T09:02:00Z"),
      ],
    });
    const polled = await automationIntake(cfg, gh, { now: () => NOW }).poll();
    expect(polled.map(([name, t]) => [name, t.number, t.assigned_at])).toEqual([
      ["assigned", 8, "2026-11-25T09:01:00Z"],
    ]);
  });
});

describe("automations that match one issue", () => {
  test("the first automation by name takes it, whatever its trigger", async () => {
    const gh = new FakeGitHub(REPO);
    gh.issue(1, { labels: ["go"], events: [labeled("go", person("alice"), "2026-11-25T11:00:00Z")] });
    gh.comment(1, "hello", { at: minutesAgo(5) });
    const i = new GitHubIntake(
      gh,
      REPO,
      [
        event({ name: "a-label", event: "issue_labeled", labels: ["go"] }),
        event({ name: "b-comment", event: "issue_comment" }),
      ],
      { now: () => NOW },
    );
    expect(await found(i)).toEqual([["a-label", 1]]);
  });
});

// ---- the definition's triggers ----

describe("the triggers of a definition", () => {
  test("every github trigger and every schedule trigger, in the order of their automation's name", () => {
    const cfg = load(definitionDir());
    expect(cfg.githubTriggers().map((t) => [t.name, t.event, t.labels, t.authors, t.assignees])).toEqual([
      ["assigned", "issue_assigned", ["route:assigned"], [], ["dev"]],
      ["on-comment", "issue_comment", [], ["maintainer"], []],
      ["on-label", "issue_labeled", ["route:labeled"], ["maintainer"], []],
      ["on-pr-comment", "pr_comment", [], ["maintainer"], []],
    ]);
    expect(cfg.scheduleTriggers()).toEqual([{ name: "nightly", cron: "0 9 * * *", timezone: "UTC" }]);
  });

  test("labels carry the deployment's environment, so a staging factory answers only to its own labels", () => {
    const cfg = load(definitionDir());
    cfg.environment = "staging";
    expect(cfg.githubTriggers().find((t) => t.name === "on-label")!.labels).toEqual(["route:labeled@staging"]);
    expect(cfg.routingLabels("on-label")).toEqual(["route:labeled@staging"]);
  });

  test("a trigger whose repos leave out the target repository is not one of this factory's", () => {
    const cfg = load(definitionDir());
    cfg.automations.get("on-label")!.triggers[0]!.filter.repos = ["someone/else"];
    expect(cfg.githubTriggers().map((t) => t.name)).not.toContain("on-label");
  });

  test("a schedule has no routing labels", () => {
    expect(load(definitionDir()).routingLabels("nightly")).toEqual([]);
  });
});

// ---- the engine, with automations loaded from a definition ----

const TRIAGE = {
  skill: "triage",
  decision: "accept",
  summary: "clear",
  route: "plan",
  deliverable: "A subtract function",
  verification: "unit test",
};
const PLAN = {
  skill: "plan",
  summary: "Add subtract",
  steps: ["write it"],
  files: ["src/sub.js"],
  tests: ["test/index.test.js"],
  risk: "low",
  route: "implement",
};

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
    route: "done",
  };
}

const AUTOMATIONS: Record<string, string> = {
  // Starts at the planning stage, not at the blueprint's entry.
  assigned: `---
entryStage: plan
triggers:
  - provider: github
    event: issue_assigned
    filter: { repos: [PRUMOD], assignees: [dev], labels: ["route:assigned"] }
---
ASSIGNED-INSTRUCTION: read the assigned issue.
`,
  // No entryStage: the blueprint's entry (triage).
  "on-label": `---
triggers:
  - provider: github
    event: issue_labeled
    filter: { repos: [PRUMOD], labels: ["route:labeled"], authors: [maintainer] }
---
LABELED-INSTRUCTION: the label is the request.
`,
  "on-comment": `---
entryStage: plan
triggers:
  - provider: github
    event: issue_comment
    filter: { repos: [PRUMOD], authors: [maintainer] }
---
COMMENT-INSTRUCTION: act on the comment.
`,
  "on-pr-comment": `---
entryStage: plan
triggers:
  - provider: github
    event: pr_comment
    filter: { repos: [PRUMOD], authors: [maintainer] }
---
PR-COMMENT-INSTRUCTION: act on the comment on the pull request.
`,
  nightly: `---
entryStage: plan
triggers:
  - provider: schedule
    cron: "0 9 * * *"
---
NIGHTLY-INSTRUCTION: check the repository.
`,
};

/** A definition whose only automations are `automations` (AUTOMATIONS by default), named `name` when given. */
function definitionDir(automations: Record<string, string> = AUTOMATIONS, name?: string, repoName?: string): string {
  return variant((factory, dir) => {
    if (name !== undefined) factory.name = name;
    if (repoName !== undefined) factory.repositories[0].name = repoName;
    rmSync(join(dir, "automations"), { recursive: true, force: true });
    const repo = `${factory.repositories[0].owner}/${factory.repositories[0].name}`;
    for (const [name, text] of Object.entries(automations)) {
      mkdirSync(join(dir, "automations", name), { recursive: true });
      write(join(dir, "automations", name, "automation.md"), text.replace("PRUMOD", repo));
    }
  });
}

const REPO_OF = (w: World): string => w.cfg.targetRepo;

class FakeClock implements Clock {
  t = 1_000_000;
  now(): number {
    return this.t;
  }
  async sleep(ms: number): Promise<void> {
    this.t += ms;
  }
}

interface World {
  cfg: Config;
  gh: FakeGitHub;
  sb: LocalSandboxes;
  remote: string;
  dataDir: string;
  agentCalls: Array<AgentCall>;
  results: Record<string, (call: AgentCall) => Dict>;
  clock: FakeClock;
  /** The time the schedule and the comment lookback see. */
  time: Date;
  intake: IntakeAdapter;
}

function world(automations: Record<string, string> = AUTOMATIONS, name?: string, repoName?: string): World {
  const cfg = load(definitionDir(automations, name, repoName));
  cfg.raw.test_command = "sh run-tests.sh";
  const { remote } = makeRemote();
  const gh = new FakeGitHub(cfg.targetRepo);
  const agentCalls: Array<AgentCall> = [];
  const results: World["results"] = {
    triage: () => TRIAGE,
    plan: () => PLAN,
    implement: implementOk,
    verify: (call) => verdict(call),
  };
  const agent = cannedAgent(results, `token ${GH_TOKEN}`);
  const sb = new LocalSandboxes((call) => {
    agentCalls.push(call);
    return agent(call);
  });
  const w: World = {
    cfg,
    gh,
    sb,
    remote,
    dataDir: tmp("factory-data-"),
    agentCalls,
    results,
    clock: new FakeClock(),
    time: NOW,
    intake: undefined as unknown as IntakeAdapter,
  };
  // The intake the factory serves with: the automations of the definition, read through the same wiring as `serve`.
  w.intake = compose(w);
  return w;
}

function compose(w: World): IntakeAdapter {
  return automationIntake(w.cfg, w.gh, { now: () => w.time });
}

function engine(db: PgDb, w: World): Engine<StepCtx> {
  const githubToken = async () => GH_TOKEN;
  const ctx: EngineCtx<StepCtx> = {
    cfg: w.cfg,
    db,
    intake: w.intake,
    notifier: new NullNotifier(),
    redactor: new Redactor(REDACTION),
    sandboxes: w.sb,
    pushBroker: createPushBroker({ db, cfg: w.cfg, githubToken, dataDir: w.dataDir, gitRemote: () => w.remote }),
    gh: w.gh,
    githubToken,
    dataDir: w.dataDir,
    gitRemote: () => w.remote,
    clock: w.clock,
    execute,
  };
  return new Engine<StepCtx>(ctx);
}

async function cycle(eng: Engine<StepCtx>, times = 1): Promise<void> {
  for (let i = 0; i < times; i++) {
    eng.lastIntake = 0;
    await eng.tick();
    await Promise.all(eng.inflight);
  }
}

const ENDED = new Set(["DONE", "ESCALATED", "REJECTED", "CANCELLED"]);

async function toEnd(eng: Engine<StepCtx>, db: PgDb, ref: string): Promise<Run> {
  for (let i = 0; i < 40; i++) {
    const run = await db.runForIssue(ref);
    if (run && ENDED.has(run.state)) return run;
    await cycle(eng);
  }
  throw new Error(`run for ${ref} did not end`);
}

const history = async (db: PgDb, run: Run): Promise<Array<string>> => (await db.states(run.id)).map((s) => s.state);
const promptOf = (call: AgentCall): string => call.command;
const allRuns = async (db: PgDb): Promise<Array<Run>> => (await db.listRuns()).reverse();

describe("a GitHub automation starts a run at its entry Stage with its instruction", () => {
  dbTest("issue_assigned: at the automation's entryStage, with the assigned automation's instruction", async () => {
    const w = world();
    w.gh.issue(7, {
      labels: ["route:assigned"],
      assignees: ["dev"],
      events: [
        labeled("route:assigned", person("alice"), "2026-11-25T09:00:00Z"),
        { event: "assigned", assignee: { login: "dev" }, actor: person("alice"), created_at: "2026-11-25T09:01:00Z" },
      ],
    });
    const { db } = await freshDb();
    const eng = engine(db, w);
    await cycle(eng, 2);
    const run = (await db.runForIssue(`${REPO_OF(w)}#7`))!;
    expect(run.automation).toBe("assigned");
    expect((await history(db, run)).slice(0, 2)).toEqual(["RECEIVED", "plan"]);
    expect(promptOf(w.agentCalls[0]!)).toContain("ASSIGNED-INSTRUCTION");
  });

  dbTest("issue_labeled: at the blueprint's entry Stage when the automation names none", async () => {
    const w = world();
    w.gh.issue(8, {
      labels: ["route:labeled"],
      events: [labeled("route:labeled", person("maintainer"), "2026-11-25T09:00:00Z")],
    });
    const { db } = await freshDb();
    const eng = engine(db, w);
    await cycle(eng, 2);
    const run = (await db.runForIssue(`${REPO_OF(w)}#8`))!;
    expect(run.automation).toBe("on-label");
    expect((await history(db, run)).slice(0, 2)).toEqual(["RECEIVED", "triage"]);
    expect(promptOf(w.agentCalls[0]!)).toContain("LABELED-INSTRUCTION");
  });

  dbTest("issue_comment: a comment on an issue starts a run at the automation's entryStage", async () => {
    const w = world();
    w.gh.issue(9);
    w.gh.comment(9, "please handle this", { login: "maintainer", at: minutesAgo(5) });
    const { db } = await freshDb();
    const eng = engine(db, w);
    await cycle(eng, 2);
    const run = (await db.runForIssue(`${REPO_OF(w)}#9`))!;
    expect(run.automation).toBe("on-comment");
    expect((await history(db, run)).slice(0, 2)).toEqual(["RECEIVED", "plan"]);
    expect(promptOf(w.agentCalls[0]!)).toContain("COMMENT-INSTRUCTION");
  });

  dbTest(
    "pr_comment: a comment on a pull request starts a run, and the same comment on an issue does not",
    async () => {
      const w = world();
      w.gh.issue(10, { pull_request: true });
      w.gh.issue(11);
      w.gh.comment(10, "please handle this", { login: "maintainer", at: minutesAgo(5) });
      const { db } = await freshDb();
      const eng = engine(db, w);
      await cycle(eng, 2);
      const repo = REPO_OF(w);
      const pr = (await db.runForIssue(`${repo}#10`))!;
      expect(pr.automation).toBe("on-pr-comment");
      expect((await history(db, pr)).slice(0, 2)).toEqual(["RECEIVED", "plan"]);
      expect(promptOf(w.agentCalls[0]!)).toContain("PR-COMMENT-INSTRUCTION");
      w.gh.comment(11, "same words on an issue", { login: "maintainer", at: minutesAgo(5) });
      await cycle(eng);
      expect((await db.runForIssue(`${repo}#11`))?.automation).toBe("on-comment");
    },
  );

  dbTest("events that miss every filter start nothing", async () => {
    const w = world();
    // Right label, wrong labeler; right label on a pull request; a comment by a stranger; the factory's own comment.
    w.gh.issue(20, {
      labels: ["route:labeled"],
      events: [labeled("route:labeled", person("stranger"), "2026-11-25T09:00:00Z")],
    });
    w.gh.issue(21, {
      labels: ["route:labeled"],
      pull_request: true,
      events: [labeled("route:labeled", person("maintainer"), "2026-11-25T09:00:00Z")],
    });
    w.gh.issue(22);
    w.gh.comment(22, "not a maintainer", { login: "stranger", at: minutesAgo(5) });
    w.gh.issue(23);
    w.gh.comment(23, "from us <!-- factory:run-1:pr -->", { login: "maintainer", at: minutesAgo(5) });
    // Assigned to the right login but without the routing label.
    w.gh.issue(24, {
      labels: ["other"],
      assignees: ["dev"],
      events: [
        { event: "assigned", assignee: { login: "dev" }, actor: person("alice"), created_at: "2026-11-25T09:01:00Z" },
      ],
    });
    const { db } = await freshDb();
    const eng = engine(db, w);
    await cycle(eng, 3);
    expect(await allRuns(db)).toEqual([]);
    expect(w.agentCalls).toEqual([]);
  });

  dbTest(
    "a comment starts no second run while the first is open, and a later comment starts one after it ended",
    async () => {
      const w = world();
      const t0 = new Date();
      w.time = t0;
      w.gh.issue(9);
      w.gh.comment(9, "first", { login: "maintainer", at: new Date(t0.getTime() - 5 * 60_000) });
      const { db } = await freshDb();
      const eng = engine(db, w);
      await cycle(eng);
      const first = (await db.runForIssue(`${REPO_OF(w)}#9`))!;
      w.gh.comment(9, "while it runs", { login: "maintainer", at: new Date(t0.getTime() - 60_000) });
      await cycle(eng);
      expect((await allRuns(db)).map((r) => r.id)).toEqual([first.id]);

      await db.move(first.id, "REJECTED", "ended for the test");
      await cycle(eng);
      expect((await allRuns(db)).map((r) => r.id)).toEqual([first.id]); // both comments are older than the end of the run
      w.time = new Date(t0.getTime() + 3_600_000);
      w.gh.comment(9, "after it ended", { login: "maintainer", at: new Date(t0.getTime() + 10 * 60_000) });
      await cycle(eng);
      const runs = await allRuns(db);
      expect(runs).toHaveLength(2);
      expect(runs[1]!.automation).toBe("on-comment");
    },
  );

  dbTest("a run an issue_labeled automation started goes to the end and its PR carries the routing label", async () => {
    const w = world();
    w.gh.issue(8, {
      title: "Add subtraction",
      labels: ["route:labeled"],
      events: [labeled("route:labeled", person("maintainer"), "2026-11-25T09:00:00Z")],
    });
    const { db } = await freshDb();
    const run = await toEnd(engine(db, w), db, `${REPO_OF(w)}#8`);
    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "implement", "verify", "OPEN_PR", "DONE"]);
    expect(w.gh.pulls).toHaveLength(1);
    expect(w.gh.pulls[0]!.labels).toEqual(["route:labeled"]);
    expect(remoteSha(w.remote, `refs/heads/${runBranch(8, "Add subtraction", run.id)}`)).toBe(run.head_sha);
  });
});

describe("a target repository that GitHub renamed", () => {
  dbTest("an issue that has a run starts no second one once factory.yaml names the repository's new name", async () => {
    const before = world();
    before.gh.issue(7, {
      labels: ["route:assigned"],
      assignees: ["dev"],
      events: [
        labeled("route:assigned", person("alice"), "2026-11-25T09:00:00Z"),
        { event: "assigned", assignee: { login: "dev" }, actor: person("alice"), created_at: "2026-11-25T09:01:00Z" },
      ],
    });
    const { db } = await freshDb();
    await cycle(engine(db, before), 2);
    const first = await allRuns(db);

    // The owner edits factory.yaml and the automations to the new name; the issues, and their runs, are the same.
    const after = world(AUTOMATIONS, undefined, "api-renamed");
    before.gh.rename(after.cfg.targetRepo);
    after.gh = before.gh;
    after.intake = compose(after);
    await cycle(engine(db, after), 3);

    expect(first).toHaveLength(1);
    expect((await allRuns(db)).map((run) => run.id)).toEqual(first.map((run) => run.id));
  });

  dbTest("a new repository that takes the old name is never read, while factory.yaml still names it", async () => {
    const w = world();
    const issue = {
      labels: ["route:assigned"],
      assignees: ["dev"],
      events: [
        labeled("route:assigned", person("alice"), "2026-11-25T09:00:00Z"),
        { event: "assigned", assignee: { login: "dev" }, actor: person("alice"), created_at: "2026-11-25T09:01:00Z" },
      ],
    };
    w.gh.issue(7, issue);
    const { db } = await freshDb();
    await cycle(engine(db, w), 2);
    const first = await allRuns(db);

    // The repository is renamed, then another one takes its old name and has an issue that matches the trigger.
    w.gh.rename("prumod/api-renamed");
    const squatter = w.gh.takeFormerName();
    squatter.issue(7, { state: "closed" }); // not the issue of the run, though it has the same number
    squatter.issue(8, issue);
    // factory.yaml still names the old repository, and the process restarts: a new engine over the same database.
    await cycle(engine(db, w), 3);

    const runs = await allRuns(db);
    expect(first).toHaveLength(1);
    expect(runs.map((run) => run.issue_ref)).not.toContain(`${squatter.repo}#8`);
    expect(runs.map((run) => run.state)).not.toContain("REJECTED");
    expect(squatter.calls).toEqual([]);
  });

  for (const updated of [false, true]) {
    dbTest(
      `a run stored before ticket ids existed starts no second one after a rename (factory.yaml ${updated ? "has the new name" : "still has the old name"})`,
      async () => {
        const before = world();
        before.gh.issue(7, {
          labels: ["route:assigned"],
          assignees: ["dev"],
          events: [
            labeled("route:assigned", person("alice"), "2026-11-25T09:00:00Z"),
            {
              event: "assigned",
              assignee: { login: "dev" },
              actor: person("alice"),
              created_at: "2026-11-25T09:01:00Z",
            },
          ],
        });
        const { db } = await freshDb();
        await cycle(engine(db, before), 2);
        const first = await allRuns(db);
        // The data of an older deployment: no ticket id on the run, nothing recorded of the target.
        await db.pool.query("UPDATE runs SET ticket = ticket - 'repo_id'");
        await db.pool.query("DELETE FROM factory_targets");

        before.gh.rename("prumod/api-renamed");
        let after = before;
        if (updated) {
          after = world(AUTOMATIONS, undefined, "api-renamed");
          after.gh = before.gh;
          after.intake = compose(after);
        }
        await cycle(engine(db, after), 3);

        expect(first).toHaveLength(1);
        expect((await allRuns(db)).map((run) => run.id)).toEqual(first.map((run) => run.id));
      },
    );
  }

  dbTest("steps never use the old name before the target has been found by its id in this process", async () => {
    const w = world();
    w.gh.issue(7, {
      labels: ["route:assigned"],
      assignees: ["dev"],
      events: [
        labeled("route:assigned", person("alice"), "2026-11-25T09:00:00Z"),
        { event: "assigned", assignee: { login: "dev" }, actor: person("alice"), created_at: "2026-11-25T09:01:00Z" },
      ],
    });
    const { db } = await freshDb();
    await cycle(engine(db, w), 1); // the run exists and its first step has not started

    w.gh.rename("prumod/api-renamed");
    const squatter = w.gh.takeFormerName();
    squatter.issue(7, { state: "closed" });
    // The process restarts, and GitHub cannot answer the lookup by id once.
    const lookup = w.gh.json.bind(w.gh);
    let down = true;
    w.gh.json = async (method, path, opts) => {
      if (down && path.startsWith("/repositories/")) throw new Error("GitHub is unavailable");
      return lookup(method, path, opts);
    };
    const restarted = engine(db, w);
    await expect(restarted.tick()).rejects.toThrow("GitHub is unavailable");
    await restarted.tick(); // the poll interval has not passed: this tick advances runs
    await Promise.all(restarted.inflight);
    expect(squatter.calls).toEqual([]);

    down = false;
    await cycle(restarted, 2);
    expect((await allRuns(db)).map((run) => run.state)).not.toContain("REJECTED");
    expect(squatter.calls).toEqual([]);
  });
});

describe("a schedule automation", () => {
  const ref = (stamp: string) => `schedule:nightly:${stamp}`;
  const scheduleRuns = async (db: PgDb) => (await allRuns(db)).filter((r) => r.automation === "nightly");

  dbTest(
    "fires once for its window however often the engine ticks, and starts at its entryStage with its instruction",
    async () => {
      const w = world();
      w.time = new Date("2026-11-25T09:00:20Z");
      const { db } = await freshDb();
      const eng = engine(db, w);
      await cycle(eng, 3);
      const runs = await scheduleRuns(db);
      expect(runs.map((r) => r.issue_ref)).toEqual([ref("20261125T0900Z")]);
      expect((await history(db, runs[0]!)).slice(0, 2)).toEqual(["RECEIVED", "plan"]);
      expect(promptOf(w.agentCalls[0]!)).toContain("NIGHTLY-INSTRUCTION");
    },
  );

  dbTest("a restart inside the window does not start the run again, and the next day's window does", async () => {
    const w = world();
    w.time = new Date("2026-11-25T09:00:20Z");
    const { db } = await freshDb();
    await cycle(engine(db, w), 2);
    w.time = new Date("2026-11-25T09:05:00Z");
    await cycle(engine(db, w), 2); // a new engine over the same database: the process restarted
    expect(await scheduleRuns(db)).toHaveLength(1);

    w.time = new Date("2026-11-26T09:00:05Z");
    await cycle(engine(db, w), 2);
    expect((await scheduleRuns(db)).map((r) => r.issue_ref)).toEqual([ref("20261125T0900Z"), ref("20261126T0900Z")]);
  });

  dbTest(
    "two factories that share an automation name each start a run for the same firing, and a repeated poll starts no second one",
    async () => {
      const { db } = await freshDb();
      const first = world();
      const second = world(AUTOMATIONS, "second");
      for (const w of [first, second]) w.time = new Date("2026-11-25T09:00:20Z");
      const [a, b] = [engine(db, first), engine(db, second)];

      await cycle(a, 2);
      await cycle(b, 2);
      expect(
        (await scheduleRuns(db))
          .map((r) => [r.factory, r.issue_ref])
          .sort((a, b) => (a.join() < b.join() ? -1 : a.join() > b.join() ? 1 : 0)),
      ).toEqual([
        ["factory-test", ref("20261125T0900Z")],
        ["second", ref("20261125T0900Z")],
      ]);

      await cycle(a, 3);
      await cycle(b, 3);
      expect(await scheduleRuns(db)).toHaveLength(2);
    },
  );

  dbTest("two engines polling at the same moment start one run between them", async () => {
    const w = world();
    w.time = new Date("2026-11-25T09:00:20Z");
    const { db } = await freshDb();
    const [a, b] = [engine(db, w), engine(db, w)];
    await Promise.all([a.intake(), b.intake(), a.intake(), b.intake()]);
    expect(await scheduleRuns(db)).toHaveLength(1);
  });

  dbTest("a firing that ended is not run again in its window", async () => {
    const w = world();
    w.time = new Date("2026-11-25T09:00:20Z");
    const { db } = await freshDb();
    const eng = engine(db, w);
    await cycle(eng);
    const [first] = await scheduleRuns(db);
    await db.move(first!.id, "REJECTED", "ended for the test");
    await cycle(eng, 2);
    expect(await scheduleRuns(db)).toHaveLength(1);
  });

  dbTest("starts nothing before its first firing, and nothing when the window has long passed", async () => {
    const w = world();
    const { db } = await freshDb();
    const eng = engine(db, w);
    w.time = new Date("2026-11-25T08:59:00Z");
    await cycle(eng);
    w.time = new Date("2026-11-25T11:00:00Z");
    await cycle(eng);
    expect(await scheduleRuns(db)).toEqual([]);
  });

  dbTest(
    "a scheduled run goes to the end without a GitHub issue: its PR is opened and nothing is commented on any issue",
    async () => {
      const w = world();
      w.time = new Date("2026-11-25T09:00:20Z");
      const { db } = await freshDb();
      const eng = engine(db, w);
      const run = await toEnd(eng, db, ref("20261125T0900Z"));
      expect(await history(db, run)).toEqual(["RECEIVED", "plan", "implement", "verify", "OPEN_PR", "DONE"]);
      expect(w.gh.pulls).toHaveLength(1);
      expect(w.gh.pulls[0]!.labels).toEqual([]);
      expect(w.gh.comments).toEqual([]);
      expect(w.gh.pulls[0]!.merged_at).toBeNull();
    },
  );
});

describe("a schedule that fires more often than the engine polls", () => {
  const FREQUENT = {
    frequent: `---
entryStage: plan
triggers:
  - provider: schedule
    cron: "*/5 * * * *"
---
FREQUENT-INSTRUCTION: check the repository.
`,
  };
  const ref = (stamp: string) => `schedule:frequent:${stamp}`;
  const frequentRefs = async (db: PgDb) =>
    (await allRuns(db))
      .filter((r) => r.automation === "frequent")
      .map((r) => r.issue_ref)
      .sort();

  dbTest(
    "every firing inside the grace window starts its own run: a poll at 09:14 after the polls at 09:05 and 09:10 were missed starts both",
    async () => {
      const w = world(FREQUENT);
      const { db } = await freshDb();
      const eng = engine(db, w);
      w.time = new Date("2026-11-25T09:00:20Z");
      await cycle(eng); // 08:50, 08:55 and 09:00 are all inside this poll's window (15 minutes): each starts its run
      expect(await frequentRefs(db)).toEqual([ref("20261125T0850Z"), ref("20261125T0855Z"), ref("20261125T0900Z")]);
      w.time = new Date("2026-11-25T09:14:10Z"); // the polls at 09:05 and 09:10 did not happen; 08:50 and 08:55 are now too old
      await cycle(eng);
      expect(await frequentRefs(db)).toEqual([
        ref("20261125T0850Z"),
        ref("20261125T0855Z"),
        ref("20261125T0900Z"),
        ref("20261125T0905Z"),
        ref("20261125T0910Z"),
      ]);
    },
  );

  dbTest("a firing older than the grace window is not started, even on the first poll", async () => {
    const w = world(FREQUENT);
    const { db } = await freshDb();
    w.time = new Date("2026-11-25T09:20:10Z"); // 09:05 is 15 minutes and 10 seconds old: outside the window
    await cycle(engine(db, w));
    expect(await frequentRefs(db)).toEqual([ref("20261125T0910Z"), ref("20261125T0915Z"), ref("20261125T0920Z")]);
  });

  dbTest("repeated polls and restarts start each firing's run once", async () => {
    const w = world(FREQUENT);
    const { db } = await freshDb();
    w.time = new Date("2026-11-25T09:00:20Z");
    await cycle(engine(db, w));
    w.time = new Date("2026-11-25T09:14:10Z");
    await cycle(engine(db, w), 3);
    await cycle(engine(db, w), 2); // a new engine over the same database: the process restarted
    expect(await frequentRefs(db)).toEqual([
      ref("20261125T0850Z"),
      ref("20261125T0855Z"),
      ref("20261125T0900Z"),
      ref("20261125T0905Z"),
      ref("20261125T0910Z"),
    ]);
  });
});
