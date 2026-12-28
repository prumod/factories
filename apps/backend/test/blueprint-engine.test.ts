/**
 * The blueprint interpreter, as an operator sees it: the real engine, the real step handlers, real Postgres and a real
 * git remote on disk. Only the outside services are fakes: GitHub, OpenSandbox and Claude Code.
 *
 * What these tests prove (issue #151): a run walks an Open Factory Spec Blueprint through flat and nested Stages on the routes its
 * Workers choose; each Stage gets its own fresh sandbox; the core puts the run context around the Stage's Markdown; no
 * route a Worker chooses gets past the hard guardrails; and unaided Stake attachments are graded by the core.
 * Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";

import { GitHubError, GitHubIntake } from "../src/adapters/github.js";
import { footerKey, marker } from "../src/adapters/intake.js";
import { NullNotifier } from "../src/adapters/notify.js";
import type { ThreadSyncAdapter } from "../src/adapters/thread-sync.js";
import { load } from "../src/config.js";
import type { Config } from "../src/config.js";
import type { Clock, EngineCtx, StepCtx } from "../src/ctx.js";
import type { PgDb } from "../src/db.js";
import type { Run } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { runBranch } from "../src/gitops.js";
import { createPushBroker } from "../src/push-broker.js";
import { build as buildRunRecord } from "../src/records.js";
import { runThreads } from "../src/run-threads.js";
import { runMilestones, runPrompt } from "../src/run-views.js";
import { Redactor } from "../src/redact.js";
import { sandboxStart } from "../src/sandbox-runner.js";
import { execute } from "../src/steps.js";
import { AUTHOR, cannedAgent, FakeGitHub, makeRemote, remoteSha, sh, tmp, writeIn } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import type { AgentCall } from "./fakes/local-sandboxes.js";
import { variant, stageOf, nested } from "./engine-definition.js";
import { flatOfs, nestedOfs, writeOfsFile } from "./ofs-definition.js";
import { write, REDACTION } from "./helpers.js";
import { awaitRecordedAgent, Mortal } from "./reattach-harness.js";
import { GH_TOKEN, usePostgres } from "./step-harness.js";
import type { Dict } from "./step-harness.js";

vi.setConfig({ testTimeout: 30_000 });

const { dbTest, freshDb } = usePostgres("blueprint-engine.test.ts");

const ISSUE = 7;
const TITLE = "Add subtraction";

// ---- the Workers' answers, as Claude Code would leave them in the sandbox ----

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
  steps: ["write it", "test it"],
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

/** An implement Worker that changes the file on every round, so each round commits something new. */
function implementEachRound(o: Outside): void {
  let round = 0;
  o.results.implement = (call) => {
    round++;
    writeFileSync(
      join(call.root, "workspace/repo/src/sub.js"),
      `module.exports = (a, b) => a - b; // round ${round}\n`,
    );
    return {
      skill: "implement",
      status: "done",
      summary: "added subtract",
      commit_message: "Add subtract",
      notes: "",
      route: "verify",
    };
  };
}

function verdict(call: AgentCall, over: Dict = {}): Dict {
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
    ...over,
  };
}

function transitionContext(call: AgentCall): Dict {
  return JSON.parse(readFileSync(join(call.root, "workspace/.factory/transition.json"), "utf8"));
}

function chooseTransition(call: AgentCall, route?: string, reason = "Follow the declared Transition"): Dict {
  return { skill: "transition", route: route ?? transitionContext(call).routes[0].to, reason };
}

/** What each implement call finds in `.factory/feedback.json`, in call order: null when the file is absent. */
function recordImplementFeedback(world: Outside): Array<Dict | null> {
  const seen: Array<Dict | null> = [];
  const implement = world.results.implement!;
  world.results.implement = (call) => {
    const file = join(call.root, "workspace/.factory/feedback.json");
    seen.push(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
    return implement(call);
  };
  return seen;
}

// ---- the outside world ----

class FakeClock implements Clock {
  t = 1_000_000;
  now(): number {
    return this.t;
  }
  async sleep(ms: number): Promise<void> {
    this.t += ms;
  }
}

interface Outside {
  cfg: Config;
  gh: FakeGitHub;
  sb: LocalSandboxes;
  remote: string;
  base: string;
  dataDir: string;
  agentCalls: Array<AgentCall>;
  /** The canned result per step kind; a test replaces one to change what its Worker answers. */
  results: Record<string, (call: AgentCall) => Dict>;
  intake: GitHubIntake;
  clock: FakeClock;
}

function outside(dir: string): Outside {
  const cfg = load(dir);
  cfg.raw.test_command = "sh run-tests.sh";
  const { remote, base } = makeRemote();
  const trig = cfg.issueTriggers()[0]!;
  const login = trig.filter.assignees[0]!;
  const label = trig.filter.labels[0]!;
  const gh = new FakeGitHub(cfg.targetRepo);
  gh.issue(ISSUE, {
    title: TITLE,
    labels: [label, "other"],
    assignees: [login],
    events: [
      { event: "labeled", label: { name: label } },
      { event: "assigned", assignee: { login }, actor: { type: "User", login: "alice" } },
    ],
  });
  const agentCalls: Array<AgentCall> = [];
  const results: Outside["results"] = {
    triage: () => TRIAGE,
    plan: () => PLAN,
    implement: implementOk,
    verify: (call) => verdict(call),
    transition: chooseTransition,
    grade: (call) => grade(call),
  };
  const agent = cannedAgent(results, `token ${GH_TOKEN}`);
  const sb = new LocalSandboxes((call) => {
    agentCalls.push(call);
    return agent(call);
  });
  return {
    cfg,
    gh,
    sb,
    remote,
    base,
    dataDir: tmp("factory-data-"),
    agentCalls,
    results,
    intake: new GitHubIntake(gh, cfg.targetRepo, [
      {
        name: trig.name,
        event: "issue_assigned",
        assignees: trig.filter.assignees,
        labels: trig.filter.labels,
        authors: [],
      },
    ]),
    clock: new FakeClock(),
  };
}

/** The grader's answer: Good for every unaided attachment it is given. */
function grade(call: AgentCall): Dict {
  const context = JSON.parse(readFileSync(join(call.root, "workspace/.factory/grade-context.json"), "utf8"));
  return {
    skill: "grade",
    grades: context.attachments.map((a: Dict) => ({
      stake: a.stake,
      grade: "good",
      violation_count: 0,
      cited_lines: [],
      reason: "kept the rule",
    })),
  };
}

function factory(
  db: PgDb,
  o: Outside,
  threadSync?: ThreadSyncAdapter,
  sandboxes: EngineCtx<StepCtx>["sandboxes"] = o.sb,
): Engine<StepCtx> {
  const githubToken = async () => GH_TOKEN;
  const ctx: EngineCtx<StepCtx> = {
    cfg: o.cfg,
    db,
    intake: o.intake,
    notifier: new NullNotifier(),
    redactor: new Redactor(REDACTION),
    sandboxes,
    pushBroker: createPushBroker({ db, cfg: o.cfg, githubToken, dataDir: o.dataDir, gitRemote: () => o.remote }),
    gh: o.gh,
    githubToken,
    dataDir: o.dataDir,
    gitRemote: () => o.remote,
    clock: o.clock,
    execute,
    threadSync,
  };
  return new Engine<StepCtx>(ctx);
}

async function cycle(eng: Engine<StepCtx>): Promise<void> {
  eng.lastIntake = 0;
  await eng.tick();
  await Promise.all(eng.inflight);
}

async function sweepDuringTurn(eng: Engine<StepCtx>, db: PgDb, world: Outside, run: Run, skill: string): Promise<void> {
  const turn = world.sb.holdNextTurn(skill);
  const sleep = world.clock.sleep;
  world.clock.sleep = () => world.sb.nextTurnEnd();
  await eng.tick();
  await turn.started;
  try {
    await awaitRecordedAgent(db, run);
    const running = await db.currentStep(run);
    if (!running?.sandbox_id) throw new Error("the running step has no sandbox");

    await eng.sweepSandboxes();

    expect(await world.sb.list()).toContainEqual(expect.objectContaining({ id: running.sandbox_id }));
    expect(await db.getStep(running.id)).toMatchObject({ status: "running" });
  } finally {
    await turn.finish();
    await Promise.all(eng.inflight);
    world.clock.sleep = sleep;
  }
}

const ENDED = new Set(["DONE", "ESCALATED", "REJECTED", "CANCELLED"]);

/** Tick until the run ends: finished with its PR (DONE), escalated, rejected or cancelled. */
async function runToEnd(eng: Engine<StepCtx>, db: PgDb, o: Outside, max = 40): Promise<Run> {
  const ref = `${o.gh.repo}#${ISSUE}`;
  for (let i = 0; i < max; i++) {
    const run = await db.runForIssue(ref);
    if (run && ENDED.has(run.state)) return run;
    await cycle(eng);
  }
  const run = await db.runForIssue(ref);
  throw new Error(
    `run for ${ref} did not end; it is in ${run?.state} (${JSON.stringify((await db.states(run!.id)).map((s) => s.state))})`,
  );
}

async function history(db: PgDb, run: Run): Promise<Array<string>> {
  return (await db.states(run.id)).map((s) => s.state);
}

/** Start a world on `dir`, run it to its end and hand back everything a test looks at. */
async function play(dir: string, setup: (o: Outside) => void = () => undefined) {
  const o = outside(dir);
  setup(o);
  const { db } = await freshDb();
  const eng = factory(db, o);
  const run = await runToEnd(eng, db, o);
  return { o, db, eng, run };
}

/** The lines the continuation prompt (wait-reply-prompt) shows between `heading` and the next paragraph, fences dropped. */
function blockAfter(command: string, heading: string): string {
  const start = command.indexOf(heading);
  if (start < 0) return "";
  const lines = command.slice(start + heading.length).split("\n");
  const body = lines.slice(1).filter((line) => !line.startsWith("```"));
  const end = body.findIndex((line, index) => index > 0 && line.trim() === "");
  return body
    .slice(0, end < 0 ? undefined : end)
    .join("\n")
    .trim();
}
const replyBlockOf = (command: string): string => blockAfter(command, "Their reply:");
const requestBlockOf = (command: string): string => blockAfter(command, "You asked:");

const lastReason = async (db: PgDb, run: Run): Promise<string> => (await db.states(run.id)).at(-1)!.reason ?? "";

// ---- routing through flat and nested Stages ----

function verifyTransitions(stage: Dict): void {
  stage.to = [
    { stage: "end", when: "every check passes" },
    { stage: "implement", when: "a check failed and a fix is needed" },
    { stage: "escalated", when: "the failure cannot be fixed" },
  ];
}

function chooseFromVerdict(call: AgentCall): Dict {
  return chooseTransition(call, transitionContext(call).outputs?.verdict === "fail" ? "implement" : "end");
}

function addOfsIntake(dir: string): void {
  writeOfsFile(
    dir,
    "automations/issue-assigned/automation.md",
    `---
triggers:
  - provider: github
    event: issue_assigned
    filter:
      repos: [example/api]
      assignees: [factory-bot]
      labels: [factory]
---
Implement the assigned issue.
`,
  );
}

dbTest("the nested driver runs two implement–review reworks and hands final outputs to the Foreman", async () => {
  const directory = nestedOfs((definition) => {
    definition.blueprint.start.to = "read";
    definition.blueprint.stages.read = { worker: "driver", prompt: "Read.", to: "work" };
    definition.blueprint.stages.work.start.to = [{ stage: "implement", when: "The ticket needs a change" }];
  });
  addOfsIntake(directory);
  const routing: Array<Dict> = [];
  let reviews = 0;
  const { db, run } = await play(directory, (outside) => {
    outside.results.triage = () => TRIAGE;
    implementEachRound(outside);
    outside.results.stage = () => ({
      skill: "stage",
      summary: "Reviewed",
      outputs: { review: ++reviews },
    });
    outside.results.transition = (call) => {
      const context = transitionContext(call);
      routing.push(context);
      return chooseTransition(call, context.stage === "review" ? (reviews < 3 ? "implement" : "end") : undefined);
    };
  });
  const steps = await db.stepsForRun(run.id);
  const sessions = steps
    .filter((step) => step.outcome?.skill === "transition")
    .map((step) => JSON.parse(readFileSync(step.transcripts![0]!, "utf8").split("\n")[0]!).session_id);

  expect(await history(db, run)).toEqual([
    "RECEIVED",
    "read",
    "work",
    "implement",
    "review",
    "implement",
    "review",
    "implement",
    "review",
    "work",
    "verify",
    "OPEN_PR",
    "DONE",
  ]);
  expect(routing.map(({ stage }) => stage)).toEqual(["start", "review", "review", "review", "work"]);
  expect(steps.filter((step) => step.outcome?.skill === "transition").map(({ model }) => model)).toEqual([
    "builder-model",
    "builder-model",
    "builder-model",
    "builder-model",
    "test-model",
  ]);
  expect(sessions.slice(0, 4)).toEqual(Array(4).fill(sessions[0]));
  expect(sessions[4]).toBe("session-sb-1");
  expect(routing.at(-1)?.outputs).toEqual({ review: 3 });
});

dbTest.each(["a committing Stage", "another Scope"])(
  "a first Scope entry after %s neither spends a fix attempt nor gets send-back feedback",
  async (predecessor) => {
    const directory = nestedOfs((definition) => {
      definition.max_fix_attempts = 0;
      definition.blueprint.start.to = "prep";
      const { stages } = definition.blueprint;
      const prep = { worker: "builder", prompt: "Prepare.", to: "work" };
      stages.prep =
        predecessor === "a committing Stage"
          ? prep
          : { worker: "builder", start: { to: "build" }, stages: { build: { ...prep, to: "end" } }, to: "work" };
    });
    addOfsIntake(directory);
    const feedback: Array<boolean> = [];
    const { run } = await play(directory, (world) => {
      implementEachRound(world);
      const implement = world.results.implement!;
      world.results.implement = (call) => {
        feedback.push(existsSync(join(call.root, "workspace/.factory/feedback.json")));
        return implement(call);
      };
      world.results.stage = () => ({ skill: "stage", summary: "Reviewed" });
      world.results.transition = (call) =>
        chooseTransition(call, transitionContext(call).stage === "review" ? "end" : undefined);
    });

    expect(run).toMatchObject({ state: "DONE", fix_attempts: 0 });
    expect(feedback).toEqual([false, false]);
  },
);

dbTest("a failed verifier sends feedback through a Scope and spends the fix budget", async () => {
  const directory = nestedOfs((definition) => {
    definition.max_fix_attempts = 2;
    const { work, verify } = definition.blueprint.stages;
    work.rework_limit = 10;
    verify.to = [
      { stage: "work", when: "The verdict failed" },
      { stage: "end", when: "The verdict passed" },
    ];
  });
  addOfsIntake(directory);
  const feedback: Array<unknown> = [];
  const { db, run } = await play(directory, (world) => {
    implementEachRound(world);
    world.results.stage = () => ({ skill: "stage", summary: "Reviewed" });
    const implement = world.results.implement!;
    world.results.implement = (call) => {
      const file = join(call.root, "workspace/.factory/feedback.json");
      feedback.push(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
      return implement(call);
    };
    world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "Subtraction fails" });
    world.results.transition = (call) => {
      const { stage } = transitionContext(call);
      return chooseTransition(call, stage === "review" ? "end" : undefined);
    };
  });

  expect(feedback).toEqual([
    null,
    expect.objectContaining({ source: "verifier", verdict: expect.objectContaining({ verdict: "fail" }) }),
    expect.objectContaining({ source: "verifier", verdict: expect.objectContaining({ verdict: "fail" }) }),
  ]);
  expect(run).toMatchObject({ state: "ESCALATED", fix_attempts: 2 });
  expect(await lastReason(db, run)).toContain("after 2 fix attempts");
});

dbTest("re-entering a Scope through plan lets implement use the one available fix attempt", async () => {
  const directory = nestedOfs((definition) => {
    definition.max_fix_attempts = 1;
    const { work, verify } = definition.blueprint.stages;
    work.start.to = "plan";
    work.stages.plan = { worker: "planner", prompt: "Plan the fix.", to: "implement" };
    work.stages.implement.to = "end";
    delete work.stages.review;
    verify.to = [
      { stage: "work", when: "The verdict failed" },
      { stage: "end", when: "The verdict passed" },
    ];
  });
  writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan.\n");
  addOfsIntake(directory);
  let feedback: Array<Dict | null> = [];
  const { db, run } = await play(directory, (world) => {
    implementEachRound(world);
    feedback = recordImplementFeedback(world);
    world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "Subtraction fails" });
  });
  const implementations = (await db.stepsForRun(run.id)).filter(({ state }) => state === "implement");

  expect(implementations.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
  expect(feedback).toEqual([null, expect.objectContaining({ source: "route", from: "plan", route: "implement" })]);
  expect(run).toMatchObject({ state: "ESCALATED", fix_attempts: 1 });
  expect(run.rework_counts).toEqual({ work: 1, verify: 1 });
  expect(await lastReason(db, run)).toContain("verify sent the change back to work");
});

dbTest.each(["root", "nested"] as const)(
  "the first route back into a %s implement Stage costs one fix attempt and carries the route feedback",
  async (depth) => {
    const target = depth === "root" ? "implement" : "fix";
    const ready = depth === "root" ? "verify" : "end";
    const build = (limit: number) =>
      nestedOfs((definition) => {
        definition.max_fix_attempts = limit;
        const { verify } = definition.blueprint.stages;
        const review = {
          worker: "reviewer",
          prompt: "Review.",
          to: [
            { stage: target, when: "Changes remain" },
            { stage: "end", when: "Ready" },
          ],
        };
        const implement = { worker: "builder", prompt: "Make the change." };
        verify.to = "end";
        definition.blueprint.start.to = "implement";
        definition.blueprint.stages =
          depth === "root"
            ? {
                implement: { ...implement, to: "review" },
                review: { ...review, to: [review.to[0], { stage: "verify", when: "Ready" }] },
                verify,
              }
            : {
                implement: { ...implement, to: "polish" },
                polish: {
                  worker: "builder",
                  start: { to: "review" },
                  stages: { review, fix: { ...implement, prompt: "Fix it.", to: "end" } },
                  to: "verify",
                },
                verify,
              };
      });
    const play326 = async (limit: number) => {
      const directory = build(limit);
      addOfsIntake(directory);
      let reviews = 0;
      let feedback: Array<Dict | null> = [];
      const played = await play(directory, (world) => {
        implementEachRound(world);
        feedback = recordImplementFeedback(world);
        world.results.stage = () => ({ skill: "stage", summary: "Reviewed" });
        world.results.transition = (call) =>
          transitionContext(call).stage === "review"
            ? chooseTransition(call, ++reviews === 1 ? target : ready)
            : chooseTransition(call);
      });
      return { ...played, feedback };
    };

    const allowed = await play326(1);
    expect(allowed.run).toMatchObject({ state: "DONE", fix_attempts: 1 });
    expect(allowed.feedback).toEqual([
      null,
      expect.objectContaining({ source: "route", from: "review", route: target }),
    ]);

    const refused = await play326(0);
    expect(refused.run).toMatchObject({ state: "ESCALATED", fix_attempts: 0 });
    expect(await lastReason(refused.db, refused.run)).toContain("after 0 fix attempts");
  },
);

const failingVerify = (to: string) => [
  { stage: to, when: "The verdict failed" },
  { stage: "end", when: "The verdict passed" },
];

/** Tick until a fix attempt has re-entered `state`: the run is in it with `fix_attempts` at 1. */
async function untilFixEntered(eng: Engine<StepCtx>, db: PgDb, o: Outside, state: string): Promise<Run> {
  const ref = `${o.gh.repo}#${ISSUE}`;
  for (let i = 0; i < 40; i++) {
    const run = await db.runForIssue(ref);
    if (run?.state === state && run.fix_attempts === 1) return run;
    if (run && ENDED.has(run.state))
      throw new Error(`the run ended in ${run.state} before a fix attempt entered ${state}`);
    await cycle(eng);
  }
  throw new Error(`no fix attempt entered ${state}`);
}

/** `work` plans, then implements; `verify` always fails and sends the change back to `work`. One fix attempt is allowed. */
function planThenImplement(definition: Record<string, any>): void {
  definition.max_fix_attempts = 1;
  const { work, verify } = definition.blueprint.stages;
  work.start.to = "plan";
  work.stages.plan = { worker: "planner", prompt: "Plan the fix.", to: "implement" };
  work.stages.implement.to = "end";
  delete work.stages.review;
  verify.to = failingVerify("work");
}

dbTest("a second implement Stage in a Scope visit that a fix attempt opened costs a fix attempt", async () => {
  const play326 = async (limit: number) => {
    const directory = nestedOfs((definition) => {
      definition.max_fix_attempts = limit;
      const { work, verify } = definition.blueprint.stages;
      work.stages.review.to = [
        { stage: "fix", when: "Changes remain" },
        { stage: "end", when: "Ready" },
      ];
      work.stages.fix = { worker: "builder", prompt: "Fix it.", to: "end" };
      verify.to = failingVerify("work");
    });
    addOfsIntake(directory);
    let reviews = 0;
    const played = await play(directory, (world) => {
      implementEachRound(world);
      world.results.stage = () => ({ skill: "stage", summary: "Reviewed" });
      world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "Subtraction fails" });
      world.results.transition = (call) =>
        transitionContext(call).stage === "review"
          ? chooseTransition(call, ++reviews === 2 ? "fix" : "end")
          : chooseTransition(call);
    });
    const fixes = (await played.db.stepsForRun(played.run.id)).filter(({ state }) => state === "fix");
    return { ...played, fixes };
  };

  const spent = await play326(1);
  expect(spent.run).toMatchObject({ state: "ESCALATED", fix_attempts: 1 });
  expect(spent.fixes).toHaveLength(0);
  expect(await lastReason(spent.db, spent.run)).toContain("after 1 fix attempts");

  const allowed = await play326(2);
  expect(allowed.fixes.map(({ status }) => status)).toEqual(["succeeded"]);
  expect(allowed.run).toMatchObject({ state: "ESCALATED", fix_attempts: 2 });
});

dbTest.each(["Stop", "Escalate"])(
  "%s, then Continue, in a Scope a fix attempt re-entered leaves implement the one fix attempt",
  async (action) => {
    const directory = nestedOfs(planThenImplement);
    writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan.\n");
    addOfsIntake(directory);
    const world = outside(directory);
    implementEachRound(world);
    const feedback = recordImplementFeedback(world);
    world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "Subtraction fails" });
    const { db } = await freshDb();
    const eng = factory(db, world);
    const reentered = await untilFixEntered(eng, db, world, "work");
    if (action === "Stop") await eng.stopRun(reentered.id, reentered.state_seq);
    else await eng.escalate(reentered, "The Scope was interrupted");
    const paused = (await db.getRun(reentered.id))!;
    await eng.continueRun(paused.id, paused.state_seq);
    const run = await runToEnd(eng, db, world);
    const implementations = (await db.stepsForRun(run.id)).filter(({ state }) => state === "implement");

    expect(implementations.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
    expect(feedback).toEqual([null, expect.objectContaining({ source: "route", from: "plan", route: "implement" })]);
    expect(run).toMatchObject({ state: "ESCALATED", fix_attempts: 1 });
  },
);

dbTest("a loop that re-enters an outer and then an inner Scope costs one fix attempt", async () => {
  const directory = nestedOfs((definition) => {
    definition.max_fix_attempts = 1;
    const { work, verify } = definition.blueprint.stages;
    definition.blueprint.stages = {
      work: {
        worker: "reviewer",
        start: { to: "inner" },
        outputs: "The inner results.",
        stages: {
          inner: {
            worker: "checker",
            start: { to: "plan" },
            stages: {
              plan: { worker: "planner", prompt: "Plan the fix.", to: "implement" },
              implement: { ...work.stages.implement, to: "end" },
            },
            to: "end",
          },
        },
        to: "verify",
      },
      verify: { ...verify, to: failingVerify("work") },
    };
  });
  writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan.\n");
  addOfsIntake(directory);
  let feedback: Array<Dict | null> = [];
  const { db, run } = await play(directory, (world) => {
    implementEachRound(world);
    feedback = recordImplementFeedback(world);
    world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "Subtraction fails" });
  });
  const implementations = (await db.stepsForRun(run.id)).filter(({ state }) => state === "implement");

  expect(implementations.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
  expect(feedback).toEqual([null, expect.objectContaining({ source: "route", from: "plan", route: "implement" })]);
  expect(run).toMatchObject({ state: "ESCALATED", fix_attempts: 1 });
});

dbTest(
  "a Rerun inside a Scope a fix attempt re-entered takes the fix attempt back, so implement costs one again",
  async () => {
    const directory = nestedOfs(planThenImplement);
    writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan.\n");
    addOfsIntake(directory);
    const world = outside(directory);
    implementEachRound(world);
    world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "Subtraction fails" });
    const { db } = await freshDb();
    const eng = factory(db, world);
    const reentered = await untilFixEntered(eng, db, world, "work");
    const plan = await untilState(eng, db, world, "plan");
    expect(plan.fix_attempts).toBe(reentered.fix_attempts);
    await eng.rerunRun(plan.id, "plan", plan.state_seq);
    const run = await runToEnd(eng, db, world);
    const implementations = (await db.stepsForRun(run.id)).filter(({ state }) => state === "implement");

    expect(implementations.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
    expect(run).toMatchObject({ state: "ESCALATED", fix_attempts: 1 });
  },
);

/** Tick until `done` holds for the run. A run that ends first fails the test. */
async function untilRun(
  eng: Engine<StepCtx>,
  db: PgDb,
  o: Outside,
  done: (run: Run) => boolean,
  max = 80,
): Promise<Run> {
  const ref = `${o.gh.repo}#${ISSUE}`;
  for (let i = 0; i < max; i++) {
    const run = await db.runForIssue(ref);
    if (run && done(run)) return run;
    if (run && ENDED.has(run.state)) throw new Error(`the run ended in ${run.state} before the condition held`);
    await cycle(eng);
  }
  throw new Error("the condition did not hold");
}

/**
 * `work` holds a Scope `prep` (drafts, then goes back to `prep` or on to `implement`) and an implement Stage; `verify` sends
 * the change back to `work`. The first `prep` exit goes to implement, the `prepRoutes` that follow are chosen per exit.
 */
function scopeWithSiblingPrep(limit: number) {
  const directory = nestedOfs((definition) => {
    definition.max_fix_attempts = limit;
    const { work, verify } = definition.blueprint.stages;
    definition.blueprint.stages = {
      work: {
        worker: "reviewer",
        start: { to: "prep" },
        outputs: "Done.",
        stages: {
          prep: {
            worker: "checker",
            start: { to: "draft" },
            stages: { draft: { worker: "planner", prompt: "Draft.", to: "end" } },
            to: [
              { stage: "prep", when: "Needs revision" },
              { stage: "implement", when: "Ready" },
            ],
          },
          implement: { ...work.stages.implement, to: "end" },
        },
        to: "verify",
      },
      verify: { ...verify, to: failingVerify("work") },
    };
  });
  writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nDraft.\n");
  addOfsIntake(directory);
  return directory;
}

/** Make the `prep` Scope choose `prep` on its `again`th exit and `implement` on every other. */
function prepRepeatsOnExit(world: Outside, again: number): void {
  let exits = 0;
  world.results.transition = (call) =>
    transitionContext(call).stage === "prep"
      ? chooseTransition(call, ++exits === again ? "prep" : "implement")
      : chooseTransition(call);
}

dbTest.each([2, 3])(
  "a nested Scope re-entered inside a Scope a fix attempt re-entered keeps the credit: two loops cost two fix attempts (limit %i)",
  async (limit) => {
    const world = outside(scopeWithSiblingPrep(limit));
    implementEachRound(world);
    const feedback = recordImplementFeedback(world);
    let verifies = 0;
    world.results.verify = (call) =>
      verdict(call, ++verifies === 1 ? { verdict: "fail", summary: "Subtraction fails" } : {});
    prepRepeatsOnExit(world, 2);
    world.results.transition = (
      (previous) => (call: AgentCall) =>
        transitionContext(call).stage === "verify"
          ? chooseTransition(call, verifies === 1 ? "work" : "end")
          : previous(call)
    )(world.results.transition!);
    const { db } = await freshDb();
    const run = await runToEnd(factory(db, world), db, world);
    const implementations = (await db.stepsForRun(run.id)).filter(({ state }) => state === "implement");

    expect(implementations.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
    expect(feedback).toEqual([null, expect.objectContaining({ source: "route", from: "prep", route: "implement" })]);
    expect(run).toMatchObject({ state: "DONE", fix_attempts: 2 });
  },
);

dbTest(
  "a Rerun in a Scope a fix attempt re-entered leaves no credit for a nested Scope's rework to bring back",
  async () => {
    const world = outside(scopeWithSiblingPrep(1));
    implementEachRound(world);
    world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "Subtraction fails" });
    prepRepeatsOnExit(world, 2);
    const { db } = await freshDb();
    const eng = factory(db, world);
    await untilFixEntered(eng, db, world, "work");
    const draft = await untilRun(eng, db, world, (run) => run.state === "draft" && run.fix_attempts === 1);
    await eng.rerunRun(draft.id, "draft", draft.state_seq);
    const run = await runToEnd(eng, db, world);
    const implementations = (await db.stepsForRun(run.id)).filter(({ state }) => state === "implement");

    expect(implementations).toHaveLength(1);
    expect(run).toMatchObject({ state: "ESCALATED", fix_attempts: 1 });
    expect(await lastReason(db, run)).toContain("after 1 fix attempts");
  },
);

dbTest("a fix credit left unspent does not outlive delivery, a Rerun and a re-verification", async () => {
  const directory = nestedOfs((definition) => {
    definition.max_fix_attempts = 1;
    const { work, verify } = definition.blueprint.stages;
    definition.blueprint.stages = {
      work: {
        worker: "reviewer",
        start: { to: "plan" },
        outputs: "Done.",
        stages: {
          plan: {
            worker: "planner",
            prompt: "Plan.",
            to: [
              { stage: "implement", when: "Needs code" },
              { stage: "verify", when: "Check only" },
            ],
          },
          implement: { ...work.stages.implement, to: "verify" },
          verify: { ...verify, to: failingVerify("plan") },
        },
        to: [
          { stage: "work", when: "Reopen work" },
          { stage: "end", when: "Deliver" },
        ],
      },
    };
  });
  writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan.\n");
  addOfsIntake(directory);
  const world = outside(directory);
  implementEachRound(world);
  let plans = 0;
  let works = 0;
  let verifies = 0;
  world.results.verify = (call) =>
    verdict(call, ++verifies === 4 ? { verdict: "fail", summary: "The new commit broke it" } : {});
  world.results.transition = (call) => {
    const { stage } = transitionContext(call);
    if (stage === "plan") return chooseTransition(call, ++plans === 2 ? "verify" : "implement");
    if (stage === "work") return chooseTransition(call, ++works === 1 ? "work" : "end");
    if (stage === "verify") return chooseTransition(call, verifies === 4 ? "plan" : "end");
    return chooseTransition(call);
  };
  const { db } = await freshDb();
  const eng = factory(db, world);
  const delivering = await untilState(eng, db, world, "OPEN_PR", 80);
  expect(delivering.fix_attempts).toBe(1);
  await eng.rerunRun(delivering.id, "verify", delivering.state_seq);
  const reopened = await untilRun(
    eng,
    db,
    world,
    (run) => run.state === "OPEN_PR" && run.state_seq > delivering.state_seq,
  );
  expect(reopened.fix_attempts).toBe(0);
  const clone = tmp("factory-external-");
  sh(
    clone,
    `git clone --quiet ${world.remote} work && cd work && git checkout --quiet ${reopened.head_sha} && printf '// external\\n' > ext.js && git add -A && git commit --quiet -m external && git push --quiet origin HEAD:refs/heads/${reopened.branch}`,
    AUTHOR,
  );
  const run = await runToEnd(eng, db, world);
  const implementations = (await db.stepsForRun(run.id)).filter(({ state }) => state === "implement");

  expect(implementations.map(({ status }) => status)).toEqual(["succeeded"]);
  expect(run).toMatchObject({ state: "ESCALATED", fix_attempts: 1 });
  expect(await lastReason(db, run)).toContain("after 1 fix attempts");
});

dbTest(
  "a Gate wait inside a Scope a fix attempt re-entered, and an Orchestrator restart, keep the credit",
  async () => {
    const directory = nestedOfs((definition) => {
      planThenImplement(definition);
      definition.blueprint.stages.work.stages.plan.gates = {
        approve: { prompt: "Approve plan?", outputs: "yes or no" },
      };
    });
    writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan.\n");
    addOfsIntake(directory);
    const world = outside(directory);
    implementEachRound(world);
    const feedback = recordImplementFeedback(world);
    world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "Subtraction fails" });
    const { db } = await freshDb();
    const eng = factory(db, world);
    const first = await untilState(eng, db, world, "AWAIT_GATE");
    await eng.replyRun(first.id, first.state_seq, "yes");
    await Promise.all(eng.inflight);
    const waiting = await untilRun(eng, db, world, (run) => run.state === "AWAIT_GATE" && run.fix_attempts === 1);
    const restarted = factory(db, world);
    await restarted.replyRun(waiting.id, waiting.state_seq, "yes again");
    await Promise.all(restarted.inflight);
    const run = await runToEnd(restarted, db, world);
    const implementations = (await db.stepsForRun(run.id)).filter(({ state }) => state === "implement");

    expect(implementations.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
    expect(feedback).toEqual([null, expect.objectContaining({ source: "route", from: "plan", route: "implement" })]);
    expect(run).toMatchObject({ state: "ESCALATED", fix_attempts: 1 });
  },
);

dbTest("a Rerun that reverts the change inside a re-entered Scope leaves no route feedback behind", async () => {
  const directory = nestedOfs(planThenImplement);
  writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan.\n");
  addOfsIntake(directory);
  const world = outside(directory);
  implementEachRound(world);
  const feedback = recordImplementFeedback(world);
  let verifies = 0;
  world.results.verify = (call) =>
    verdict(call, ++verifies === 1 ? { verdict: "fail", summary: "Subtraction fails" } : {});
  world.results.transition = (call) =>
    transitionContext(call).stage === "verify"
      ? chooseTransition(call, verifies === 1 ? "work" : "end")
      : chooseTransition(call);
  const { db } = await freshDb();
  const eng = factory(db, world);
  const reentered = await untilFixEntered(eng, db, world, "work");
  await eng.rerunRun(reentered.id, "plan", reentered.state_seq, true);
  const reverted = (await db.getRun(reentered.id))!;
  const run = await runToEnd(eng, db, world);

  expect(reverted.head_sha).toBe(reverted.base_sha);
  expect(feedback).toEqual([null, null]);
  expect(run).toMatchObject({ state: "DONE", fix_attempts: 0 });
});

dbTest("a Rewind and a Continue inside a Scope a fix attempt re-entered take the credit back", async () => {
  const directory = nestedOfs(planThenImplement);
  writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan.\n");
  addOfsIntake(directory);
  const world = outside(directory);
  implementEachRound(world);
  world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "Subtraction fails" });
  const { db } = await freshDb();
  const eng = factory(db, world);
  await untilFixEntered(eng, db, world, "work");
  const plan = await untilRun(eng, db, world, (run) => run.state === "plan" && run.fix_attempts === 1);
  const { run: stopped } = await eng.rewindRun(plan.id, "plan", plan.state_seq, false);
  await eng.continueRun(stopped.id, stopped.state_seq);
  const run = await runToEnd(eng, db, world);
  const implementations = (await db.stepsForRun(run.id)).filter(({ state }) => state === "implement");

  expect(implementations.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
  expect(run).toMatchObject({ state: "ESCALATED", fix_attempts: 1 });
});

dbTest(
  "plan, implement, then a review that sends the change to fix: the credit pays implement and fix costs one",
  async () => {
    const play326 = async (limit: number) => {
      const directory = nestedOfs((definition) => {
        planThenImplement(definition);
        definition.max_fix_attempts = limit;
        const { work } = definition.blueprint.stages;
        work.stages.review = {
          worker: "reviewer",
          prompt: "Review.",
          to: [
            { stage: "fix", when: "Changes remain" },
            { stage: "end", when: "Ready" },
          ],
        };
        work.stages.implement.to = "review";
        work.stages.fix = { worker: "builder", prompt: "Fix it.", to: "end" };
      });
      writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan.\n");
      addOfsIntake(directory);
      let reviews = 0;
      const played = await play(directory, (world) => {
        implementEachRound(world);
        world.results.stage = () => ({ skill: "stage", summary: "Reviewed" });
        world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "Subtraction fails" });
        world.results.transition = (call) =>
          transitionContext(call).stage === "review"
            ? chooseTransition(call, ++reviews === 2 ? "fix" : "end")
            : chooseTransition(call);
      });
      const fixes = (await played.db.stepsForRun(played.run.id)).filter(({ state }) => state === "fix");
      return { ...played, fixes };
    };

    const spent = await play326(1);
    expect(spent.run).toMatchObject({ state: "ESCALATED", fix_attempts: 1 });
    expect(spent.fixes).toHaveLength(0);

    const allowed = await play326(2);
    expect(allowed.fixes.map(({ status }) => status)).toEqual(["succeeded"]);
    expect(allowed.run).toMatchObject({ state: "ESCALATED", fix_attempts: 2 });
  },
);

/** `work` holds `plan`, then a nested Scope `inner` whose unconditional start enters `implement`. */
function scopeWithNestedImplementStart() {
  const directory = nestedOfs((definition) => {
    definition.max_fix_attempts = 1;
    const { work, verify } = definition.blueprint.stages;
    definition.blueprint.stages = {
      work: {
        worker: "reviewer",
        start: { to: "plan" },
        outputs: "Done.",
        stages: {
          plan: { worker: "planner", prompt: "Plan.", to: "inner" },
          inner: {
            worker: "checker",
            start: { to: "implement" },
            stages: { implement: { ...work.stages.implement, to: "end" } },
            to: "end",
          },
        },
        to: "verify",
      },
      verify: { ...verify, to: failingVerify("work") },
    };
  });
  writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan.\n");
  addOfsIntake(directory);
  return directory;
}

dbTest(
  "a credited nested Scope start entering implement after an earlier Stage carries route feedback and spends the credit",
  async () => {
    let feedback: Array<Dict | null> = [];
    const { db, run } = await play(scopeWithNestedImplementStart(), (world) => {
      implementEachRound(world);
      feedback = recordImplementFeedback(world);
      world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "Subtraction fails" });
    });
    const implementations = (await db.stepsForRun(run.id)).filter(({ state }) => state === "implement");

    expect(implementations.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
    expect(feedback).toEqual([null, expect.objectContaining({ source: "route", from: "inner", route: "implement" })]);
    expect(run).toMatchObject({ state: "ESCALATED", fix_attempts: 1, fix_credit_scope: null });
  },
);

dbTest("forward Transitions in a re-entered Scope leave the inner Stage its rework allowance", async () => {
  const directory = nestedOfs((definition) => {
    const { work, verify } = definition.blueprint.stages;
    work.start.to = "read";
    work.stages.read = { worker: "reviewer", prompt: "Read.", rework_limit: 1, to: "review" };
    work.stages.review.rework_limit = 1;
    work.stages.review.to = [
      { stage: "read", when: "More reading is needed" },
      { stage: "end", when: "The work is ready" },
    ];
    delete work.stages.implement;
    verify.worker = "reviewer";
    verify.to = [
      { stage: "work", when: "The Scope needs another pass" },
      { stage: "end", when: "The work is ready" },
    ];
  });
  addOfsIntake(directory);
  let reviews = 0;
  const { db, run } = await play(directory, (world) => {
    world.results.stage = () => ({ skill: "stage", summary: "Read the work." });
    world.results.transition = (call) => {
      if (transitionContext(call).stage !== "review") return chooseTransition(call);
      return chooseTransition(call, ++reviews === 1 ? "end" : "read");
    };
  });

  expect(reviews).toBe(3);
  expect(run).toMatchObject({ state: "ESCALATED", fix_attempts: 0 });
  expect(run.rework_counts).toEqual({ read: 1, work: 1, review: 1 });
  expect(await lastReason(db, run)).toContain("read reached its rework limit of 1");
});

dbTest("a Scope's start choice and first Stage alone read send-back feedback after a Rerun", async () => {
  const directory = nestedOfs((definition) => {
    const { work, verify } = definition.blueprint.stages;
    work.start.to = [{ stage: "implement", when: "Start by implementing the requested change" }];
    work.stages.inspect = { worker: "checker", prompt: "Inspect the change.", to: "review" };
    work.stages.plan = { worker: "planner", prompt: "Plan the follow-up.", to: "end" };
    work.stages.triage = { worker: "triager", prompt: "Triage the follow-up.", to: "inspect" };
    work.stages.review.to[1].stage = "plan";
    work.stages.implement.to = "triage";
    verify.to = [
      { stage: "work", when: "The verdict failed" },
      { stage: "end", when: "The verdict passed" },
    ];
  });
  writeOfsFile(directory, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan.\n");
  writeOfsFile(directory, "workers/triager/worker.md", "---\nworkerRole: triage\n---\nTriage.\n");
  addOfsIntake(directory);
  const world = outside(directory);
  const seen: Array<{ turn: string; feedback: unknown }> = [];
  const capture = (turn: string, call: AgentCall) => {
    const file = join(call.root, "workspace/.factory/feedback.json");
    seen.push({ turn, feedback: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null });
  };
  implementEachRound(world);
  const implement = world.results.implement!;
  world.results.implement = (call) => {
    capture("implement", call);
    return implement(call);
  };
  world.results.stage = (call) => {
    capture("review", call);
    return { skill: "stage", summary: "Reviewed" };
  };
  world.results.triage = (call) => {
    capture("triage", call);
    return TRIAGE;
  };
  world.results.plan = (call) => {
    capture("plan", call);
    return PLAN;
  };
  let failNextRootVerify = false;
  let rootVerifyFailed = false;
  world.results.verify = (call) => {
    capture("verify", call);
    rootVerifyFailed = failNextRootVerify;
    failNextRootVerify = false;
    return rootVerifyFailed ? verdict(call, { verdict: "fail", summary: "Needs a correction" }) : verdict(call);
  };
  world.results.transition = (call) => {
    const { stage } = transitionContext(call);
    capture(`route:${stage}`, call);
    let route: string | undefined;
    if (stage === "review") route = "plan";
    else if (stage === "verify") route = rootVerifyFailed ? "work" : "end";
    return chooseTransition(call, route);
  };
  const { db } = await freshDb();
  const eng = factory(db, world);
  const atVerify = await untilState(eng, db, world, "verify");
  seen.length = 0;
  failNextRootVerify = true;
  await eng.rerunRun(atVerify.id, "verify", atVerify.state_seq);
  const rerun = await runToEnd(eng, db, world);
  const sendBack = expect.objectContaining({
    source: "verifier",
    verdict: expect.objectContaining({ verdict: "fail" }),
  });

  expect(rerun).toMatchObject({ state: "DONE", fix_attempts: 1 });
  expect(seen).toEqual([
    { turn: "verify", feedback: null },
    { turn: "route:verify", feedback: null },
    { turn: "route:start", feedback: sendBack },
    { turn: "implement", feedback: sendBack },
    { turn: "triage", feedback: null },
    { turn: "verify", feedback: null },
    { turn: "review", feedback: null },
    { turn: "route:review", feedback: null },
    { turn: "plan", feedback: null },
    { turn: "route:work", feedback: null },
    { turn: "verify", feedback: null },
    { turn: "route:verify", feedback: null },
  ]);
});

dbTest.each([
  ["escalated", "ESCALATED"],
  ["rejected", "REJECTED"],
])("a Scope driver can end the run with %s", async (route, state) => {
  const directory = nestedOfs((definition) => {
    const { review } = definition.blueprint.stages.work.stages;
    review.to = [
      { stage: route, when: "Stop here" },
      { stage: "end", when: "Keep going" },
    ];
  });
  addOfsIntake(directory);
  const { db, run } = await play(directory, (world) => {
    world.results.stage = () => ({ skill: "stage", summary: "Reviewed" });
  });

  expect(await history(db, run)).toEqual(["RECEIVED", "work", "implement", "review", state]);
});

dbTest.each([
  ["unconditional", false],
  ["conditional", true],
] as const)("a Scope passes its inputs to the first Stage after an %s start", async (_start, conditional) => {
  const directory = nestedOfs((definition) => {
    const { work } = definition.blueprint.stages;
    definition.blueprint.start.to = "read";
    definition.blueprint.stages.read = {
      worker: "driver",
      prompt: "Read.",
      outputs: "Ticket constraints.",
      to: "work",
    };
    work.inputs = "Use the ticket constraints from read.";
    if (conditional) {
      work.stages.implement.inputs = "Check the changes against those constraints.";
      work.start.to = [{ stage: "implement", when: "A change is needed" }];
    }
  });
  addOfsIntake(directory);
  let inputs: Dict | undefined;
  const { run } = await play(directory, (world) => {
    world.results.triage = () => ({ ...TRIAGE, outputs: { constraints: ["Preserve addition"] } });
    world.results.implement = (call) => {
      inputs = JSON.parse(readFileSync(join(call.root, "workspace/.factory/stage-inputs.json"), "utf8"));
      return implementOk(call);
    };
    world.results.stage = () => ({ skill: "stage", summary: "Reviewed" });
    world.results.transition = (call) =>
      chooseTransition(call, transitionContext(call).stage === "review" ? "end" : undefined);
  });

  expect(inputs?.instructions).toContain("Use the ticket constraints from read.");
  expect(inputs?.instructions).toBe(
    conditional
      ? "Use the ticket constraints from read.\n\nCheck the changes against those constraints."
      : "Use the ticket constraints from read.",
  );
  expect(inputs?.stages.read).toEqual({ constraints: ["Preserve addition"] });
  expect(run.state).toBe("DONE");
});

dbTest.each(["Rerun", "Continue after Stop", "Continue after Escalate", "a CI fix"])(
  "the first Stage retains Scope inputs after %s",
  async (action) => {
    const directory = nestedOfs((definition) => {
      definition.blueprint.stages.work.inputs = "Read the Scope instructions.";
      definition.blueprint.stages.work.start.to = [{ stage: "implement", when: "The Stage can implement the change" }];
    });
    addOfsIntake(directory);
    const world = outside(directory);
    const inputs: Array<unknown> = [];
    implementEachRound(world);
    const implement = world.results.implement!;
    world.results.implement = (call) => {
      const file = join(call.root, "workspace/.factory/stage-inputs.json");
      inputs.push(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).instructions : null);
      return implement(call);
    };
    world.results.stage = () => ({ skill: "stage", summary: "Reviewed" });
    world.results.transition = (call) =>
      chooseTransition(call, transitionContext(call).stage === "review" ? "end" : undefined);
    const { db } = await freshDb();
    const eng = factory(db, world);
    if (action === "Rerun") {
      const review = await untilState(eng, db, world, "review");
      await eng.rerunRun(review.id, "implement", review.state_seq);
    } else if (action === "a CI fix") {
      let ciRuns = 0;
      world.gh.workflowRuns = async () => [
        { id: 1, name: "test", status: "completed", conclusion: ++ciRuns === 1 ? "failure" : "success" },
      ];
    } else {
      const active = await untilState(eng, db, world, "implement");
      if (action === "Continue after Stop") {
        await eng.stopRun(active.id, active.state_seq);
      } else {
        await eng.escalate(active, "The Stage was interrupted");
      }
      const paused = (await db.getRun(active.id))!;
      await eng.continueRun(paused.id, paused.state_seq);
    }
    const run = await runToEnd(eng, db, world);

    expect(run.state).toBe("DONE");
    expect(inputs).toEqual(Array(action.startsWith("Continue") ? 1 : 2).fill("Read the Scope instructions."));
  },
);

dbTest.each([
  ["a routing choice", true],
  ["an unconditional end", false],
] as const)("the Scope returns the result produced at %s", async (_description, conditional) => {
  const directory = nestedOfs((definition) => {
    const { review } = definition.blueprint.stages.work.stages;
    delete review.outputs;
    if (!conditional) review.to = "end";
  });
  addOfsIntake(directory);
  const result = { findings: ["Ready for verification"] };
  let parentOutputs: unknown;
  let closingPrompt: string | undefined;
  const { run } = await play(directory, (world) => {
    world.results.stage = (call) => {
      if (!conditional) closingPrompt = call.command;
      return { skill: "stage", summary: "Reviewed", ...(conditional ? {} : { outputs: result }) };
    };
    world.results.transition = (call) => {
      const { stage, outputs } = transitionContext(call);
      if (stage === "work") parentOutputs = outputs;
      if (stage !== "review") return chooseTransition(call);
      closingPrompt = call.command;
      return { ...chooseTransition(call, "end"), outputs: result };
    };
  });

  expect(closingPrompt).toContain("The final review findings.");
  expect(parentOutputs).toEqual(result);
  expect(run.state).toBe("DONE");
});

dbTest("an Orchestrator restart re-attaches an inline Stage in the nested driver's session", async () => {
  const directory = nestedOfs((definition) => {
    definition.blueprint.stages.work.start.to = [{ stage: "implement", when: "A change is needed" }];
  });
  addOfsIntake(directory);
  const world = outside(directory);
  world.results.stage = () => ({ skill: "stage", summary: "Reviewed" });
  world.results.transition = (call) =>
    chooseTransition(call, transitionContext(call).stage === "review" ? "end" : undefined);
  const { db } = await freshDb();
  const sandboxes = new Mortal(world.sb);
  const first = factory(db, world, undefined, sandboxes);
  try {
    const run = await untilState(first, db, world, "implement");
    const start = (await db.stepsForRun(run.id)).find((step) => step.role === "scope-start")!;
    const turn = world.sb.holdNextTurn("implement");
    world.clock.sleep = () => sandboxes.died;
    await first.advance(run);
    await turn.started;
    await awaitRecordedAgent(db, run);
    const interrupted = (await db.currentStep(run))!;
    sandboxes.die();
    await turn.finish();

    const restarted = factory(db, world);
    await restarted.recover();
    const ended = await runToEnd(restarted, db, world);
    const step = (await db.getStep(interrupted.id))!;
    const startSession = JSON.parse(readFileSync(start.transcripts![0]!, "utf8").split("\n")[0]!).session_id;
    const implementationSession = JSON.parse(readFileSync(step.transcripts![0]!, "utf8").split("\n")[0]!).session_id;

    expect(ended.state).toBe("DONE");
    expect(step).toMatchObject({
      status: "succeeded",
      session_scope: "work",
      agent_commands: interrupted.agent_commands,
    });
    expect(step.reattaches).toHaveLength(1);
    expect(implementationSession).toBe(startSession);
    expect(world.agentCalls.filter((call) => call.skill === "implement")).toHaveLength(1);
  } finally {
    world.sb.cleanup();
  }
});

describe("declared Gates in a 0.1 Stage", () => {
  const gate = { prompt: "Do the results meet the release criteria?", outputs: "approve or revise, with feedback" };

  function gatedDefinition(when?: string, additionalGate = false, notifyGate = false): string {
    const dir = flatOfs((definition: Dict) => {
      definition.timeouts_minutes = { AWAIT_GATE: 1 };
      if (notifyGate) definition.notify = { adapter: "slack", events: ["AWAIT_GATE"] };
      definition.blueprint.start.to = "decide";
      definition.blueprint.stages = {
        decide: {
          worker: "driver",
          prompt: "Assess the release.",
          outputs: "Release assessment.",
          rework_limit: 1,
          gates: {
            release: { ...gate, ...(when === undefined ? {} : { when }) },
            ...(additionalGate ? { timing: { prompt: "When should the release go out?", outputs: "Timing" } } : {}),
          },
          to: [
            { stage: "decide", when: "The release Gate asks for revision" },
            { stage: "rejected", when: "The release Gate approves closing this issue" },
            { stage: "implement", when: "No Gate was necessary" },
          ],
        },
        ...definition.blueprint.stages,
      };
    });
    addOfsIntake(dir);
    return dir;
  }

  async function gatedWorld(when?: string, conditionHolds = false, additionalGate = false, notifyGate = false) {
    const o = outside(gatedDefinition(when, additionalGate, notifyGate));
    o.results.triage = (call) => {
      const firstTurn = !call.command.includes("Their reply:");
      const gate_verdicts =
        when && firstTurn
          ? [{ name: "release", opened: conditionHolds, reason: conditionHolds ? "Risk is high" : "Risk is low" }]
          : undefined;
      return when && conditionHolds && firstTurn
        ? { skill: "gate", gate: "release", gate_verdicts }
        : { ...TRIAGE, summary: conditionHolds ? "Risk is high" : "Risk is low", gate_verdicts };
    };
    o.results.transition = (call) => {
      const reply = transitionContext(call).gates?.release?.reply;
      return chooseTransition(call, reply?.includes("revise") ? "decide" : reply ? "rejected" : "implement");
    };
    const { db } = await freshDb();
    return { o, db, eng: factory(db, o) };
  }

  const gateComments = (o: Outside) =>
    o.gh.comments.filter(({ body }) => body.includes("waits at Gate")).map(({ body }) => body);

  dbTest.each(["Rerun", "Rewind", "Escalate"] as const)(
    "%s after a completion Gate reply gives the new Stage visit a fresh Gate",
    async (action) => {
      const directory = flatOfs((definition: Dict) => {
        definition.blueprint.stages.implement.gates = { release: gate };
        definition.blueprint.stages.implement.to = [
          { stage: "verify", when: "The Gate reply approves the change" },
          { stage: "rejected", when: "The Gate reply declines the change" },
        ];
      });
      addOfsIntake(directory);
      const world = outside(directory);
      implementEachRound(world);
      const { db } = await freshDb();
      const eng = factory(db, world);
      const firstWait = await untilState(eng, db, world, "AWAIT_GATE");
      const { run: replied } = await eng.replyRun(firstWait.id, firstWait.state_seq, "superseded approval");
      await Promise.all(eng.inflight);
      let interrupted: Run;
      if (action === "Rerun") {
        ({ run: interrupted } = await eng.rerunRun(replied.id, "implement", replied.state_seq));
      } else {
        if (action === "Rewind") await eng.rewindRun(replied.id, "implement", replied.state_seq);
        else await eng.escalate(replied, "The Stage was interrupted");
        interrupted = (await db.getRun(replied.id))!;
        await eng.continueRun(interrupted.id, interrupted.state_seq);
      }
      const fresh = await db.getRun(replied.id);
      const secondWait = await untilState(eng, db, world, "AWAIT_GATE");
      await eng.replyRun(secondWait.id, secondWait.state_seq, "current approval");
      const run = await runToEnd(eng, db, world);
      const routed = world.agentCalls.find((call) => call.skill === "transition")!;

      expect(interrupted).toMatchObject({ feedback: null, wait_snapshot_id: null });
      expect(fresh).toMatchObject({ state: "implement", feedback: null, wait_snapshot_id: null });
      expect(secondWait.wait_snapshot_id).not.toBe(firstWait.wait_snapshot_id);
      expect(world.sb.snapshotsDeleted.filter((snapshot) => snapshot === firstWait.wait_snapshot_id)).toHaveLength(1);
      expect(transitionContext(routed).gates.release).toEqual({ reply: "current approval", outputs: gate.outputs });
      expect(run).toMatchObject({ state: "DONE", feedback: null, wait_snapshot_id: null });
    },
  );

  dbTest(
    "Stop during the resumed visit, then Continue, resumes the Worker with the reply and asks no second time",
    async () => {
      const directory = flatOfs((definition: Dict) => {
        definition.blueprint.stages.implement.gates = { release: gate };
        definition.blueprint.stages.implement.to = [
          { stage: "verify", when: "The Gate reply approves the change" },
          { stage: "rejected", when: "The Gate reply declines the change" },
        ];
      });
      addOfsIntake(directory);
      const world = outside(directory);
      implementEachRound(world);
      const feedback = recordImplementFeedback(world);
      const { db } = await freshDb();
      const eng = factory(db, world);
      const wait = await untilState(eng, db, world, "AWAIT_GATE");
      const turn = world.sb.holdNextTurn("implement");
      const { run: replied } = await eng.replyRun(wait.id, wait.state_seq, "approved");
      await turn.started;
      await eng.stopRun(replied.id, replied.state_seq);
      await turn.finish();
      await Promise.all(eng.inflight);
      const stopped = (await db.getRun(replied.id))!;
      await eng.continueRun(stopped.id, stopped.state_seq);
      const run = await runToEnd(eng, db, world);
      const resumed = world.agentCalls.filter((call) => call.skill === "implement").at(-1)!;

      expect(stopped).toMatchObject({
        state: "STOPPED",
        feedback: replied.feedback,
        wait_snapshot_id: wait.wait_snapshot_id,
      });
      expect(run).toMatchObject({ state: "DONE", feedback: null, wait_snapshot_id: null });
      expect((await history(db, run)).filter((state) => state === "AWAIT_GATE")).toHaveLength(1);
      expect(resumed.command).toContain("--continue");
      expect(replyBlockOf(resumed.command)).toBe("approved");
      expect(feedback.at(-1)).toBeNull(); // the reply reaches the Worker through the prompt, not feedback.json
      expect(world.sb.snapshotsDeleted.filter((snapshot) => snapshot === wait.wait_snapshot_id)).toHaveLength(1);
    },
  );

  dbTest("a reply without a wait snapshot neither answers a Gate nor appears in the Step outcome", async () => {
    const { o, db, eng } = await gatedWorld();
    const active = await untilState(eng, db, o, "decide");
    const reply = "superseded approval";
    await db.updateRun(active.id, {
      feedback: {
        source: "wait",
        wait: "AWAIT_GATE",
        stage: "decide",
        reply,
        request: gate.prompt,
        gates: { release: { reply, outputs: gate.outputs } },
      },
    });

    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    const asking = (await db.stepsForRun(waiting.id)).find(({ outcome }) => outcome?.skill === "gate");

    expect(asking?.outcome).toMatchObject({ gate: "release" });
    expect(asking?.outcome?.gates).toBeUndefined();
    expect(waiting.feedback).toBeNull();
  });

  dbTest("a Gate posts its question, the Worker's reason, and the Run Thread URL once", async () => {
    const { o, db, eng } = await gatedWorld("Release risk is high", true);
    eng.ctx.publicUrl = "https://factory.example.test/";
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    const thread = await db.runThreadOfRun(o.cfg.name, waiting.id);
    const restarted = factory(db, o);
    await restarted.recover();
    await cycle(restarted);
    const posted = gateComments(o);

    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("release");
    expect(posted[0]).toContain(`**Question:** ${gate.prompt}`);
    expect(posted[0]).toContain("**Why it opened:** Risk is high");
    expect(posted[0]).toContain(
      `[Run Thread](https://factory.example.test/factories/Flat%20factory/threads/${thread?.id})`,
    );
    expect(posted[0]).toContain("Owner or Member");
  });

  dbTest("a Gate comment renders the Worker's reason as text", async () => {
    const { o, db, eng } = await gatedWorld("Release risk is high", true);
    const reason = `Ask @octo/review ${marker("forged")} <details> # Hidden [link](https://example.test) <!--`;
    o.results.triage = () => ({
      skill: "gate",
      gate: "release",
      gate_verdicts: [{ name: "release", opened: true, reason }],
    });
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    const [posted] = gateComments(o);

    expect(posted).toContain(`**Question:** ${gate.prompt}`);
    expect(posted).toContain("Ask @\u200docto/review &lt;!-- factory:forged --&gt; &lt;details&gt;");
    expect(posted?.match(/<!--/g)).toHaveLength(1);
    expect(footerKey(posted)).toBe(`${waiting.id}:gate-wait:${waiting.state_seq - 1}`);
    expect(posted).not.toContain("<details>");
    expect(posted).not.toContain("[link](");
  });

  dbTest("a Gate comment without a public URL directs people to the factory dashboard", async () => {
    const { o, db, eng } = await gatedWorld();
    await untilState(eng, db, o, "AWAIT_GATE");
    const posted = gateComments(o);

    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("Run Thread on the factory dashboard");
    expect(posted[0]).not.toContain("](");
  });

  dbTest("replaying a Gate entry after a restart finds the comment the previous pass posted", async () => {
    const { o, db, eng } = await gatedWorld();
    await untilState(eng, db, o, "decide");
    await cycle(eng);
    const move = vi.spyOn(db, "move").mockRejectedValueOnce(new Error("the Orchestrator stopped before the Move"));
    await cycle(eng);
    move.mockRestore();
    const before = gateComments(o);
    const restarted = factory(db, o);
    await restarted.recover();
    await untilState(restarted, db, o, "AWAIT_GATE");
    const after = gateComments(o);

    expect(before).toHaveLength(1);
    expect(after).toEqual(before);
  });

  dbTest("a temporary Gate comment failure leaves the fallback sandbox live for the retry", async () => {
    const { o, db, eng } = await gatedWorld();
    const stage = await untilState(eng, db, o, "decide");
    const step = (await db.createStep(stage, null, null, 1, "claude"))!;
    const sandbox = await o.sb.create({ ...sandboxStart(o.cfg, stage, step), image: "" });
    await db.claimStep(step.id);
    await db.updateStep(step.id, { sandbox_id: sandbox });
    await db.completeStep(step.id, {
      status: "succeeded",
      outcome: { skill: "gate", gate: "release", ...gate },
      finished_at: new Date(),
    });
    let attempts = 0;
    o.gh.commentFailure = (body) =>
      body.includes("waits at Gate") && ++attempts === 1
        ? new GitHubError("POST /comments: HTTP 502: bad gateway", 502)
        : undefined;

    await cycle(eng);
    const afterFailure = {
      run: await db.getRun(stage.id),
      snapshots: [...o.sb.snapshots],
      sandboxes: await o.sb.list(),
      comments: gateComments(o),
    };
    await cycle(eng);
    const waiting = await db.getRun(stage.id);

    expect(afterFailure.run).toMatchObject({ state: "decide", wait_snapshot_id: null });
    expect(afterFailure.snapshots).toEqual([]);
    expect(afterFailure.sandboxes).toContainEqual(expect.objectContaining({ id: sandbox }));
    expect(afterFailure.comments).toEqual([]);
    expect(attempts).toBe(2);
    expect(waiting?.state).toBe("AWAIT_GATE");
    expect(o.sb.snapshots).toEqual([{ sandbox, snapshot: waiting?.wait_snapshot_id }]);
    expect(o.sb.deleted).toContain(sandbox);
    expect(gateComments(o)).toHaveLength(1);
  });

  dbTest("a permanent GitHub refusal is recorded on the Step and the Gate still waits", async () => {
    const { o, db, eng } = await gatedWorld();
    o.gh.commentFailure = (body) =>
      body.includes("waits at Gate") ? new GitHubError("POST /comments: HTTP 422: Validation Failed", 422) : undefined;
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    const step = (await db.stepsForRun(waiting.id)).find(({ outcome }) => outcome?.skill === "gate");

    expect(gateComments(o)).toEqual([]);
    expect(step?.comment_undelivered).toEqual({ output: "Gate release", reason: expect.stringContaining("422") });
  });

  dbTest("a definition subscribed to AWAIT_GATE sends the Gate wait notice", async () => {
    const { o, db, eng } = await gatedWorld("Release risk is high", true, false, true);
    const notify = vi.fn(async () => {});
    eng.ctx.notifier = { notify };
    eng.ctx.publicUrl = "https://factory.example.test/";
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    const thread = await db.runThreadOfRun(o.cfg.name, waiting.id);
    await cycle(eng);
    await cycle(eng);

    expect(notify.mock.calls).toEqual([
      [
        "AWAIT_GATE",
        waiting.id,
        waiting.issue_ref,
        waiting.ticket.url,
        `Gate release waits for a reply in its <https://factory.example.test/factories/Flat%20factory/threads/${thread?.id}|Run Thread>.\nQuestion: ${gate.prompt}`,
      ],
    ]);
  });

  dbTest.each([false, true])("a conditional Gate opens only when its condition holds (%s)", async (holds) => {
    // state verification
    const { o, db, eng } = await gatedWorld("Release risk is high", holds);
    const run = await untilState(eng, db, o, holds ? "AWAIT_GATE" : "implement");
    const steps = await db.stepsForRun(run.id);
    const moves = await db.states(run.id);
    const verdict = { name: "release", opened: holds, reason: holds ? "Risk is high" : "Risk is low" };

    expect(o.agentCalls[0]?.command).toContain("Release risk is high");
    expect(steps.find((step) => step.state === "decide")?.outcome?.gate_verdicts).toEqual([verdict]);
    expect(runMilestones(run, moves, [], (text) => text, steps)).toContainEqual(
      expect.objectContaining({ kind: "gate_verdict", ...verdict }),
    );
    expect((await history(db, run)).includes("AWAIT_GATE")).toBe(holds);
    expect(run.wait_snapshot_id !== null).toBe(holds);
    if (holds) expect(o.sb.deleted).toContain(o.agentCalls[0]?.sandbox);
  });

  dbTest("a Stage result without a conditional Gate verdict fails the step", async () => {
    const { o, db, eng } = await gatedWorld("Release risk is high");
    o.results.triage = () => TRIAGE;
    const stage = await untilState(eng, db, o, "decide");
    await cycle(eng);
    const step = await db.currentStep(stage);

    expect(step).toMatchObject({ status: "failed", error: expect.stringContaining("gate_verdicts") });
  });

  dbTest("the prompt offers only conditional Gates for the Worker to open", async () => {
    const { o, db, eng } = await gatedWorld("Release risk is high", false, true);
    await untilState(eng, db, o, "decide");
    await cycle(eng);
    const prompt = o.agentCalls[0]?.command ?? "";

    expect(prompt).toContain("Conditional Gates");
    expect(prompt).toContain("Release risk is high");
    expect(prompt).toContain("Completion Gates");
    expect(prompt).toContain("opens these automatically");
    expect(prompt.indexOf("timing")).toBeGreaterThan(prompt.indexOf("Completion Gates"));
  });

  dbTest("an incomplete reply can reopen the same Gate with a reason", async () => {
    const { o, db, eng } = await gatedWorld();
    o.results.triage = (call) =>
      replyBlockOf(call.command) === "What changes?"
        ? { skill: "gate", gate: "release", reask_reason: "Please approve or request a revision." }
        : TRIAGE;
    const first = await untilState(eng, db, o, "AWAIT_GATE");
    await eng.replyRun(first.id, first.state_seq, "What changes?");
    const second = await untilState(eng, db, o, "AWAIT_GATE");
    const moves = await db.states(second.id);
    const prompt = runPrompt(second, moves, await db.stepsForRun(second.id), (text) => text);
    const posted = gateComments(o);
    await eng.replyRun(second.id, second.state_seq, "approve");
    const run = await runToEnd(eng, db, o);
    const routed = o.agentCalls.find((call) => call.skill === "transition")!;

    expect(second.state_seq).toBeGreaterThan(first.state_seq);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toContain("Please approve or request a revision.");
    expect(second.wait_snapshot_id).not.toBe(first.wait_snapshot_id);
    expect(o.sb.snapshotsDeleted).toContain(first.wait_snapshot_id);
    expect(moves.at(-1)?.reason).toContain("Please approve or request a revision.");
    expect(prompt).toMatchObject({
      kind: "gate",
      text: expect.stringContaining("Please approve or request a revision."),
    });
    expect(run.state).toBe("REJECTED");
    expect(transitionContext(routed).gates.release).toEqual({ reply: "approve", outputs: gate.outputs });
  });

  dbTest("a completion Gate keeps the redacted Stage result", async () => {
    const { o, db, eng } = await gatedWorld();
    o.results.triage = () => ({ ...TRIAGE, outputs: { assessment: "Rotate sk-ant-abcdefghijklmnop" } });
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    const step = (await db.stepsForRun(waiting.id)).find((candidate) => candidate.outcome?.skill === "gate");

    expect(step?.outcome?.pending_result).toMatchObject({
      skill: "triage",
      outputs: { assessment: "Rotate [REDACTED]" },
    });
  });

  dbTest("a reply restores the Stage and drives the Foreman's Transition", async () => {
    // state verification
    const { o, db, eng } = await gatedWorld();
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    await eng.replyRun(waiting.id, waiting.state_seq, "approve and rotate sk-ant-abcdefghijklmnop");
    const run = await runToEnd(eng, db, o);
    const resumed = o.agentCalls.filter((call) => call.skill === "triage").at(-1)!;
    const routed = o.agentCalls.find((call) => call.skill === "transition")!;

    expect(o.sb.restores[0]?.snapshot).toBe(waiting.wait_snapshot_id);
    expect(replyBlockOf(resumed.command)).toBe("approve and rotate [REDACTED]");
    expect(resumed.command).toContain("Gate release");
    expect(resumed.command).toContain(gate.outputs);
    expect(resumed.command).toContain("Owner or Member");
    expect(resumed.command).toContain("changes within the Stage");
    expect(resumed.command).toContain("add routes");
    expect(resumed.command).toContain("change the Stage");
    expect(resumed.command).not.toContain("You asked:");
    expect(transitionContext(routed).gates.release).toMatchObject({
      reply: "approve and rotate [REDACTED]",
      outputs: gate.outputs,
    });
    expect(await history(db, run)).toEqual(["RECEIVED", "decide", "AWAIT_GATE", "decide", "REJECTED"]);
  });

  dbTest("a Gate reply inside a Scope goes to that Scope's driver", async () => {
    const directory = nestedOfs((definition) => {
      const { review } = definition.blueprint.stages.work.stages;
      review.gates = { release: gate };
    });
    addOfsIntake(directory);
    const world = outside(directory);
    world.results.stage = () => ({ skill: "stage", summary: "Reviewed" });
    let reviewTransition: Dict | undefined;
    world.results.transition = (call) => {
      const context = transitionContext(call);
      if (context.stage === "review") reviewTransition = context;
      return chooseTransition(call, context.stage === "review" ? "end" : undefined);
    };
    const { db } = await freshDb();
    const eng = factory(db, world);
    const waiting = await untilState(eng, db, world, "AWAIT_GATE");
    await eng.replyRun(waiting.id, waiting.state_seq, "approve");
    const run = await runToEnd(eng, db, world);
    const steps = await db.stepsForRun(run.id);
    const routing = steps.find((step) => step.state === "review" && step.outcome?.skill === "transition");

    expect(run.state).toBe("DONE");
    expect(routing?.model).toBe("builder-model");
    expect(reviewTransition?.gates).toEqual({ release: { reply: "approve", outputs: gate.outputs } });
  });

  dbTest("successive completion Gates preserve both replies for the Foreman", async () => {
    // communication verification
    const { o, db, eng } = await gatedWorld(undefined, false, true);
    const first = await untilState(eng, db, o, "AWAIT_GATE");
    await eng.replyRun(first.id, first.state_seq, "approve");
    const second = await untilState(eng, db, o, "AWAIT_GATE");
    await eng.replyRun(second.id, second.state_seq, "on Monday");
    await runToEnd(eng, db, o);
    const routed = o.agentCalls.find((call) => call.skill === "transition")!;

    expect(transitionContext(routed).gates).toEqual({
      release: { reply: "approve", outputs: gate.outputs },
      timing: { reply: "on Monday", outputs: "Timing" },
    });
  });

  dbTest("a stale reply is refused while a Gate waits", async () => {
    // result verification
    const { o, db, eng } = await gatedWorld();
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    await expect(eng.replyRun(waiting.id, waiting.state_seq - 1, "approve")).rejects.toMatchObject({
      kind: "wrong_state",
    });
    expect(await db.getRun(waiting.id)).toMatchObject({ state: waiting.state, state_seq: waiting.state_seq });
  });

  dbTest("two concurrent replies at the same state sequence resume only one Worker", async () => {
    const { o, db, eng } = await gatedWorld();
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    const getRun = db.getRun.bind(db);
    let loaded = 0;
    let releaseReads!: () => void;
    const bothLoaded = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    // Both actions must read the same persisted state before either can attempt the fenced move.
    const fencedReads = vi.spyOn(db, "getRun").mockImplementation(async (runId) => {
      const current = await getRun(runId);
      if (current?.state_seq === waiting.state_seq) {
        if (++loaded === 2) releaseReads();
        await bothLoaded;
      }
      return current;
    });
    const replies = await Promise.allSettled([
      eng.replyRun(waiting.id, waiting.state_seq, "approve one"),
      eng.replyRun(waiting.id, waiting.state_seq, "approve two"),
    ]);
    fencedReads.mockRestore();
    const run = await runToEnd(eng, db, o);
    const resumed = o.agentCalls.filter((call) => call.skill === "triage" && call.command.includes("Their reply:"));

    expect(replies.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(replies.find(({ status }) => status === "rejected")).toMatchObject({
      reason: { kind: "wrong_state", message: expect.stringContaining("changed state while the action ran") },
    });
    expect(resumed).toHaveLength(1);
    expect(run.state).toBe("REJECTED");
  });

  dbTest("Rewind from a Gate wait releases its snapshot", async () => {
    const { o, db, eng } = await gatedWorld();
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    const { run } = await eng.rewindRun(waiting.id, "decide", waiting.state_seq);

    expect(run).toMatchObject({ state: "STOPPED", wait_snapshot_id: null });
    expect(o.sb.snapshotsDeleted).toContain(waiting.wait_snapshot_id);
  });

  dbTest.each(["reply", "timeout"])("a Gate survives an Orchestrator restart and accepts %s", async (finish) => {
    const { o, db, eng } = await gatedWorld();
    delete o.cfg.raw.timeouts_minutes.AWAIT_GATE;
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    const restarted = factory(db, o);
    await restarted.recover();
    const recovered = (await db.getRun(waiting.id))!;
    let beforeDeadline: Run | null = null;
    if (finish === "reply") {
      await restarted.replyRun(recovered.id, recovered.state_seq, "approve");
      await runToEnd(restarted, db, o);
    } else {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const days = 7 * 24 * 60 * 60 * 1000;
        vi.setSystemTime(waiting.state_entered_at.getTime() + days - 1000);
        await restarted.advance(recovered);
        beforeDeadline = await db.getRun(waiting.id);
        vi.setSystemTime(waiting.state_entered_at.getTime() + days + 1000);
        await restarted.advance(recovered);
      } finally {
        vi.useRealTimers();
      }
    }
    const run = await db.getRun(waiting.id);

    if (finish === "timeout") expect(beforeDeadline?.state).toBe("AWAIT_GATE");
    expect(recovered).toMatchObject({ state: "AWAIT_GATE", wait_snapshot_id: waiting.wait_snapshot_id });
    expect(run).toMatchObject({ state: finish === "reply" ? "REJECTED" : "ESCALATED", wait_snapshot_id: null });
    expect(o.sb.snapshotsDeleted).toContain(waiting.wait_snapshot_id);
  });

  dbTest("a send-back after a reply counts toward the Stage's Rework limit", async () => {
    // state verification
    const { o, db, eng } = await gatedWorld();
    const first = await untilState(eng, db, o, "AWAIT_GATE");
    await eng.replyRun(first.id, first.state_seq, "revise the criteria");
    const second = await untilState(eng, db, o, "AWAIT_GATE");
    expect(await db.reworkCount(first.id, "decide")).toBe(1);
    await eng.replyRun(second.id, second.state_seq, "revise the criteria again");
    const run = await runToEnd(eng, db, o);

    expect(run.state).toBe("ESCALATED");
    expect(await lastReason(db, run)).toContain("rework limit of 1");
  });

  dbTest("a timed-out Gate escalates and releases its snapshot", async () => {
    // state verification
    const { o, db, eng } = await gatedWorld();
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(waiting.state_entered_at.getTime() + 61_000);
      await eng.advance(waiting);
    } finally {
      vi.useRealTimers();
    }
    const run = (await db.getRun(waiting.id))!;

    expect(run).toMatchObject({ state: "ESCALATED", wait_snapshot_id: null });
    expect(await lastReason(db, run)).toContain("Gate release timed out");
    expect(o.sb.snapshotsDeleted).toContain(waiting.wait_snapshot_id);
  });
});

describe("the triage and plan rules live in a 0.1 Blueprint", () => {
  const ambiguity = {
    when: "The issue is ambiguous",
    prompt: "Which behavior do you want?",
    outputs: "The answers to the questions",
  };
  const highRisk = {
    when: "The plan's risk is high",
    prompt: "Approve this high-risk plan?",
    outputs: "approve or revise, with feedback",
  };
  const deliverableComments = (o: Outside): Array<string> =>
    o.gh.comments.filter(({ issue }) => issue === ISSUE).map(({ body }) => body);

  function ruleDefinition(triage: Dict = {}, plan: Dict = {}): string {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.start.to = "triage";
      definition.blueprint.stages = {
        triage: {
          worker: "driver",
          prompt: "Triage the issue.",
          rework_limit: 2,
          to: [
            { stage: "rejected", when: "The issue is out of scope" },
            { stage: "plan", when: "The issue is clear" },
            { stage: "triage", when: "The issue needs more detail" },
          ],
          ...triage,
        },
        plan: {
          worker: "planner",
          prompt: "Plan the change.",
          to: [
            { stage: "rejected", when: "The plan is out of scope" },
            { stage: "implement", when: "The plan is actionable" },
          ],
          ...plan,
        },
        ...definition.blueprint.stages,
      };
    });
    writeOfsFile(dir, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan the change.\n");
    addOfsIntake(dir);
    return dir;
  }

  /** The Foreman reads the triage outputs and the Gate replies, as the Stage's `to` conditions ask it to. */
  function foremanReads(o: Outside, reason = "The Foreman read the outputs"): void {
    o.results.transition = (call) => {
      const context = transitionContext(call);
      const replies = Object.values<Dict>(context.gates ?? {})
        .map(({ reply }) => reply)
        .join(" ");
      if (context.stage === "triage") {
        const rejected = context.outputs?.decision === "reject" || replies.includes("out of scope");
        const unclear = context.outputs?.decision === "needs_info";
        return { ...chooseTransition(call, rejected || unclear ? "rejected" : "plan"), reason };
      }
      return { ...chooseTransition(call, replies.includes("revise") ? "rejected" : "implement"), reason };
    };
  }

  /** A triage Worker that opens the `questions` Gate on its first turn and accepts once it has the reply. */
  function triageAsks(o: Outside): void {
    o.results.triage = (call) =>
      call.command.includes("Their reply:")
        ? TRIAGE
        : {
            skill: "gate",
            gate: "questions",
            gate_verdicts: [{ name: "questions", opened: true, reason: "The title leaves the behavior open" }],
          };
  }

  dbTest.each([
    ["out of scope for us", ["RECEIVED", "triage", "AWAIT_GATE", "triage", "REJECTED"]],
    [
      "subtract two numbers",
      ["RECEIVED", "triage", "AWAIT_GATE", "triage", "plan", "implement", "verify", "OPEN_PR", "DONE"],
    ],
  ])(
    "a Gate on the triage Stage pauses the run and the reply %j sends it where the driver picks",
    async (reply, moves) => {
      // state verification
      const o = outside(ruleDefinition({ gates: { questions: ambiguity } }));
      triageAsks(o);
      foremanReads(o);
      const { db } = await freshDb();
      const eng = factory(db, o);
      const waiting = await untilState(eng, db, o, "AWAIT_GATE");
      await eng.replyRun(waiting.id, waiting.state_seq, reply);
      const run = await runToEnd(eng, db, o);
      const routed = o.agentCalls.find(
        (call) => call.skill === "transition" && transitionContext(call).stage === "triage",
      )!;

      expect(transitionContext(routed).gates.questions).toEqual({ reply, outputs: ambiguity.outputs });
      expect(await history(db, run)).toEqual(moves);
    },
  );

  dbTest("a triage that needs information asks through a Gate and asks through the Run Thread", async () => {
    // state verification
    const o = outside(ruleDefinition({ gates: { questions: ambiguity } }));
    triageAsks(o);
    foremanReads(o);
    const { db } = await freshDb();
    const eng = factory(db, o);
    const waiting = await untilState(eng, db, o, "AWAIT_GATE");
    const prompt = runPrompt(waiting, await db.states(waiting.id), await db.stepsForRun(waiting.id), (text) => text);

    expect(prompt).toMatchObject({ kind: "gate", text: expect.stringContaining(ambiguity.prompt) });
  });

  dbTest("a triage result that says needs_info is data for the Foreman, not a wait", async () => {
    // state verification
    const o = outside(ruleDefinition());
    o.results.triage = () => ({
      skill: "triage",
      decision: "needs_info",
      summary: "unclear",
      questions: ["Which numbers?"],
    });
    foremanReads(o, "The issue cannot be started");
    const { db } = await freshDb();
    const run = await runToEnd(factory(db, o), db, o);

    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "REJECTED"]);
    expect(await lastReason(db, run)).toContain("The issue cannot be started");
    expect(deliverableComments(o).join("\n")).not.toContain("needs more information");
  });

  dbTest("a needs_info result stops nothing when the triage Stage routes unconditionally to plan", async () => {
    // state verification: documents that the definition, not the core, decides what a needs_info result does
    const o = outside(ruleDefinition({ to: "plan" }));
    o.results.triage = () => ({ skill: "triage", decision: "needs_info", summary: "unclear", questions: ["Which?"] });
    const routed: Array<string> = [];
    o.results.transition = (call) => {
      routed.push(transitionContext(call).stage);
      return chooseTransition(call, "implement");
    };
    const { db } = await freshDb();
    const run = await runToEnd(factory(db, o), db, o);

    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "implement", "verify", "OPEN_PR", "DONE"]);
    expect(routed).toEqual(["plan"]);
  });

  dbTest("a triage that rejects the issue ends in REJECTED through a Transition to rejected", async () => {
    // state verification
    const world = outside(ruleDefinition());
    world.results.triage = () => ({ skill: "triage", decision: "reject", summary: "no", reason: "Out of scope" });
    foremanReads(world, "The issue asks for a new product");
    const { db } = await freshDb();
    const run = await runToEnd(factory(db, world), db, world);

    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "REJECTED"]);
    expect(await lastReason(db, run)).toContain("The issue asks for a new product");
  });

  dbTest.each([false, true])("a Gate on the plan Stage opens only when its condition holds (%s)", async (high) => {
    // state verification
    const o = outside(ruleDefinition({}, { gates: { approval: highRisk } }));
    o.results.plan = (call) =>
      high && !call.command.includes("Their reply:")
        ? {
            skill: "gate",
            gate: "approval",
            gate_verdicts: [{ name: "approval", opened: true, reason: "The plan changes the schema" }],
          }
        : {
            ...PLAN,
            risk: high ? "high" : "low",
            ...(call.command.includes("Their reply:")
              ? {}
              : { gate_verdicts: [{ name: "approval", opened: false, reason: "The plan is small" }] }),
          };
    foremanReads(o);
    const { db } = await freshDb();
    const eng = factory(db, o);
    const waiting = high ? await untilState(eng, db, o, "AWAIT_GATE") : null;
    if (waiting) await eng.replyRun(waiting.id, waiting.state_seq, "approve");
    const run = await runToEnd(eng, db, o);
    const moves = await history(db, run);

    expect(moves.includes("AWAIT_GATE")).toBe(high);
    expect(run).toMatchObject({ state: "DONE", plan: expect.objectContaining({ route: "implement" }) });
  });

  describe("a Stage's comment names an output the core posts on the issue", () => {
    const accepted = (visit: number): Dict => ({ ...TRIAGE, deliverable: `A subtract function, visit ${visit}` });

    dbTest("posts the deliverable once when the Stage completes", async () => {
      // state verification
      const o = outside(ruleDefinition({ comment: "deliverable" }));
      foremanReads(o);
      const { db } = await freshDb();
      const run = await runToEnd(factory(db, o), db, o);
      const posted = deliverableComments(o).filter((body) => body.includes("Deliverable:"));

      expect(run.state).toBe("DONE");
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain("A subtract function");
      expect(posted[0]).toContain("unit test");
    });

    dbTest("posts once per visit when the Stage is entered again", async () => {
      // state verification
      const o = outside(ruleDefinition({ comment: "deliverable" }));
      let visit = 0;
      o.results.triage = () => accepted(++visit);
      let routed = 0;
      o.results.transition = (call) =>
        chooseTransition(
          call,
          transitionContext(call).stage === "triage" ? (++routed === 1 ? "triage" : "plan") : "implement",
        );
      const { db } = await freshDb();
      const run = await runToEnd(factory(db, o), db, o);
      const posted = deliverableComments(o).filter((body) => body.includes("Deliverable:"));

      expect(run.state).toBe("DONE");
      expect(posted).toHaveLength(2);
      expect(posted[0]).toContain("visit 1");
      expect(posted[1]).toContain("visit 2");
    });

    dbTest("a Gate holds the post until its reply completes the Stage", async () => {
      // state verification
      const o = outside(ruleDefinition({ comment: "deliverable", gates: { questions: ambiguity } }));
      triageAsks(o);
      foremanReads(o);
      const { db } = await freshDb();
      const eng = factory(db, o);
      const waiting = await untilState(eng, db, o, "AWAIT_GATE");
      const before = deliverableComments(o).filter((body) => body.includes("Deliverable:"));
      await eng.replyRun(waiting.id, waiting.state_seq, "subtract two numbers");
      await runToEnd(eng, db, o);
      const after = deliverableComments(o).filter((body) => body.includes("Deliverable:"));

      expect(before).toHaveLength(0);
      expect(after).toHaveLength(1);
    });

    dbTest("posts a named output of the Stage's result through the core's output template, redacted", async () => {
      // state verification
      const o = outside(ruleDefinition({ comment: "assessment", outputs: "An assessment of the issue" }));
      o.results.triage = () => ({ ...TRIAGE, outputs: { assessment: "Rotate sk-ant-abcdefghijklmnop first" } });
      foremanReads(o);
      const { db } = await freshDb();
      await runToEnd(factory(db, o), db, o);
      const posted = deliverableComments(o).filter((body) => body.includes("assessment"));

      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain("Rotate [REDACTED] first");
      expect(posted[0]).toContain("`triage`");
    });

    dbTest("an implement Stage's named output reaches the Foreman and the issue as the same value", async () => {
      // state verification
      const dir = flatOfs((definition: Dict) => {
        definition.blueprint.stages.implement = {
          ...definition.blueprint.stages.implement,
          outputs: "A summary of the change",
          comment: "summary",
          to: [{ stage: "verify", when: "The change is ready" }],
        };
      });
      addOfsIntake(dir);
      const o = outside(dir);
      const summary = "Added subtract, covered by a unit test";
      o.results.implement = (call) => ({ ...implementOk(call), outputs: { summary } });
      const fed: Array<unknown> = [];
      o.results.transition = (call) => {
        if (transitionContext(call).stage === "implement") fed.push(transitionContext(call).outputs);
        return chooseTransition(call);
      };
      const { db } = await freshDb();
      const run = await runToEnd(factory(db, o), db, o);
      const posted = deliverableComments(o).filter((body) => body.includes("`implement`"));

      expect(run.state).toBe("DONE");
      expect(fed).toEqual([{ summary }]);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain(summary);
    });

    describe("a comment GitHub does not take", () => {
      const report = (text: string): Dict => ({ ...TRIAGE, outputs: { report: text } });
      const reporting = () => ruleDefinition({ comment: "report", outputs: "A report" });
      const reports = (o: Outside) => deliverableComments(o).filter((body) => body.includes("`triage`"));
      const delivery = (milestones: Array<Dict>) => milestones.filter(({ kind }) => kind === "comment_undelivered");

      dbTest("a report longer than GitHub's body limit is posted cut, with a note saying so", async () => {
        // state verification
        const o = outside(reporting());
        o.results.triage = () => report("x".repeat(70_000));
        foremanReads(o);
        const { db } = await freshDb();
        const run = await runToEnd(factory(db, o), db, o);

        expect(run.state).toBe("DONE");
        expect(reports(o)).toHaveLength(1);
        expect(reports(o)[0]!.length).toBeLessThanOrEqual(65_536);
        expect(reports(o)[0]).toContain("cut");
      });

      dbTest("a refusal that retrying cannot cure is recorded as a milestone and routing goes on", async () => {
        // state verification
        const o = outside(reporting());
        o.results.triage = () => report("A report GitHub refuses");
        o.gh.commentFailure = (body) =>
          body.includes("A report GitHub refuses")
            ? new GitHubError('POST /comments: HTTP 422: {"message":"Validation Failed"}', 422)
            : undefined;
        foremanReads(o);
        const { db } = await freshDb();
        const run = await runToEnd(factory(db, o), db, o);
        const milestones = runMilestones(
          run,
          await db.states(run.id),
          [],
          (text) => text,
          await db.stepsForRun(run.id),
        );

        expect(run.state).toBe("DONE");
        expect(reports(o)).toHaveLength(0);
        expect(delivery(milestones)).toEqual([
          expect.objectContaining({ stage: "triage", output: "report", reason: expect.stringContaining("422") }),
        ]);
      });

      dbTest("a failure that may pass is tried again, and posts once when it does", async () => {
        // state verification
        const o = outside(reporting());
        o.results.triage = () => report("A report that waits");
        let refusals = 0;
        o.gh.commentFailure = () =>
          ++refusals === 1 ? new GitHubError("POST /comments: HTTP 502: bad gateway", 502) : undefined;
        foremanReads(o);
        const { db } = await freshDb();
        const run = await runToEnd(factory(db, o), db, o);
        const milestones = runMilestones(
          run,
          await db.states(run.id),
          [],
          (text) => text,
          await db.stepsForRun(run.id),
        );

        expect(run.state).toBe("DONE");
        expect(reports(o)).toHaveLength(1);
        expect(delivery(milestones)).toEqual([]);
      });

      const refusal = () => new GitHubError('POST /comments: HTTP 422: {"message":"Validation Failed"}', 422);
      const milestonesOf = async (db: PgDb, run: Run) =>
        runMilestones(run, await db.states(run.id), [], (text) => text, await db.stepsForRun(run.id));

      dbTest(
        "the Foreman's input, the saved plan and the route are the same whether the comments were delivered or refused",
        async () => {
          // state verification
          const play = async (refused: boolean) => {
            const o = outside(
              ruleDefinition(
                { comment: "report", outputs: "A report" },
                { comment: "approach", outputs: "An approach" },
              ),
            );
            o.results.triage = () => report("A triage report");
            o.results.plan = () => ({ ...PLAN, outputs: { approach: "An approach" } });
            o.gh.commentFailure = (body) =>
              refused && (body.includes("A triage report") || body.includes("An approach")) ? refusal() : undefined;
            const fed: Array<unknown> = [];
            o.results.transition = (call) => {
              const context = transitionContext(call);
              fed.push([context.stage, context.outputs]);
              return chooseTransition(call, context.stage === "triage" ? "plan" : "implement");
            };
            const { db } = await freshDb();
            const run = await runToEnd(factory(db, o), db, o);
            const steps = await db.stepsForRun(run.id);
            return {
              fed,
              // The child session's id holds the run's own id.
              plan: JSON.parse(JSON.stringify(run.plan).replaceAll(run.id, "RUN")),
              route: await history(db, run),
              polluted: steps.filter(({ outcome }) => outcome && "comment_undelivered" in outcome),
              undelivered: (await milestonesOf(db, run)).filter(({ kind }) => kind === "comment_undelivered"),
            };
          };
          const delivered = await play(false);
          const refused = await play(true);

          expect(delivered.undelivered).toEqual([]);
          expect(refused.undelivered).toHaveLength(2);
          expect(refused.polluted).toEqual([]);
          expect(refused.fed).toEqual(delivered.fed);
          expect(refused.plan).toEqual(delivered.plan);
          expect(refused.route).toEqual(delivered.route);
        },
      );

      dbTest("a replay that delivers the comment clears the refusal that was recorded before it", async () => {
        // state verification
        const o = outside(reporting());
        o.results.triage = () => report("A report GitHub takes the second time");
        let refusals = 0;
        o.gh.commentFailure = () => (++refusals === 1 ? refusal() : undefined);
        foremanReads(o);
        const { db } = await freshDb();
        // The process stops after the refusal is recorded and before the routing turn is created.
        const create = db.createStep.bind(db);
        let stopped = false;
        vi.spyOn(db, "createStep").mockImplementation(async (...args) => {
          if (refusals === 1 && !stopped) {
            stopped = true;
            throw new Error("the process stopped");
          }
          return create(...args);
        });
        const run = await runToEnd(factory(db, o), db, o);

        expect(stopped).toBe(true);
        expect(run.state).toBe("DONE");
        expect(reports(o)).toHaveLength(1);
        expect(delivery(await milestonesOf(db, run))).toEqual([]);
      });

      dbTest("a delivery record written after the Stage's visit ended changes nothing", async () => {
        // state verification
        const o = outside(reporting());
        o.results.triage = () => report("A report GitHub refuses");
        o.gh.commentFailure = (body) => (body.includes("A report GitHub refuses") ? refusal() : undefined);
        foremanReads(o);
        const { db } = await freshDb();
        const run = await runToEnd(factory(db, o), db, o);
        const visited = (await db.stepsForRun(run.id)).find(({ state }) => state === "triage")!;

        const cleared = await db.recordCommentDelivery(visited, null);
        const added = await db.recordCommentDelivery(visited, { output: "other", reason: "late" });
        const after = (await db.stepsForRun(run.id)).find(({ id }) => id === visited.id)!;

        expect([cleared, added]).toEqual([false, false]);
        expect(after.comment_undelivered).toEqual({ output: "report", reason: expect.stringContaining("422") });
      });
    });

    dbTest("posts nothing when the result holds no such output", async () => {
      // state verification
      const o = outside(ruleDefinition({ comment: "deliverable" }));
      o.results.triage = () => ({ skill: "triage", decision: "reject", summary: "no", reason: "Out of scope" });
      foremanReads(o);
      const { db } = await freshDb();
      const run = await runToEnd(factory(db, o), db, o);

      expect(run.state).toBe("REJECTED");
      expect(deliverableComments(o).filter((body) => body.includes("Deliverable:"))).toHaveLength(0);
    });
  });
});

describe("a run walks a flat Open Factory Spec Blueprint", () => {
  dbTest("the Foreman reads review outputs and chooses the next Stage in its own session", async () => {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.start.to = "read";
      definition.blueprint.stages = {
        read: { worker: "driver", prompt: "Read the issue.", to: "review" },
        review: {
          worker: "reviewer",
          prompt: "Review the change.",
          outputs: "Review findings.",
          to: [
            { stage: "escalated", when: "A finding needs human judgment" },
            { stage: "implement", when: "The issue can be addressed" },
          ],
        },
        ...definition.blueprint.stages,
      };
    });
    writeOfsFile(dir, "workers/reviewer/worker.md", "---\nworkerRole: review\nmodel: review-model\n---\nReview.\n");
    addOfsIntake(dir);
    let reviewContext: Dict | undefined;
    const { o, db, run } = await play(dir, (world) => {
      world.results.triage = () => ({ ...TRIAGE, route: "review" });
      world.results.stage = () => ({
        skill: "stage",
        summary: "Reviewed",
        route: "escalated",
        outputs: { finding: "The issue can be addressed" },
      });
      world.results.transition = (call) => {
        const context = transitionContext(call);
        if (context.stage === "review") reviewContext = context;
        return chooseTransition(call, context.stage === "review" ? "implement" : undefined);
      };
    });
    const steps = await db.stepsForRun(run.id);
    const review = steps.find((step) => step.state === "review" && step.outcome?.skill === "stage");
    const routing = steps.find((step) => step.state === "review" && step.outcome?.skill === "transition");
    const session = routing?.transcripts?.[0]
      ? JSON.parse(readFileSync(routing.transcripts[0], "utf8").split("\n")[0]!).session_id
      : null;
    const prompt = o.agentCalls.find((call) => call.skill === "transition")?.command;

    expect(await history(db, run)).toEqual(["RECEIVED", "read", "review", "implement", "verify", "OPEN_PR", "DONE"]);
    expect(session).toBe("session-sb-1");
    expect(reviewContext).toEqual({
      stage: "review",
      outputs: { finding: "The issue can be addressed" },
      routes: [
        { to: "escalated", when: "A finding needs human judgment" },
        { to: "implement", when: "The issue can be addressed" },
      ],
    });
    expect(prompt).toContain("transition.json");
    expect(review?.outcome).not.toHaveProperty("route");
    expect(o.agentCalls.find((call) => call.skill === "stage")?.command).not.toContain(
      "A finding needs human judgment",
    );
  });

  dbTest.each([
    ["missing", "ESCALATED", "route missing is not a route of stage implement"],
    ["end", "ESCALATED", "no verify-role Stage passed on the head commit"],
    ["escalated", "ESCALATED", "The Foreman chose to stop here"],
    ["rejected", "REJECTED", "The Foreman chose to stop here"],
  ])("handles the Foreman's %s choice after an unverified change", async (route, state, reason) => {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.stages.implement.to = [
        { stage: "end", when: "ready" },
        { stage: "escalated", when: "needs human judgment" },
        { stage: "rejected", when: "outside the scope" },
      ];
    });
    addOfsIntake(dir);
    const { o, db, run } = await play(dir, (world) => {
      world.results.implement = (call) => ({ ...implementOk(call), route: "verify" });
      world.results.transition = () => ({ skill: "transition", route, reason: "The Foreman chose to stop here" });
    });

    expect(await history(db, run)).toEqual(["RECEIVED", "implement", state]);
    expect(await lastReason(db, run)).toContain(reason);
    expect(o.gh.pulls).toEqual([]);
  });

  dbTest.each([
    [undefined, 2],
    [1, 1],
  ] as const)("bounds a Foreman loop without a Stage rework_limit (factory setting %s)", async (configured, limit) => {
    const dir = flatOfs((definition: Dict) => {
      if (configured !== undefined) definition.max_fix_attempts = configured;
      definition.blueprint.start.to = "read";
      definition.blueprint.stages = {
        read: {
          worker: "driver",
          prompt: "Read the issue.",
          to: [
            { stage: "read", when: "There is more to read" },
            { stage: "end", when: "There is nothing left to read" },
          ],
        },
      };
    });
    addOfsIntake(dir);

    const { db, run } = await play(dir);

    expect(await history(db, run)).toEqual([
      "RECEIVED",
      ...Array.from({ length: limit + 1 }, () => "read"),
      "ESCALATED",
    ]);
    expect(await lastReason(db, run)).toContain(`read reached its rework limit of ${limit}`);
  });

  dbTest.each(["rewind", "rerun"] as const)(
    "a %s resets reached Stages and rework counts after escalation",
    async (action) => {
      const dir = flatOfs((definition: Dict) => {
        definition.blueprint.start.to = "read";
        definition.blueprint.stages = {
          read: { worker: "driver", prompt: "Read the issue.", to: "review" },
          review: {
            worker: "driver",
            prompt: "Review the issue.",
            to: [
              { stage: "read", when: "The issue needs another pass" },
              { stage: "rejected", when: "The issue is out of scope" },
              { stage: "end", when: "The issue has been resolved" },
            ],
          },
        };
      });
      addOfsIntake(dir);
      const { o, db, eng, run } = await play(dir);
      const escalation = await lastReason(db, run);
      if (action === "rewind") {
        const { run: stopped } = await eng.rewindRun(run.id, "read", run.state_seq);
        await eng.continueRun(stopped.id, stopped.state_seq);
      } else {
        await eng.rerunRun(run.id, "read", run.state_seq);
      }
      let returned = false;
      o.results.transition = () => {
        const route = returned ? "rejected" : "read";
        returned = true;
        return { skill: "transition", route, reason: "Follow the declared Transition" };
      };
      const ended = await runToEnd(eng, db, o);

      expect(escalation).toContain("read reached its rework limit of 2");
      expect(await history(db, ended)).toEqual([
        "RECEIVED",
        "read",
        "review",
        "read",
        "review",
        "read",
        "review",
        "ESCALATED",
        ...(action === "rewind" ? ["STOPPED"] : []),
        "read",
        "review",
        "read",
        "review",
        "REJECTED",
      ]);
      expect(await db.reworkCount(run.id, "read")).toBe(1);
      expect(await db.reworkCount(run.id, "review")).toBe(1);
    },
  );

  function conditionalExit(): string {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.stages.implement.to = [
        { stage: "verify", when: "The change is ready to verify" },
        { stage: "escalated", when: "The change needs human judgment" },
      ];
    });
    addOfsIntake(dir);
    return dir;
  }

  dbTest("gives the Foreman a full timeout budget after the Stage finishes", async () => {
    const world = outside(conditionalExit());
    world.cfg.raw.timeouts_minutes.implement = 1;
    const { db } = await freshDb();
    const engine = factory(db, world);
    const turn = world.sb.holdNextTurn("transition");
    const sleep = world.clock.sleep.bind(world.clock);
    world.clock.sleep = async (ms) => {
      await world.sb.nextTurnEnd();
      await sleep(ms);
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() - 50_000);
      const stage = await untilState(engine, db, world, "implement");
      await cycle(engine);
      vi.setSystemTime(stage.state_entered_at.getTime() + 55_000);
      await engine.advance(stage);
      await turn.started;
      const choice = (await db.currentStep(stage))!;
      vi.setSystemTime(choice.started_at!.getTime() + 25_000);
      await engine.advance(stage);
      const duringChoice = (await db.getRun(stage.id))!;

      vi.setSystemTime(choice.started_at!.getTime() + 61_000);
      await engine.advance(duringChoice);
      const run = (await db.getRun(stage.id))!;

      expect(duringChoice.state).toBe("implement");
      expect(await history(db, run)).toEqual(["RECEIVED", "implement", "ESCALATED"]);
      expect(await lastReason(db, run)).toBe("The Foreman's choice timed out after 1 minute");
    } finally {
      await turn.finish();
      await Promise.all(engine.inflight);
      vi.useRealTimers();
    }
  });

  dbTest.each([
    ["malformed", "result does not match its schema"],
    ["missing", "no result file"],
  ])("retries a %s Transition result, then escalates", async (result, reason) => {
    const { db, run } = await play(conditionalExit(), (world) => {
      if (result === "missing") {
        world.sb.before.push((_sandbox, command) =>
          command.includes("transition.json") ? { exitCode: 0, stdout: "", stderr: "" } : undefined,
        );
      } else {
        world.results.transition = () => ({ skill: "transition", route: "verify" });
      }
    });
    const steps = await db.stepsForRun(run.id);
    const choices = steps.filter((step) => step.role === "foreman");

    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "ESCALATED"]);
    expect(choices.map((step) => step.status)).toEqual(["failed", "failed"]);
    expect(choices.map((step) => step.error)).toEqual([
      expect.stringContaining(reason),
      expect.stringContaining(reason),
    ]);
    expect(await lastReason(db, run)).toContain(reason);
  });

  dbTest("a Question during a Foreman choice escalates without retrying", async () => {
    const { db, run } = await play(conditionalExit(), (world) => {
      world.results.transition = () => ({
        skill: "question",
        prompt: `Is the change ready to verify with ${GH_TOKEN}?`,
      });
    });
    const choices = (await db.stepsForRun(run.id)).filter((step) => step.role === "foreman");

    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "ESCALATED"]);
    expect(choices).toHaveLength(1);
    expect(await lastReason(db, run)).toBe(
      "The Foreman asked a Question during a Transition choice. Is the change ready to verify with [REDACTED]?",
    );
  });

  dbTest("a Stage named escalated wins when the Foreman chooses it", async () => {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.stages.implement.to = [{ stage: "escalated", when: "Needs a closer look" }];
      definition.blueprint.stages.escalated = { worker: "checker", prompt: "Check the change.", to: "end" };
    });
    addOfsIntake(dir);
    const { db, run } = await play(dir);
    const entered = (await db.states(run.id)).find(({ state }) => state === "escalated");

    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "escalated", "OPEN_PR", "DONE"]);
    expect(entered?.reason).toBe("Follow the declared Transition");
    expect(run.pr).toMatchObject({ done: true });
  });

  dbTest("an undeclared choice at a conditional start escalates before a Stage runs", async () => {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.start.to = [{ stage: "implement", when: "The issue needs a change" }];
    });
    addOfsIntake(dir);
    const { o, db, run } = await play(dir, (world) => {
      world.results.transition = (call) => chooseTransition(call, "missing");
    });

    expect(await history(db, run)).toEqual(["RECEIVED", "ESCALATED"]);
    expect(o.agentCalls.map((call) => call.skill)).toEqual(["transition"]);
    expect(await lastReason(db, run)).toContain("route missing is not a route of stage start");
  });

  dbTest("a single unconditional Transition moves directly after a Stage finishes", async () => {
    const dir = flatOfs();
    addOfsIntake(dir);
    const { o, db, run } = await play(dir);

    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "verify", "OPEN_PR", "DONE"]);
    expect(o.agentCalls.map((call) => call.skill)).toEqual(["implement", "verify"]);
  });

  dbTest("a single conditional Transition still asks the Foreman and records its Worker", async () => {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.stages.implement.to = [{ stage: "verify", when: "always" }];
    });
    addOfsIntake(dir);
    const { o, db, run } = await play(dir);
    const record = await buildRunRecord(run, db, o.cfg);

    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "verify", "OPEN_PR", "DONE"]);
    expect(record.agents).toContainEqual(
      expect.objectContaining({ state: "implement", role: "foreman", agent: "driver" }),
    );
  });

  dbTest.each([
    ["approve", "implement", ["RECEIVED", "triage", "plan", "AWAIT_GATE", "plan", "implement"]],
    ["revise: out of scope", "rejected", ["RECEIVED", "triage", "plan", "AWAIT_GATE", "plan", "REJECTED"]],
  ])(
    "a 0.1 plan Gate reply %j reaches the Foreman, which picks %s whatever order the Steps are listed in",
    async (reply, picked, moves) => {
      const dir = flatOfs((definition: Dict) => {
        definition.blueprint.start.to = "triage";
        definition.blueprint.stages = {
          triage: {
            worker: "driver",
            prompt: "Triage the issue.",
            to: [{ stage: "plan", when: "The issue is clear" }],
          },
          plan: {
            worker: "planner",
            prompt: "Plan the change.",
            gates: { approval: { when: "The plan's risk is high", prompt: "Approve?", outputs: "approve or revise" } },
            to: [
              { stage: "rejected", when: "The plan is out of scope" },
              { stage: "implement", when: "The plan is actionable" },
            ],
          },
          ...definition.blueprint.stages,
        };
      });
      writeOfsFile(dir, "workers/planner/worker.md", "---\nworkerRole: spec\n---\nPlan the change.\n");
      addOfsIntake(dir);
      const world = outside(dir);
      world.results.plan = (call) =>
        call.command.includes("Their reply:")
          ? { ...PLAN, risk: "high" }
          : {
              skill: "gate",
              gate: "approval",
              gate_verdicts: [{ name: "approval", opened: true, reason: "The plan changes the schema" }],
            };
      // The choice follows the Gate reply the Foreman is shown: it cannot pick `implement` without having read it.
      world.results.transition = (call) => {
        const context = transitionContext(call);
        return chooseTransition(
          call,
          context.stage === "plan" && String(context.gates?.approval?.reply ?? "").startsWith("revise")
            ? "rejected"
            : context.routes.at(-1).to,
        );
      };
      const { db } = await freshDb();
      const engine = factory(db, world);
      const waiting = await untilState(engine, db, world, "AWAIT_GATE");
      // Every read of the run's Steps comes back newest first, so nothing may rely on the listing's order.
      const original = db.stepsForRun.bind(db);
      const listing = vi.spyOn(db, "stepsForRun").mockImplementation(async (id) => (await original(id)).toReversed());
      const steps = await db.stepsForRun(waiting.id);
      let run: Run;
      try {
        await engine.replyRun(waiting.id, waiting.state_seq, reply);
        run =
          picked === "implement" ? await untilState(engine, db, world, "implement") : await runToEnd(engine, db, world);
      } finally {
        listing.mockRestore();
      }

      expect(steps.length).toBeGreaterThan(2);
      expect(steps[0]!.state_seq).toBeGreaterThan(steps.at(-1)!.state_seq);
      expect(run.plan?.route).toBe(picked);
      expect(await history(db, run)).toEqual(moves);
    },
  );

  dbTest("the Foreman chooses a conditional start before any Stage runs", async () => {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.start.to = [
        { stage: "verify", when: "The branch already has a change" },
        { stage: "implement", when: "The issue still needs a change" },
      ];
    });
    addOfsIntake(dir);
    const world = outside(dir);
    world.results.transition = (call) => {
      const context = transitionContext(call);
      return chooseTransition(call, context.stage === "start" ? "implement" : undefined);
    };
    const { db } = await freshDb();
    const eng = factory(db, world);
    await eng.intake();
    const run = await db.runForIssue(`${world.gh.repo}#${ISSUE}`);
    if (!run) throw new Error("intake did not queue the issue");
    await sweepDuringTurn(eng, db, world, run, "transition");
    await runToEnd(eng, db, world);

    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "verify", "OPEN_PR", "DONE"]);
    expect((await db.stepsForRun(run.id))[0]?.outcome).toMatchObject({ skill: "transition", route: "implement" });
  });

  function inlineStages(): string {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.start.to = "read";
      definition.blueprint.stages = {
        read: {
          worker: "driver",
          prompt: "Read the issue.",
          to: [{ stage: "decide", when: "The issue has been read" }],
        },
        decide: {
          worker: "driver",
          prompt: "Decide what to do.",
          inputs: "The issue assessment.",
          to: [
            { stage: "rejected", when: "out of scope" },
            { stage: "end", when: "in scope" },
          ],
        },
      };
    });
    addOfsIntake(dir);
    return dir;
  }

  dbTest("an Orchestrator restart after the Stage ends preserves the pending Foreman choice", async () => {
    const world = outside(inlineStages());
    const { db } = await freshDb();
    const first = factory(db, world);
    await untilState(first, db, world, "read");
    await cycle(first);
    const callsBeforeRestart = world.agentCalls.map((call) => call.skill);

    const restarted = factory(db, world);
    await restarted.recover();
    const run = await runToEnd(restarted, db, world);
    const choices = (await db.stepsForRun(run.id)).filter((step) => step.role === "foreman" && step.state === "read");
    const transcript = readFileSync(choices[0]!.transcripts![0]!, "utf8");

    expect(callsBeforeRestart).toEqual(["triage"]);
    expect(await history(db, run)).toEqual(["RECEIVED", "read", "decide", "REJECTED"]);
    expect(await lastReason(db, run)).toBe("Follow the declared Transition");
    expect(choices).toHaveLength(1);
    expect(transcript).toContain('"session_id":"session-sb-1"');
  });

  dbTest("an Orchestrator restart re-attaches a running Foreman choice within its own deadline", async () => {
    const world = outside(inlineStages());
    world.cfg.raw.timeouts_minutes.read = 1;
    const { db } = await freshDb();
    const sandboxes = new Mortal(world.sb);
    const first = factory(db, world, undefined, sandboxes);
    const sleep = world.clock.sleep.bind(world.clock);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() - 50_000);
      const stage = await untilState(first, db, world, "read");
      await cycle(first);
      vi.setSystemTime(stage.state_entered_at.getTime() + 55_000);
      const turn = world.sb.holdNextTurn("transition");
      world.clock.sleep = () => sandboxes.died;
      await first.advance(stage);
      await turn.started;
      await awaitRecordedAgent(db, stage);
      const choice = (await db.currentStep(stage))!;
      sandboxes.die();

      vi.setSystemTime(choice.started_at!.getTime() + 25_000);
      world.clock.sleep = async (ms) => {
        await sleep(ms);
        await turn.finish();
      };
      const restarted = factory(db, world);
      await restarted.recover();
      const ended = await runToEnd(restarted, db, world);
      const choices = (await db.stepsForRun(ended.id)).filter(
        (step) => step.role === "foreman" && step.state === "read",
      );

      expect(await history(db, ended)).toEqual(["RECEIVED", "read", "decide", "REJECTED"]);
      expect(choices).toHaveLength(1);
      expect(choices[0]).toMatchObject({
        id: choice.id,
        status: "succeeded",
        agent_commands: choice.agent_commands,
        outcome: { skill: "transition", route: "decide" },
      });
      expect(choices[0]!.reattaches).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      world.sb.cleanup();
    }
  });

  dbTest("an operator task starts at the Blueprint entry even with an automation named dashboard", async () => {
    const dir = inlineStages();
    writeOfsFile(
      dir,
      "automations/dashboard/automation.md",
      `---
stage: decide
triggers:
  - provider: github
    event: issue_labeled
    filter:
      repos: [example/api]
      labels: [dashboard]
---
Use the automation's entry.
`,
    );
    const world = outside(dir);
    world.gh.issue(ISSUE, { title: "Open issue without an automation label" });
    const { db } = await freshDb();
    const eng = factory(db, world);

    const { run } = await eng.createOperatorRun("alice", { kind: "task", issue: ISSUE });
    await cycle(eng);

    expect(await history(db, run)).toEqual(["RECEIVED", "read"]);
  });

  dbTest("an operator task refuses a closed issue", async () => {
    const world = outside(inlineStages());
    world.gh.issue(ISSUE, { state: "closed" });
    const { db } = await freshDb();
    const eng = factory(db, world);

    await expect(eng.createOperatorRun("alice", { kind: "task", issue: ISSUE })).rejects.toMatchObject({
      kind: "invalid",
      message: "Choose an open issue.",
    });
    expect(await db.listRuns()).toEqual([]);
  });

  dbTest("an operator task refuses an issue with an open run", async () => {
    const world = outside(inlineStages());
    const { db } = await freshDb();
    const eng = factory(db, world);
    const { run } = await eng.createOperatorRun("alice", { kind: "task", issue: ISSUE });

    await expect(eng.createOperatorRun("alice", { kind: "task", issue: ISSUE })).rejects.toMatchObject({
      kind: "wrong_state",
      message: "This issue already has an open run.",
    });
    expect((await db.listRuns()).map(({ id }) => id)).toEqual([run.id]);
  });

  dbTest("Retry refuses an escalated question with the same message as Restart", async () => {
    const world = outside(inlineStages());
    const { db } = await freshDb();
    const eng = factory(db, world);
    const { run } = await eng.createOperatorRun("alice", { kind: "question", text: "Which runs escalated?" });
    await db.move(run.id, "ESCALATED", "the Foreman could not answer the question");
    const refusal = { kind: "invalid", message: "Submit a new question to start another run." };

    await expect(eng.restartRun(run.id)).rejects.toMatchObject(refusal);
    await expect(eng.retryRun(run.id)).rejects.toMatchObject(refusal);
  });

  dbTest("root Worker Stages and Transition picks receive no factory read snapshot", async () => {
    const world = outside(inlineStages());
    const { db } = await freshDb();
    await runToEnd(factory(db, world), db, world);
    const turns = world.agentCalls.map((call) => call.skill);
    const uploads = world.sb.uploads.map((upload) => upload.path);

    expect(turns).toContain("triage");
    expect(turns).toContain("transition");
    expect(uploads).not.toContain("/workspace/.factory/factory-runs.json");
    expect(world.agentCalls.every((call) => !call.command.includes("--mcp-config"))).toBe(true);
  });

  async function threadForFollowUp() {
    const { db } = await freshDb();
    const world = outside(inlineStages());
    world.results.followup = () => ({ skill: "followup", reply: "Here is what I found." });
    const eng = factory(db, world);
    const run = await untilState(eng, db, world, "read");
    await cycle(eng);
    const threads = runThreads(
      {
        dataDir: world.dataDir,
        factories: [{ name: run.factory, definition: world.cfg, redactor: new Redactor(REDACTION) }],
      },
      db,
    );
    const thread = await threads.getOrCreate(run.factory, run.id);
    if (!thread) throw new Error("the run has no thread");
    return { db, eng, world, run, thread, threads };
  }

  dbTest("a question run answers in its Run Thread and leaves the repository alone", async () => {
    const { db } = await freshDb();
    const world = outside(inlineStages());
    world.gh.issues.clear();
    const eng = factory(db, world);
    const question = "Which runs escalated this week?";
    world.results.followup = () => ({ skill: "followup", reply: "No runs escalated." });

    const { run } = await eng.createOperatorRun("alice", { kind: "question", text: question });
    await sweepDuringTurn(eng, db, world, run, "followup");
    await cycle(eng);
    const threads = runThreads(
      {
        dataDir: world.dataDir,
        factories: [{ name: run.factory, definition: world.cfg, redactor: new Redactor(REDACTION) }],
      },
      db,
    );
    const lookup = await threads.ofRun(run.factory, run.id);
    const thread = lookup?.thread && (await threads.read(run.factory, lookup.thread.id));

    expect(await db.getRun(run.id)).toMatchObject({ state: "DONE", branch: null, pr: {} });
    expect(world.gh.pulls).toEqual([]);
    expect(sh(world.remote, "git for-each-ref --format='%(refname)' refs/heads")).toBe("refs/heads/main");
    expect(thread && thread.conversation?.followUps).toMatchObject([{ text: question, reply: "No runs escalated." }]);
  });

  dbTest("the sweep keeps a running follow-up's sandbox after the run is done", async () => {
    const dir = flatOfs();
    addOfsIntake(dir);
    const { db, eng, o: world, run } = await play(dir);
    world.results.followup = () => ({ skill: "followup", reply: "Here is what I found." });
    if (run.state !== "DONE") throw new Error(`the run ended in ${run.state}`);
    await eng.sendFollowUp(run.id, "alice", "What did you find?");

    await sweepDuringTurn(eng, db, world, run, "followup");

    expect((await db.followUps(run.id))[0]?.step).toMatchObject({
      status: "succeeded",
      outcome: { reply: "Here is what I found." },
    });
  });

  dbTest("a question only sees the newest 500 factory runs and list_runs reports truncation", async () => {
    const world = outside(inlineStages());
    world.gh.issues.clear();
    const { db } = await freshDb();
    const eng = factory(db, world);
    const { run } = await eng.createOperatorRun("alice", { kind: "question", text: "What ran lately?" });
    for (let index = 0; index < 500; index++) {
      const id = `history-${index}`;
      await db.createRun(id, run.factory, run.ticket, world.cfg.version, "test");
      await db.move(id, "DONE");
    }
    let listing: unknown;
    let oldest: unknown;
    world.results.followup = ({ root }) => {
      const results = callFactoryTools(root, [
        { name: "list_runs", arguments: { offset: 499 } },
        { name: "read_run", arguments: { run_id: run.id } },
      ]);
      [listing, oldest] = results;
      return { skill: "followup", reply: "Here is the recent history." };
    };
    await cycle(eng);
    await cycle(eng);

    expect(await db.getRun(run.id)).toMatchObject({ state: "DONE" });
    expect(listing).toEqual({ truncated: true, runs: [expect.objectContaining({ state: "DONE" })] });
    expect(oldest).toBeNull();
  });

  dbTest("a question is answered without read tools when uploading their snapshot fails", async () => {
    const world = outside(inlineStages());
    world.gh.issues.clear();
    const { db } = await freshDb();
    const eng = factory(db, world);
    const upload = world.sb.upload.bind(world.sb);
    vi.spyOn(world.sb, "upload").mockImplementation(async (id, path, data) => {
      if (path === "/workspace/.factory/factory-runs.json") throw new Error("snapshot upload failed");
      return upload(id, path, data);
    });
    let providedTools = false;
    world.results.followup = (call) => {
      providedTools = call.command.includes("--mcp-config");
      return { skill: "followup", reply: "I can still answer." };
    };
    const { run } = await eng.createOperatorRun("alice", { kind: "question", text: "Can you still answer?" });
    await cycle(eng);
    await cycle(eng);

    expect(await db.getRun(run.id)).toMatchObject({ state: "DONE" });
    expect(providedTools).toBe(false);
  });

  dbTest("an agy Foreman answers when MCP registration is refused and cleans up", async () => {
    const world = outside(inlineStages());
    world.cfg.workers.get("driver")!.provider = "agy";
    world.gh.issues.clear();
    const { db } = await freshDb();
    const eng = factory(db, world);
    const authPath = join(tmp("agy-auth-"), "token");
    writeFileSync(authPath, "fake auth");
    const previousAuthPath = process.env.FACTORY_AGY_AUTH_FILE;
    process.env.FACTORY_AGY_AUTH_FILE = authPath;
    try {
      world.sb.before.push((_id, command) => {
        if (command.startsWith("agy mcp add ")) return { exitCode: 1, stdout: "", stderr: "registration refused" };
        if (command === "agy mcp remove factory") return { exitCode: 0, stdout: "", stderr: "" };
      });
      world.results.followup = () => ({ skill: "followup", reply: "I can still answer." });
      const { run } = await eng.createOperatorRun("alice", { kind: "question", text: "Can you still answer?" });
      await cycle(eng);
      await cycle(eng);
      const commands = world.sb.commands.map(({ command }) => command);

      expect(await db.getRun(run.id)).toMatchObject({ state: "DONE" });
      expect(commands).toContain("agy mcp remove factory");
      expect(commands).toContainEqual(expect.stringMatching(/^rm -f .*factory-runs\.json$/));
    } finally {
      if (previousAuthPath === undefined) delete process.env.FACTORY_AGY_AUTH_FILE;
      else process.env.FACTORY_AGY_AUTH_FILE = previousAuthPath;
    }
  });

  dbTest("a thrown Foreman turn clears the read tool files", async () => {
    const world = outside(inlineStages());
    world.gh.issues.clear();
    const { db } = await freshDb();
    const eng = factory(db, world);
    let configWasPresent = false;
    vi.spyOn(world.sb, "startCommand").mockImplementation(async (id) => {
      configWasPresent = existsSync(join(world.sb.root(id), "workspace/.factory/factory-mcp.json"));
      throw new Error("the Foreman turn disconnected");
    });
    await eng.createOperatorRun("alice", { kind: "question", text: "Which runs escalated?" });
    await cycle(eng);
    const fileRemoval = world.sb.commands.find(({ command }) =>
      command.startsWith("rm -f /workspace/.factory/factory-mcp.json "),
    );

    expect(configWasPresent).toBe(true);
    expect(fileRemoval?.command).toContain("/workspace/.factory/factory-runs.json");
  });

  function callFactoryTools(root: string, tools: Array<{ name: string; arguments: Dict }>): Array<unknown> {
    const config = JSON.parse(readFileSync(join(root, "workspace/.factory/factory-mcp.json"), "utf8"));
    const server = config.mcpServers.factory;
    const input =
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        ...tools.map((params, index) => ({ jsonrpc: "2.0", id: index + 2, method: "tools/call", params })),
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n";
    const output = execFileSync(
      process.execPath,
      server.args.map((path: string) => join(root, path)),
      { input, encoding: "utf8" },
    );
    const calls = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    return tools.map((_, index) => {
      const text = calls.find((entry) => entry.id === index + 2)?.result?.content?.[0]?.text;
      return text === undefined ? undefined : JSON.parse(text);
    });
  }

  dbTest(
    "the Foreman's MCP tools filter its own factory's runs and redact stored secrets from milestones",
    async () => {
      const { db, eng, world, run } = await threadForFollowUp();
      const ticket = { ...run.ticket, labels: ["priority"] };
      await db.createRun("own-run", run.factory, ticket, world.cfg.version, "test");
      await db.createRun("other-run", "other-factory", ticket, world.cfg.version, "test");
      await db.move("own-run", "ESCALATED", `Verification failed with ${GH_TOKEN}`);
      await db.move("other-run", "ESCALATED", "Private outcome");
      let results: Array<unknown> = [];
      world.results.followup = ({ root }) => {
        results = callFactoryTools(root, [
          { name: "list_runs", arguments: { state: "ESCALATED", labels: ["priority"], since: "2000-01-01T00:00:00Z" } },
          { name: "list_runs", arguments: { before: "2000-01-01T00:00:00Z" } },
          { name: "read_run", arguments: { run_id: "own-run" } },
          { name: "read_run", arguments: { run_id: "other-run" } },
        ]);
        return { skill: "followup", reply: "One run escalated." };
      };
      await eng.sendFollowUp(run.id, "alice", "Did any priority runs escalate?");
      await cycle(eng);
      const [filtered, before, own, other] = results;

      expect(filtered).toMatchObject({ runs: [{ id: "own-run" }] });
      expect(before).toEqual({ runs: [] });
      expect(own).toMatchObject({
        run: { id: "own-run", state: "ESCALATED" },
        milestones: expect.arrayContaining([
          expect.objectContaining({ to: "ESCALATED", reason: "Verification failed with [REDACTED]" }),
        ]),
      });
      expect(JSON.stringify(own)).not.toContain(GH_TOKEN);
      expect(other).toBeNull();
      expect(JSON.stringify(results)).not.toContain("Private outcome");
    },
  );

  dbTest("a follow-up resumes the Foreman's session and posts its answer in the thread", async () => {
    const { db, eng, world, run, thread, threads } = await threadForFollowUp();
    let received: unknown;
    world.results.followup = (call) => {
      received = JSON.parse(readFileSync(join(call.root, "workspace/.factory/follow-up.json"), "utf8"));
      return { skill: "followup", reply: "The issue is within scope." };
    };
    await eng.sendFollowUp(run.id, "alice", "Is the issue within scope?");
    await cycle(eng);
    const detail = await threads.read(run.factory, thread.id);
    const turn = (await db.stepsForRun(run.id)).find((step) => step.outcome?.skill === "followup");
    const session = turn?.transcripts?.[0]
      ? JSON.parse(readFileSync(turn.transcripts[0], "utf8").split("\n")[0]!).session_id
      : null;

    // state verification
    expect(received).toMatchObject({ text: "Is the issue within scope?", author: "alice" });
    expect(session).toBe("session-sb-1");
    expect(detail?.conversation?.messages).toContainEqual(
      expect.objectContaining({ text: "working token [REDACTED]" }),
    );
    expect(detail?.conversation?.followUps).toMatchObject([
      { text: "Is the issue within scope?", reply: "The issue is within scope." },
    ]);
  });

  dbTest("a follow-up waits for another Worker to hand back and reaches the Foreman with its outputs", async () => {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.start.to = "read";
      definition.blueprint.stages = {
        read: { worker: "driver", prompt: "Read the issue.", to: "investigate" },
        investigate: {
          worker: "checker",
          prompt: "Investigate the issue.",
          outputs: "One finding.",
          to: [
            { stage: "rejected", when: "Already handled" },
            { stage: "end", when: "Complete" },
          ],
        },
      };
    });
    writeOfsFile(dir, "workers/checker/worker.md", "---\nworkerRole: custom\n---\nInvestigate.\n");
    addOfsIntake(dir);
    const world = outside(dir);
    world.results.stage = () => ({ skill: "stage", summary: "Investigated.", outputs: { finding: "Already handled" } });
    let received: unknown;
    world.results.followup = (call) => {
      received = JSON.parse(readFileSync(join(call.root, "workspace/.factory/follow-up.json"), "utf8"));
      return { skill: "followup", reply: "The issue has already been handled." };
    };
    const { db } = await freshDb();
    const eng = factory(db, world);
    const run = await untilState(eng, db, world, "investigate");
    const threads = runThreads(
      {
        dataDir: world.dataDir,
        factories: [{ name: run.factory, definition: world.cfg, redactor: new Redactor(REDACTION) }],
      },
      db,
    );
    const thread = await threads.getOrCreate(run.factory, run.id);
    if (!thread) throw new Error("the run has no thread");
    const child = world.sb.holdNextTurn("stage");
    const sleep = world.clock.sleep.bind(world.clock);
    world.clock.sleep = async (ms) => {
      await world.sb.nextTurnEnd();
      await sleep(ms);
    };
    await eng.advance(run);
    await child.started;
    await eng.sendFollowUp(run.id, "alice", "What did the investigation find?");
    await eng.advance(run);
    const working = await threads.read(run.factory, thread.id);
    await child.finish();
    await Promise.all(eng.inflight);
    await cycle(eng);
    const handedBack = await threads.read(run.factory, thread.id);
    await cycle(eng);
    await cycle(eng);
    const ended = await threads.read(run.factory, thread.id);

    // state verification
    expect(working?.conversation?.followUps[0]?.reply).toBeNull();
    expect(handedBack?.conversation?.followUps[0]?.reply).toBe("The issue has already been handled.");
    expect(received).toMatchObject({ outputs: { finding: "Already handled" } });
    expect(ended?.run.state).toBe("REJECTED");
  });

  dbTest("a follow-up within a nested Scope uses only the root Foreman's session in the Run Thread", async () => {
    const directory = nestedOfs((definition) => {
      definition.blueprint.start.to = "read";
      definition.blueprint.stages.read = { worker: "driver", prompt: "Read.", to: "work" };
    });
    addOfsIntake(directory);
    const world = outside(directory);
    const { db } = await freshDb();
    const eng = factory(db, world);
    const run = await untilState(eng, db, world, "implement");
    world.results.stage = () => ({ skill: "stage", summary: "Reviewed", outputs: { review: "Ready" } });
    world.results.transition = (call) =>
      chooseTransition(call, transitionContext(call).stage === "review" ? "end" : undefined);
    world.results.followup = () => ({ skill: "followup", reply: "The Scope has implemented the change." });
    const outsideAgent = world.sb.agent;
    const scopeAgent = cannedAgent(world.results, "Scope driver routing");
    world.sb.agent = (call) =>
      call.skill === "transition" && transitionContext(call).stage === "review" ? scopeAgent(call) : outsideAgent(call);
    const threads = runThreads(
      {
        dataDir: world.dataDir,
        factories: [{ name: run.factory, definition: world.cfg, redactor: new Redactor(REDACTION) }],
      },
      db,
    );
    const thread = (await threads.getOrCreate(run.factory, run.id))!;
    const child = world.sb.holdNextTurn("implement");
    const sleep = world.clock.sleep.bind(world.clock);
    world.clock.sleep = async (ms) => {
      await world.sb.nextTurnEnd();
      await sleep(ms);
    };
    await eng.advance(run);
    await child.started;
    await eng.sendFollowUp(run.id, "alice", "How far did the Scope get?");
    await eng.advance(run);
    const during = await db.followUps(run.id);
    await child.finish();
    await Promise.all(eng.inflight);
    await runToEnd(eng, db, world);
    const steps = await db.stepsForRun(run.id);
    const session = (step: (typeof steps)[number] | undefined) =>
      JSON.parse(readFileSync(step!.transcripts![0]!, "utf8").split("\n")[0]!).session_id;
    const rootSession = session(steps.find((step) => step.state === "read"));
    const scopeSession = session(steps.find((step) => step.state === "implement" && !step.follow_up_id));
    const replySession = session(steps.find((step) => step.follow_up_id));
    const detail = await threads.read(run.factory, thread.id);

    expect(during[0]?.step).toBeNull();
    expect(replySession).toBe(rootSession);
    expect(replySession).not.toBe(scopeSession);
    expect(detail?.conversation?.messages).not.toContainEqual(
      expect.objectContaining({ text: "working Scope driver routing" }),
    );
  });

  dbTest("a follow-up restores the worktree and HEAD before saving the Foreman's session", async () => {
    const { eng, world, run, thread, threads } = await threadForFollowUp();
    let before: { head: string; status: string };
    world.sb.before.push((sandbox, command) => {
      if (command !== "mkdir -p /workspace/repo") return;
      const root = world.sb.roots.get(sandbox)!;
      const repo = join(root, "workspace/repo");
      mkdirSync(repo, { recursive: true });
      sh(repo, "git init -q && echo original > tracked && git add tracked && git commit -qm original", AUTHOR);
      writeFileSync(join(repo, "tracked"), "work already in progress");
      writeFileSync(join(repo, "scratch"), "existing untracked file");
      before = { head: sh(repo, "git rev-parse HEAD"), status: sh(repo, "git status --porcelain") };
    });
    world.results.followup = (call) => {
      const repo = join(call.root, "workspace/repo");
      sh(
        repo,
        "echo follow-up edit > tracked && git add tracked && git commit -qm follow-up && rm scratch && touch added",
        AUTHOR,
      );
      return { skill: "followup", reply: "The issue is within scope." };
    };
    const snapshot = world.sb.snapshot.bind(world.sb);
    let captured: unknown;
    vi.spyOn(world.sb, "snapshot").mockImplementation(async (sandbox) => {
      const repo = join(world.sb.roots.get(sandbox)!, "workspace/repo");
      captured = {
        head: sh(repo, "git rev-parse HEAD"),
        status: sh(repo, "git status --porcelain"),
        tracked: readFileSync(join(repo, "tracked"), "utf8"),
        scratch: existsSync(join(repo, "scratch")),
      };
      return snapshot(sandbox);
    });
    await eng.sendFollowUp(run.id, "alice", "Is it within scope?");
    await cycle(eng);
    const detail = await threads.read(run.factory, thread.id);

    expect(captured).toMatchObject({ ...before!, tracked: "work already in progress", scratch: true });
    expect(detail?.conversation?.followUps[0]?.reply).toBe("The issue is within scope.");
    expect(detail?.milestones).toContainEqual(expect.objectContaining({ kind: "follow_up_discarded" }));
  });

  dbTest("a follow-up that only refreshes git's index discards nothing", async () => {
    const { eng, world, run, thread, threads } = await threadForFollowUp();
    world.sb.before.push((sandbox, command) => {
      if (command !== "mkdir -p /workspace/repo") return;
      const repo = join(world.sb.roots.get(sandbox)!, "workspace/repo");
      mkdirSync(repo, { recursive: true });
      sh(repo, "git init -q && echo original > tracked && git add tracked && git commit -qm original", AUTHOR);
    });
    world.results.followup = (call) => {
      // A restored sandbox gives files new inodes; a Harness then reads the repo's status, which rewrites .git/index.
      const repo = join(call.root, "workspace/repo");
      sh(repo, "sleep 1.1 && cp tracked copy && mv copy tracked && git status --porcelain");
      return { skill: "followup", reply: "Nothing to change." };
    };
    await eng.sendFollowUp(run.id, "alice", "Anything to change?");
    await cycle(eng);
    const detail = await threads.read(run.factory, thread.id);

    expect(detail?.conversation?.followUps[0]?.reply).toBe("Nothing to change.");
    expect(detail?.milestones).not.toContainEqual(expect.objectContaining({ kind: "follow_up_discarded" }));
  });

  dbTest("serializes follow-up replies in UTC on a non-UTC database session", async () => {
    const { eng, db, run, thread, threads } = await threadForFollowUp();
    await eng.sendFollowUp(run.id, "alice", "What did you find?");
    await cycle(eng);
    await db.q("SET TIME ZONE 'Pacific/Honolulu'");
    const detail = await threads.read(run.factory, thread.id);
    const turn = detail?.conversation?.followUps[0];

    expect(turn?.at).toMatch(/Z$/);
    expect(turn?.answeredAt).toMatch(/Z$/);
  });

  dbTest.each(["AWAIT_GATE", "AWAIT_ANSWER"])("refuses follow-ups while the run is in %s", async (state) => {
    const { eng, db, run } = await threadForFollowUp();
    await db.move(run.id, state, "waiting for a person");

    await expect(eng.sendFollowUp(run.id, "alice", "What did you find?")).rejects.toMatchObject({
      kind: "waiting",
      message: "Reply to the open Gate or Question before sending a follow-up.",
    });
  });

  dbTest.each([true, false])(
    "a failed follow-up waits and retries up to three attempts (replies: %s)",
    async (replies) => {
      const { eng, db, world, run, thread, threads } = await threadForFollowUp();
      await eng.cancelRun(run.id, run.state_seq);
      let attempts = 0;
      world.results.followup = () => {
        attempts += 1;
        return replies && attempts === 3
          ? { skill: "followup", reply: "The issue is within scope." }
          : { skill: "followup" };
      };
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        await eng.sendFollowUp(run.id, "alice", "Is it within scope?");
        await cycle(eng);
        const first = await threads.read(run.factory, thread.id);
        const stepsAfterFirst = await db.stepsForRun(run.id);
        const failedAt = stepsAfterFirst.findLast((step) => step.follow_up_id)!.finished_at!.getTime();

        vi.setSystemTime(failedAt + 999);
        await cycle(eng);
        const attemptsBeforeFirstRetry = attempts;

        vi.setSystemTime(failedAt + 1000);
        await cycle(eng);
        const attemptsAfterFirstRetry = attempts;
        const stepsAfterRetry = await db.stepsForRun(run.id);
        const retryFailedAt = stepsAfterRetry.findLast((step) => step.follow_up_id)!.finished_at!.getTime();
        vi.setSystemTime(retryFailedAt + 1999);
        await cycle(eng);
        const attemptsBeforeLastRetry = attempts;

        vi.setSystemTime(retryFailedAt + 2000);
        await cycle(eng);
        vi.setSystemTime(retryFailedAt + 30_000);
        await cycle(eng);
        const detail = await threads.read(run.factory, thread.id);

        expect(first?.conversation?.followUps[0]).toMatchObject({ reply: null, failed: false });
        expect(attemptsBeforeFirstRetry).toBe(1);
        expect(attemptsAfterFirstRetry).toBe(2);
        expect(attemptsBeforeLastRetry).toBe(2);
        expect(attempts).toBe(3);
        expect(detail?.conversation?.followUps[0]).toMatchObject({
          failed: !replies,
          reply: replies ? "The issue is within scope." : null,
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  async function anotherFollowUpRun(setup: Awaited<ReturnType<typeof threadForFollowUp>>, number: number) {
    const { db, run, world } = setup;
    const queued = await db.createRun(
      `follow-up-run-${number}`,
      run.factory,
      { ...run.ticket, ref: `example/api#${number}` },
      world.cfg.version,
      run.automation ?? "",
    );
    if (!queued) throw new Error("could not queue another run");
    return queued;
  }

  dbTest("a running follow-up uses the factory's run slot until its reply is ready", async () => {
    const setup = await threadForFollowUp();
    const { eng, db, world, run } = setup;
    const terminal = (await eng.cancelRun(run.id, run.state_seq)).run;
    const queued = await anotherFollowUpRun(setup, 8);
    await eng.sendFollowUp(run.id, "alice", "Why did this run end?");
    const turn = world.sb.holdNextTurn("followup");
    await eng.advance(terminal);
    await turn.started;
    try {
      await eng.advance(queued);
      const during = await db.getRun(queued.id);
      expect(during?.state).toBe("RECEIVED");
    } finally {
      await turn.finish();
      await Promise.all(eng.inflight);
    }
    await eng.advance(queued);
    const after = await db.getRun(queued.id);
    expect(after?.state).toBe("read");
  });

  dbTest("a follow-up on an ended run waits for a free run slot", async () => {
    const setup = await threadForFollowUp();
    const { eng, db, world, run } = setup;
    const ended = (await eng.cancelRun(run.id, run.state_seq)).run;
    const other = await anotherFollowUpRun(setup, 8);
    await eng.advance(other);
    const holding = (await db.getRun(other.id))!;
    expect(holding.state, "precondition: the other run holds the only slot").toBe("read");
    await eng.sendFollowUp(run.id, "alice", "Why did this run end?");

    await eng.advance(ended);
    await Promise.all(eng.inflight);
    const during = await db.followUps(run.id);
    await eng.cancelRun(holding.id, holding.state_seq);
    await eng.advance(ended);
    await Promise.all(eng.inflight);
    const after = await db.followUps(run.id);

    expect(during[0]?.step).toBeNull();
    expect(after[0]?.step).toMatchObject({ status: "succeeded" });
    expect(world.agentCalls.filter((call) => call.skill === "followup")).toHaveLength(1);
  });

  dbTest("a follow-up waits for its queued run to start", async () => {
    const setup = await threadForFollowUp();
    const { eng, db, world, run } = setup;
    const queued = await anotherFollowUpRun(setup, 8);
    await eng.sendFollowUp(queued.id, "alice", "What will you check?");
    await eng.advance(queued);
    await Promise.all(eng.inflight);
    const during = await db.followUps(queued.id);

    expect(during[0]?.step).toBeNull();

    await eng.cancelRun(run.id, run.state_seq);
    await eng.advance(queued);
    const admitted = (await db.getRun(queued.id))!;
    await eng.advance(admitted);
    await Promise.all(eng.inflight);
    const after = await db.followUps(queued.id);

    expect(admitted.state).toBe("read");
    expect(after[0]?.step).toMatchObject({ status: "succeeded", state_seq: admitted.state_seq });
    expect(world.agentCalls.filter((call) => call.skill === "followup")).toHaveLength(1);
  });

  async function proposeFollowUp(
    setup: Awaited<ReturnType<typeof threadForFollowUp>>,
    action: { name: string; stage?: string },
  ) {
    const { eng, world, run, thread, threads } = setup;
    world.results.followup = () => ({ skill: "followup", reply: "I propose a run action.", action });
    await eng.sendFollowUp(run.id, "alice", "What should we do about this run?");
    await cycle(eng);
    const detail = await threads.read(run.factory, thread.id);
    const followUp = detail?.conversation?.followUps[0];
    if (!followUp?.action) throw new Error("the Foreman posted no proposal");
    return followUp;
  }

  dbTest.each(["read", "OPEN_PR", "GRADE"])(
    "an Orchestrator restart re-attaches a running follow-up in %s and records its reply once",
    async (state) => {
      const world = outside(inlineStages());
      const { db } = await freshDb();
      const sandboxes = new Mortal(world.sb);
      const first = factory(db, world, undefined, sandboxes);
      const reading = await untilState(first, db, world, "read");
      await cycle(first);
      if (state !== "read") await db.move(reading.id, state, "seeded");
      const run = (await db.getRun(reading.id))!;
      world.results.followup = () => ({ skill: "followup", reply: "The issue has been read." });
      const turn = world.sb.holdNextTurn("followup");
      const sleep = world.clock.sleep.bind(world.clock);
      world.clock.sleep = () => sandboxes.died;
      await first.sendFollowUp(run.id, "alice", "Has the issue been read?");
      await first.advance(run);
      await turn.started;
      await awaitRecordedAgent(db, run);
      const running = (await db.currentStep(run))!;
      sandboxes.die();

      world.clock.sleep = async (ms) => {
        await sleep(ms);
        await turn.finish();
      };
      const restarted = factory(db, world);
      try {
        await restarted.recover();
        await Promise.all(restarted.inflight);
        const steps = (await db.stepsForRun(run.id)).filter((step) => step.follow_up_id);

        expect(steps).toHaveLength(1);
        expect(steps[0]).toMatchObject({
          id: running.id,
          status: "succeeded",
          agent_commands: running.agent_commands,
          outcome: { reply: "The issue has been read." },
        });
        expect(steps[0]?.reattaches).toHaveLength(1);
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest.each([
    ["stopRun", "STOPPED"],
    ["cancelRun", "CANCELLED"],
  ] as const)("a follow-up interrupted by %s can answer after the move", async (action, state) => {
    const { eng, db, world, run, thread, threads } = await threadForFollowUp();
    world.results.followup = () => ({ skill: "followup", reply: "Here is what happened." });
    const turn = world.sb.holdNextTurn("followup");
    world.clock.sleep = async () => world.sb.nextTurnEnd();
    await eng.sendFollowUp(run.id, "alice", "What happened?");
    await eng.advance(run);
    await turn.started;
    await awaitRecordedAgent(db, run);
    const moved = await eng[action](run.id, run.state_seq);
    await turn.finish();
    await Promise.all(eng.inflight);
    await cycle(eng);
    const steps = (await db.stepsForRun(run.id)).filter((step) => step.follow_up_id);
    const detail = await threads.read(run.factory, thread.id);

    expect(moved.run.state).toBe(state);
    expect(steps.map((step) => step.status)).toEqual(["interrupted", "succeeded"]);
    expect(detail?.conversation?.followUps).toMatchObject([{ reply: "Here is what happened." }]);
  });

  dbTest.each([true, false])(
    "an Orchestrator restart confirms an applying approval only if it took effect (%s)",
    async (applied) => {
      const setup = await threadForFollowUp();
      const { eng, db, world, run, thread, threads } = setup;
      await proposeFollowUp(setup, { name: "cancel" });
      const [turn] = await db.followUps(run.id);
      await db.claimFollowUpDecision(turn!, "applying");
      if (applied) await eng.cancelRun(run.id, run.state_seq);
      else await cycle(eng);
      const restarted = factory(db, world);
      await restarted.recover();
      const detail = await threads.read(run.factory, thread.id);

      expect(detail?.run.state).toBe(applied ? "CANCELLED" : "read");
      expect(detail?.conversation?.followUps[0]?.action).toMatchObject({
        decision: applied ? "approved" : "failed",
      });
    },
  );

  dbTest("a replacement run confirms an approved Restart of an already ended run", async () => {
    const setup = await threadForFollowUp();
    const { eng, db, world, run, thread, threads } = setup;
    const ended = (await eng.cancelRun(run.id, run.state_seq)).run;
    const proposal = await proposeFollowUp({ ...setup, run: ended }, { name: "restart" });
    const finish = vi.spyOn(db, "finishFollowUpDecision").mockResolvedValueOnce(undefined);
    const replacement = await eng.decideFollowUp(ended.id, proposal.id, true);
    finish.mockRestore();
    await factory(db, world).recover();
    const detail = await threads.read(run.factory, thread.id);

    expect(replacement.run.id).not.toBe(run.id);
    expect(detail?.conversation?.followUps[0]?.action).toMatchObject({ decision: "approved" });
  });

  dbTest("a pending Cancel proposal permits routing and cancels only with approval", async () => {
    const setup = await threadForFollowUp();
    const { eng, db, world, run, thread, threads } = setup;
    const proposal = await proposeFollowUp(setup, { name: "cancel" });
    const routing = world.sb.holdNextTurn("transition");
    await eng.advance(run);
    const during = await db.workflowStep(run.id, run.state_seq);
    const before = await threads.read(run.factory, thread.id);
    if (during?.role === "foreman") await routing.started;
    try {
      expect(during?.role).toBe("foreman");
      expect(before?.run.state).toBe("read");
      expect(proposal.action).toMatchObject({ name: "cancel", decision: null });

      await eng.decideFollowUp(run.id, proposal.id, true);
      const after = await threads.read(run.factory, thread.id);

      expect(after?.run.state).toBe("CANCELLED");
      expect(after?.conversation?.followUps[0]?.action).toMatchObject({ decision: "approved" });
    } finally {
      if (during?.role === "foreman") await routing.finish();
      await Promise.all(eng.inflight);
    }
  });

  dbTest("a run moves while a proposal waits and refuses the stale approval", async () => {
    const setup = await threadForFollowUp();
    const { eng, db, run, thread, threads } = setup;
    const proposal = await proposeFollowUp(setup, { name: "cancel" });
    await cycle(eng);
    await cycle(eng);
    const moved = await db.getRun(run.id);
    const detail = await threads.read(run.factory, thread.id);

    expect(moved?.state).toBe("decide");
    expect(detail?.conversation?.followUps[0]?.action).toMatchObject({ decision: "expired" });
    await expect(eng.decideFollowUp(run.id, proposal.id, true)).rejects.toMatchObject({ kind: "wrong_state" });
  });

  dbTest("reject leaves the run in place and the proposal refuses a second decision", async () => {
    const setup = await threadForFollowUp();
    const { eng, run, thread, threads } = setup;
    const proposal = await proposeFollowUp(setup, { name: "cancel" });
    const result = await eng.decideFollowUp(run.id, proposal.id, false);
    const detail = await threads.read(run.factory, thread.id);

    expect(result.run.state_seq).toBe(run.state_seq);
    expect(detail?.conversation?.followUps[0]?.action).toMatchObject({ decision: "rejected" });
    await expect(eng.decideFollowUp(run.id, proposal.id, true)).rejects.toMatchObject({ kind: "wrong_state" });
  });

  dbTest.each([
    ["stop", { name: "stop" }, "STOPPED", "read"],
    ["rewind", { name: "rewind", stage: "read" }, "STOPPED", "read"],
    ["rerun", { name: "rerun", stage: "read" }, "read", null],
    ["restart", { name: "restart" }, "CANCELLED", null],
  ] as const)("applies an approved %s proposal", async (_label, action, state, resumeState) => {
    const setup = await threadForFollowUp();
    const { eng, db, run, thread, threads } = setup;
    const proposal = await proposeFollowUp(setup, action);
    const approved = await eng.decideFollowUp(run.id, proposal.id, true);
    const original = await db.getRun(run.id);
    const detail = await threads.read(run.factory, thread.id);

    expect(original).toMatchObject({ state, resume_state: resumeState, state_seq: run.state_seq + 1 });
    expect(detail?.conversation?.followUps[0]?.action).toMatchObject({ decision: "approved" });
    if (action.name === "restart") expect(approved.run.id).not.toBe(run.id);
  });

  dbTest.each([
    ["the second Foreman Stage resumes the first session in a new sandbox", false],
    ["an inline Stage retries from the saved session when its sandbox is lost", true],
  ] as const)("%s", async (_name, loseSandbox) => {
    const dir = inlineStages();
    const workspaceFiles: Array<boolean> = [];
    const { o, db, eng, run } = await play(dir, (world) => {
      if (loseSandbox) {
        world.sb.faultHooks.push((request) =>
          request.sandbox === "sb-3" && request.kind === "status" ? { status: 404 } : undefined,
        );
      }
      world.results.triage = (call) => {
        const path = "workspace/repo/stage-scratch.txt";
        if (call.command.includes("Read the issue.")) {
          writeIn(call.root, path, "Stage-local scratch");
          return { ...TRIAGE, route: "decide" };
        }
        workspaceFiles.push(existsSync(join(call.root, path)));
        return { ...TRIAGE, route: "rejected" };
      };
    });
    const steps = await db.stepsForRun(run.id);
    const stageSteps = steps.filter((step) => step.role === "triage");
    const transcripts = stageSteps
      .filter((step) => step.status === "succeeded")
      .map((step) => JSON.parse(readFileSync(step.transcripts![0]!, "utf8").split("\n")[0]!));
    const sandboxes = loseSandbox ? ["sb-1", "sb-2", "sb-3", "sb-4", "sb-5"] : ["sb-1", "sb-2", "sb-3", "sb-4"];
    await cycle(eng);

    expect(await history(db, run)).toEqual(["RECEIVED", "read", "decide", "REJECTED"]);
    expect(stageSteps.map((step) => step.status)).toEqual(
      loseSandbox ? ["succeeded", "failed", "succeeded"] : ["succeeded", "succeeded"],
    );
    expect(o.agentCalls.map((call) => call.sandbox)).toEqual(sandboxes);
    expect(o.sb.deleted).toEqual(sandboxes);
    expect(transcripts.map((turn) => turn.session_id)).toEqual(["session-sb-1", "session-sb-1"]);
    expect(workspaceFiles).toEqual(loseSandbox ? [false, false] : [false]);
    expect(o.sb.snapshotsDeleted).toEqual(o.sb.snapshots.map(({ snapshot }) => snapshot));
    expect(steps.every((step) => step.session_snapshot_id === null)).toBe(true);
  });

  dbTest("a missing session snapshot resumes the Foreman from its stored Transcript", async () => {
    const world = outside(inlineStages());
    const { db } = await freshDb();
    const engine = factory(db, world);
    let recovered: string | undefined;
    let inputs: unknown;
    world.results.triage = (call) => {
      if (call.command.includes("Read the issue.")) return { ...TRIAGE, route: "decide" };
      const transcript = join(call.root, "workspace/.factory/session-transcript.jsonl");
      if (existsSync(transcript)) recovered = readFileSync(transcript, "utf8");
      inputs = JSON.parse(readFileSync(join(call.root, "workspace/.factory/stage-inputs.json"), "utf8"));
      return { ...TRIAGE, route: "rejected" };
    };
    await cycle(engine);
    await cycle(engine);
    await cycle(engine);
    const previous = world.sb.snapshots.at(-1)!;
    await world.sb.deleteSnapshot(previous.snapshot);
    await cycle(engine);

    const run = await runToEnd(engine, db, world);
    const steps = await db.stepsForRun(run.id);
    const transcript = steps
      .slice(0, 2)
      .map((step) => readFileSync(step.transcripts![0]!, "utf8"))
      .join("");

    expect(run.state).toBe("REJECTED");
    expect(steps.map((step) => step.status)).toEqual(["succeeded", "succeeded", "succeeded", "succeeded"]);
    expect(recovered).toBe(transcript);
    expect(inputs).toMatchObject({ instructions: "The issue assessment.", stages: { read: { summary: "clear" } } });
    expect(world.agentCalls[2]?.command).toContain("session-transcript.jsonl");
    expect(world.agentCalls[2]?.command).not.toContain("--continue");
  });

  dbTest.each(["cancel", "restart"] as const)("a %s releases the old run's session snapshot", async (action) => {
    const world = outside(inlineStages());
    const { db } = await freshDb();
    const engine = factory(db, world);
    world.results.triage = () => ({ ...TRIAGE, route: "decide" });
    await cycle(engine);
    await cycle(engine);
    await cycle(engine);
    const run = (await db.runForIssue(`${world.gh.repo}#${ISSUE}`))!;
    const [snapshot] = world.sb.snapshots;
    if (action === "cancel") await engine.cancelRun(run.id, run.state_seq);
    else await engine.restartRun(run.id, run.state_seq);
    await cycle(engine);
    const steps = await db.stepsForRun(run.id);

    expect((await db.getRun(run.id))?.state).toBe("CANCELLED");
    expect(world.sb.snapshotsDeleted).toContain(snapshot!.snapshot);
    expect(steps[0]?.session_snapshot_id).toBeNull();
  });

  dbTest("a refused Move keeps the previous Worker session snapshot live", async () => {
    const world = outside(inlineStages());
    const { db } = await freshDb();
    const engine = factory(db, world);
    world.results.triage = (call) => ({
      ...TRIAGE,
      route: call.command.includes("Read the issue.") ? "decide" : "rejected",
    });
    for (let tick = 0; tick < 6; tick++) await cycle(engine);
    const run = (await db.runForIssue(`${world.gh.repo}#${ISSUE}`))!;
    const step = (await db.currentStep(run))!;
    const alreadyReleased = [...world.sb.snapshotsDeleted];
    const held = world.sb.snapshots
      .map(({ snapshot }) => snapshot)
      .filter((snapshot) => !alreadyReleased.includes(snapshot));
    const move = vi.spyOn(db, "move").mockResolvedValueOnce(false);

    await expect(engine.onSuccess(run, step)).rejects.toThrow();
    move.mockRestore();
    await engine.releaseSessionSnapshots();

    expect(world.sb.snapshotsDeleted).toEqual(alreadyReleased);
    expect((await db.stepsForRun(run.id)).flatMap((item) => item.session_snapshot_id ?? [])).toEqual(held);
  });

  dbTest("a snapshot is discarded when the Step's completion cannot be recorded", async () => {
    const world = outside(inlineStages());
    const { db } = await freshDb();
    const engine = factory(db, world);
    world.results.triage = () => ({ ...TRIAGE, route: "decide" });
    await cycle(engine);
    vi.spyOn(db, "completeStep").mockRejectedValueOnce(new Error("could not write Step result"));
    await cycle(engine);
    const run = (await db.runForIssue(`${world.gh.repo}#${ISSUE}`))!;
    const step = await db.currentStep(run);

    expect(step?.status).toBe("failed");
    expect(world.sb.snapshots).toHaveLength(1);
    expect(world.sb.snapshotsDeleted).toEqual(world.sb.snapshots.map(({ snapshot }) => snapshot));
  });

  dbTest("another Worker starts a child session and hands back its outputs", async () => {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.start.to = "read";
      definition.blueprint.stages = {
        read: { worker: "driver", prompt: "Read the issue.", to: "investigate" },
        investigate: {
          worker: "checker",
          prompt: "Investigate the issue.",
          inputs: "The issue assessment.",
          outputs: "One finding.",
          to: "decide",
        },
        decide: {
          worker: "driver",
          prompt: "Decide what to do.",
          inputs: "The finding.",
          to: [
            { stage: "rejected", when: "out of scope" },
            { stage: "end", when: "in scope" },
          ],
        },
      };
    });
    writeOfsFile(dir, "workers/checker/worker.md", "---\nworkerRole: custom\nmodel: child-model\n---\nInvestigate.\n");
    addOfsIntake(dir);
    const inputs: Array<unknown> = [];
    const readInputs = (call: AgentCall) => {
      const file = join(call.root, "workspace/.factory/stage-inputs.json");
      inputs.push(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
    };
    const { db, run } = await play(dir, (world) => {
      world.results.triage = (call) => {
        if (call.command.includes("Read the issue.")) return { ...TRIAGE, route: "investigate" };
        readInputs(call);
        return { ...TRIAGE, route: "rejected" };
      };
      world.results.stage = (call) => {
        readInputs(call);
        return { skill: "stage", summary: "Investigated.", outputs: { finding: "Already handled" } };
      };
    });
    const steps = await db.stepsForRun(run.id);
    const stageSteps = steps.filter((step) => step.role !== "foreman");
    const sessions = stageSteps.map(
      (step) => JSON.parse(readFileSync(step.transcripts![0]!, "utf8").split("\n")[0]!).session_id,
    );
    const child = stageSteps[1]!;

    expect(await history(db, run)).toEqual(["RECEIVED", "read", "investigate", "decide", "REJECTED"]);
    expect(sessions).toEqual(["session-sb-1", "session-sb-2", "session-sb-1"]);
    expect(child.model).toBe("child-model");
    expect(child.outcome?.child_run).toMatchObject({
      id: child.id,
      worker: "checker",
      inputs: { instructions: "The issue assessment.", stages: { read: { deliverable: TRIAGE.deliverable } } },
      outputs: { finding: "Already handled" },
    });
    expect(inputs).toMatchObject([
      { instructions: "The issue assessment.", stages: { read: { deliverable: TRIAGE.deliverable } } },
      { instructions: "The finding.", stages: { investigate: { finding: "Already handled" } } },
    ]);
  });

  dbTest.each(["approve", "decline"])(
    "an unplanned approval is a Question, and the %s reaches the asking Stage's Worker",
    async (reply) => {
      const dir = flatOfs();
      addOfsIntake(dir);
      const world = outside(dir);
      const asked = {
        skill: "question",
        prompt: "Approve this release note: 'Adds subtract'?",
        choices: ["approve", "decline"],
      };
      const prompts: Array<string> = [];
      world.results.implement = (call) => {
        prompts.push(call.command);
        return prompts.length === 1 ? asked : implementOk(call);
      };
      world.results.verify = (call) => verdict(call, { route: "end" });
      const { db } = await freshDb();
      const engine = factory(db, world);
      const ref = `${world.gh.repo}#${ISSUE}`;
      for (let tick = 0; tick < 6 && (await db.runForIssue(ref))?.state !== "AWAIT_ANSWER"; tick++) await cycle(engine);
      const waiting = (await db.runForIssue(ref))!;

      await engine.answerRun(waiting.id, reply, waiting.state_seq);
      const run = await runToEnd(engine, db, world);

      expect(waiting.state).toBe("AWAIT_ANSWER");
      expect(await history(db, run)).toEqual([
        "RECEIVED",
        "implement",
        "AWAIT_ANSWER",
        "implement",
        "verify",
        "OPEN_PR",
        "DONE",
      ]);
      expect(prompts).toHaveLength(2);
      expect(replyBlockOf(prompts[1]!)).toBe(reply);
      expect(requestBlockOf(prompts[1]!)).toContain("Approve this release note");
    },
  );

  dbTest("delivers a verified change when the Foreman chooses end", async () => {
    const dir = flatOfs();
    addOfsIntake(dir);
    const { o, db, run } = await play(dir, (world) => {
      world.results.verify = (call) => verdict(call);
    });
    // state verification
    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "verify", "OPEN_PR", "DONE"]);
    expect(run.pr).toMatchObject({ done: true });
    expect(o.gh.pulls).toHaveLength(1);
  });

  dbTest("escalates at end when a passing verdict belongs to an earlier head", async () => {
    const dir = flatOfs((definition: Dict) => {
      definition.blueprint.stages.verify.to = "revise";
      definition.blueprint.stages.revise = { worker: "builder", prompt: "Revise the change.", to: "end" };
    });
    addOfsIntake(dir);
    const { o, db, run } = await play(dir, implementEachRound);

    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "verify", "revise", "ESCALATED"]);
    expect(run.verdict).toMatchObject({ verdict: "pass" });
    expect(run.verdict?.commit_sha).not.toBe(run.head_sha);
    expect(await lastReason(db, run)).toContain(`verdict names ${run.verdict?.commit_sha}, head is ${run.head_sha}`);
    expect(o.gh.pulls).toEqual([]);
  });

  dbTest("escalates at end when a review Worker ran without a verify-role Stage", async () => {
    const dir = flatOfs((definition: Dict) => {
      const stages = definition.blueprint.stages;
      stages.implement.to = "review";
      stages.review = { worker: "checker", prompt: "Review the change.", to: "end" };
      delete stages.verify;
    });
    writeOfsFile(dir, "workers/checker/worker.md", "---\nworkerRole: review\n---\nReview the change.\n");
    addOfsIntake(dir);
    const { o, db, run } = await play(dir, (world) => {
      world.results.implement = (call) => ({ ...implementOk(call), route: "review" });
      world.results.stage = () => ({ skill: "stage", summary: "Reviewed", route: "end" });
    });
    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "review", "ESCALATED"]);
    expect(await lastReason(db, run)).toContain("no verify-role Stage passed on the head commit");
    expect(o.gh.pulls).toEqual([]);
  });

  dbTest.each([
    ["pass", "DONE", 1],
    ["fail", "ESCALATED", 0],
  ])(
    "records adverse review findings and lets the %s verify verdict decide delivery",
    async (verdictValue, state, pulls) => {
      const dir = flatOfs((definition: Dict) => {
        definition.max_fix_attempts = 1;
        definition.blueprint.stages.implement.to = "review";
        definition.blueprint.stages.review = { worker: "reviewer", prompt: "Review the change.", to: "verify" };
        definition.blueprint.stages.verify.to = [
          { stage: "end", when: "The verdict passed" },
          { stage: "implement", when: "The verdict failed" },
        ];
      });
      writeOfsFile(dir, "workers/reviewer/worker.md", "---\nworkerRole: review\n---\nRead the change.\n");
      addOfsIntake(dir);
      const summary = "The change fails the maintainability review.";
      const { o, db, run } = await play(dir, (world) => {
        implementEachRound(world);
        const implement = world.results.implement!;
        world.results.implement = (call) => ({ ...implement(call), route: "review" });
        world.results.stage = () => ({ skill: "stage", summary, route: "verify" });
        world.results.verify = (call) => verdict(call, { verdict: verdictValue, route: "end" });
        world.results.transition = (call) =>
          chooseTransition(
            call,
            transitionContext(call).stage === "verify" && verdictValue === "fail" ? "implement" : undefined,
          );
      });
      const review = (await db.stepsForRun(run.id)).find((step) => step.state === "review");
      // state verification
      expect(review).toMatchObject({ status: "succeeded", outcome: { summary } });
      expect(run.state).toBe(state);
      expect(run.verdict_history).toEqual([
        expect.objectContaining({ verdict: verdictValue }),
        ...(verdictValue === "fail" ? [expect.objectContaining({ verdict: "fail" })] : []),
      ]);
      expect(run.verdict).toMatchObject({ verdict: verdictValue, commit_sha: run.head_sha });
      expect(o.gh.pulls).toHaveLength(pulls);
      expect(o.agentCalls.find((call) => call.skill === "stage")?.command).toContain(
        "Report review findings in the summary.",
      );
    },
  );

  dbTest("sends a failed verify verdict back to implement before escalating at the fix limit", async () => {
    const dir = flatOfs((definition: Dict) => {
      definition.max_fix_attempts = 1;
      definition.blueprint.stages.verify.to = [
        { stage: "end", when: "The verdict passed" },
        { stage: "implement", when: "The verdict failed" },
      ];
    });
    addOfsIntake(dir);
    const { o, db, run } = await play(dir, (world) => {
      implementEachRound(world);
      world.results.verify = (call) => verdict(call, { verdict: "fail", summary: "still wrong", route: "end" });
      world.results.transition = (call) =>
        transitionContext(call).stage === "verify"
          ? chooseTransition(call, "implement", "still wrong")
          : chooseTransition(call);
    });
    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "verify", "implement", "verify", "ESCALATED"]);
    expect(await lastReason(db, run)).toContain("still wrong (after 1 fix attempts)");
    expect(o.gh.pulls).toEqual([]);
  });

  dbTest("refuses a change to a default protected path before pushing", async () => {
    const dir = flatOfs();
    addOfsIntake(dir);
    const { o, db, run } = await play(dir, (world) => {
      world.results.implement = (call) => {
        writeFileSync(join(call.root, "workspace/repo/.github/workflows/ci.yml"), "on: [push, pull_request]\n");
        return implementOk(call);
      };
    });
    expect(run.state).toBe("ESCALATED");
    expect(await lastReason(db, run)).toContain(".github/workflows/ci.yml");
    expect(remoteSha(o.remote, `refs/heads/${runBranch(ISSUE, TITLE, run.id)}`)).toBeNull();
    expect(o.gh.pulls).toEqual([]);
  });

  for (const target of ["escalated", "rejected"]) {
    for (const sibling of [true, false]) {
      dbTest(`routes to ${target} ${sibling ? "as a sibling Stage" : "as an outcome"}`, async () => {
        const dir = flatOfs((definition) => {
          const stages: Dict = definition.blueprint.stages;
          stages.implement.to = [
            { stage: target, when: "the ordinary review needs a second look" },
            { stage: "verify", when: "the ordinary review is enough" },
          ];
          if (sibling) stages[target] = stages.verify;
        });
        addOfsIntake(dir);
        const { db, run } = await play(dir, (world) => {
          world.results.implement = (call) => ({ ...implementOk(call), route: target });
          world.results.verify = (call) => verdict(call, { route: "end" });
        });
        // state verification
        expect(await history(db, run)).toEqual(
          sibling
            ? ["RECEIVED", "implement", target, "OPEN_PR", "DONE"]
            : ["RECEIVED", "implement", target.toUpperCase()],
        );
      });
    }
  }
});

describe("each Stage runs in its own fresh sandbox", () => {
  dbTest(
    "one sandbox per Stage, each deleted when its Stage ends, and nothing a Stage leaves behind reaches the next",
    async () => {
      const { o, db, run } = await play(variant(), (o) => {
        o.results.implement = (call) => {
          writeIn(call.root, "workspace/leftover.txt", "outside the commit");
          return implementOk(call);
        };
      });
      const steps = await db.stepsForRun(run.id);
      const withSandbox = steps.filter((s) => s.sandbox_id !== null);
      expect(withSandbox.map((s) => s.state)).toEqual(["triage", "plan", "implement", "verify"]);
      expect(new Set(withSandbox.map((s) => s.sandbox_id)).size).toBe(4);
      expect(o.sb.created.map((c) => c.metadata["factory-step"])).toEqual(withSandbox.map((s) => s.id));
      expect(o.sb.deleted.sort()).toEqual(withSandbox.map((s) => s.sandbox_id!).sort());
      const [implementBox, verifyBox] = [withSandbox[2]!.sandbox_id!, withSandbox[3]!.sandbox_id!];
      expect(existsSync(join(o.sb.roots.get(implementBox)!, "workspace/leftover.txt"))).toBe(true);
      expect(existsSync(join(o.sb.roots.get(verifyBox)!, "workspace/leftover.txt"))).toBe(false);
    },
  );

  dbTest("goal-rounds of one Stage reuse its sandbox", async () => {
    const { o, db, run } = await play(variant(), (o) => {
      o.results.triage = () => ({ ...TRIAGE, verification: { run: "test -f round2" } });
      o.results.implement = (call) => {
        const second = o.agentCalls.filter((c) => c.skill === "implement").length === 2;
        const result = implementOk(call);
        if (second) writeFileSync(join(call.root, "workspace/repo/round2"), "");
        return result;
      };
    });
    const implementCalls = o.agentCalls.filter((c) => c.skill === "implement");
    expect(implementCalls).toHaveLength(2);
    expect(implementCalls[1]!.sandbox).toBe(implementCalls[0]!.sandbox);
    expect(implementCalls[1]!.command).toContain("--continue");
    const implementSteps = (await db.stepsForRun(run.id)).filter((s) => s.state === "implement");
    expect(implementSteps).toHaveLength(1);
    expect(o.sb.created.filter((c) => c.metadata["factory-step"] === implementSteps[0]!.id)).toHaveLength(1);
  });

  dbTest("a Stage gets the repo-wide, the Worker's own and the Stage's referenced Skills", async () => {
    const { o, db, run } = await play(variant());
    const steps = await db.stepsForRun(run.id);
    const implementIdx = steps.filter((s) => s.sandbox_id !== null).findIndex((s) => s.state === "implement");
    const skills = (files: Array<string>) =>
      files
        .flatMap((f) => (f.includes(".claude/skills/") && f.endsWith("SKILL.md") ? [f.split("/").at(-2)!] : []))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(skills(o.sb.extracted[implementIdx]!)).toEqual([
      "grade",
      "implement",
      "local-check",
      "plan",
      "triage",
      "verify",
    ]);
    // The foreman's sandbox does not get the implementer's own Skill.
    expect(skills(o.sb.extracted[0]!)).toEqual(["grade", "implement", "plan", "triage", "verify"]);
  });
});

// ---- the context the core puts around a Stage's instructions ----

describe("the core wraps each Stage's Markdown in the run's context", () => {
  /** The prompt a Worker received: the command carries it, shell-quoted. */
  const promptOf = (call: AgentCall): string => call.command;

  dbTest(
    "the Worker sees its Stage instructions and guardrails, and the Foreman receives the Transition conditions",
    async () => {
      const { o } = await play(variant((factory) => verifyTransitions(stageOf(factory, "verify"))));
      const implement = promptOf(o.agentCalls.find((c) => c.skill === "implement")!);
      expect(implement).toContain("# Implementer");
      expect(implement).toContain("Write the change and its tests.");
      expect(implement).toContain(".github/workflows/**");
      expect(implement).toContain("sh run-tests.sh");
      const verify = promptOf(o.agentCalls.find((c) => c.skill === "verify")!);
      expect(verify).toContain("Run the tests and review the diff.");
      const routing = transitionContext(o.agentCalls.find((call) => call.skill === "transition")!);
      expect(routing.routes.map(({ when }: { when: string }) => when)).toEqual([
        "every check passes",
        "a check failed and a fix is needed",
        "the failure cannot be fixed",
      ]);
    },
  );

  dbTest(
    "fix-attempt feedback reaches the next attempt, and the failing command's output reaches the next goal-round",
    async () => {
      let n = 0;
      const { o } = await play(
        variant((factory) => verifyTransitions(stageOf(factory, "verify"))),
        (o) => {
          o.results.transition = chooseFromVerdict;
          o.results.triage = () => ({ ...TRIAGE, verification: { run: "echo still-failing-output; test -f round2" } });
          o.results.implement = (call) => {
            const result = implementOk(call);
            const calls = o.agentCalls.filter((c) => c.skill === "implement").length;
            if (calls >= 2) writeFileSync(join(call.root, "workspace/repo/round2"), "");
            return result;
          };
          o.results.verify = (call) =>
            ++n === 1
              ? verdict(call, {
                  verdict: "fail",
                  summary: "no",
                  checks: [{ name: "unit tests", result: "fail", detail: "subtract is wrong for negatives" }],
                })
              : verdict(call);
        },
      );
      const implementCalls = o.agentCalls.filter((c) => c.skill === "implement");
      expect(promptOf(implementCalls[1]!)).toContain("still-failing-output");
      expect(implementCalls.some((c) => promptOf(c).includes("subtract is wrong for negatives"))).toBe(true);
    },
  );

  dbTest("the rules of enforced Stakes", async () => {
    const dir = variant((_f, d) => {
      mkdirSync(join(d, "stakes"));
      write(
        join(d, "stakes/no-any.md"),
        "---\ncheck: No new any.\nsuspended: false\n---\nNever use the any type in new code.\n",
      );
    });
    const { o } = await play(dir);
    expect(promptOf(o.agentCalls.find((c) => c.skill === "implement")!)).toContain(
      "Never use the any type in new code.",
    );
    // The reviewer does not see the rules the coder was held to.
    expect(promptOf(o.agentCalls.find((c) => c.skill === "verify")!)).not.toContain(
      "Never use the any type in new code.",
    );
  });
});

// ---- hard guardrails ----

describe("no route a Worker chooses gets past the hard guardrails", () => {
  dbTest("a change to a protected path is refused before it is pushed, and goes back as feedback", async () => {
    let n = 0;
    const { o, db, run } = await play(variant(), (o) => {
      o.results.implement = (call) => {
        if (++n === 1)
          writeFileSync(join(call.root, "workspace/repo/.github/workflows/ci.yml"), "on: [push, pull_request]\n");
        return implementOk(call);
      };
    });
    expect(await history(db, run)).toEqual([
      "RECEIVED",
      "triage",
      "plan",
      "implement",
      "implement",
      "verify",
      "OPEN_PR",
      "DONE",
    ]);
    expect(run.fix_attempts).toBe(1);
    expect(JSON.stringify(run.feedback)).toContain(".github/workflows/ci.yml");
    expect(await read2(o, run, ".github/workflows/ci.yml")).toBe("on: push\n");
  });

  dbTest(
    "a head that holds a protected-path commit made after the implement push fails verification and opens no PR",
    async () => {
      const o = outside(variant());
      const { db } = await freshDb();
      const eng = factory(db, o);
      const ref = `${o.gh.repo}#${ISSUE}`;
      let run = (await db.runForIssue(ref))!;
      // Tick until the implement stage has pushed its change and the run waits for verification.
      for (let i = 0; i < 40 && !(run?.state === "verify" && run.head_sha); i++) {
        await cycle(eng);
        run = (await db.runForIssue(ref))!;
      }
      expect(run.state).toBe("verify");
      // An external commit lands on the run branch after the push: only verification can still catch it.
      const clone = tmp("factory-external-");
      sh(
        clone,
        `git clone --quiet ${o.remote} work && cd work && git checkout --quiet ${run.head_sha} && printf 'on: [push, pull_request]\\n' > .github/workflows/ci.yml && git add -A && git commit --quiet -m external && git push --quiet origin HEAD:refs/heads/${runBranch(ISSUE, TITLE, run.id)}`,
        AUTHOR,
      );
      const external = sh(join(clone, "work"), "git rev-parse HEAD");
      await db.updateRun(run.id, { head_sha: external });
      const end = await runToEnd(eng, db, o);
      expect(end.state).toBe("ESCALATED");
      expect(o.gh.pulls).toEqual([]);
      const first = end.verdict_history![0]!;
      expect(first.verdict).toBe("fail");
      expect(JSON.stringify(first.checks)).toContain(".github/workflows/ci.yml");
      expect(first.summary).toContain(".github/workflows/ci.yml");
    },
  );

  dbTest("a verifier that keeps failing the change cannot loop past max_fix_attempts: the run escalates", async () => {
    const { o, db, run } = await play(
      variant((factory) => verifyTransitions(stageOf(factory, "verify"))),
      (o) => {
        implementEachRound(o);
        o.results.transition = chooseFromVerdict;
        o.results.verify = (call) => verdict(call, { verdict: "fail", summary: "still wrong" });
      },
    );
    const limit = o.cfg.limit("max_fix_attempts");
    expect(run.state).toBe("ESCALATED");
    expect(run.fix_attempts).toBe(limit);
    expect((await history(db, run)).filter((s) => s === "implement")).toHaveLength(limit + 1);
    expect(await lastReason(db, run)).toContain(`${limit} fix attempts`);
    expect(o.gh.pulls).toEqual([]);
  });

  dbTest(
    "a verifier that keeps failing a nested Stage's change escalates after max_fix_attempts, as a flat one does",
    async () => {
      const { o, db, run } = await play(
        variant((factory) => {
          nested(factory);
          verifyTransitions(stageOf(factory, "work").stages.verify);
        }),
        (o) => {
          implementEachRound(o);
          o.results.transition = chooseFromVerdict;
          o.results.verify = (call) => verdict(call, { verdict: "fail", summary: "still wrong" });
        },
      );
      const limit = o.cfg.limit("max_fix_attempts");
      expect(run.state).toBe("ESCALATED");
      expect(run.fix_attempts).toBe(limit);
      expect((await history(db, run)).filter((s) => s === "implement")).toHaveLength(limit + 1);
      expect(await lastReason(db, run)).toContain(`${limit} fix attempts`);
      expect(o.gh.pulls).toEqual([]);
    },
  );

  dbTest(
    "a failed verdict sends the change back to implement until its rework limit, then escalates before max_fix_attempts",
    async () => {
      const { o, db, run } = await play(
        variant((factory) => {
          stageOf(factory, "implement").rework_limit = 1;
          verifyTransitions(stageOf(factory, "verify"));
        }),
        (o) => {
          implementEachRound(o);
          o.results.transition = chooseFromVerdict;
          o.results.verify = (call) => verdict(call, { verdict: "fail", summary: "still wrong" });
        },
      );
      expect(o.cfg.limit("max_fix_attempts")).toBeGreaterThan(run.fix_attempts);
      expect(run.state).toBe("ESCALATED");
      expect(run.fix_attempts).toBe(1);
      expect((await history(db, run)).filter((s) => s === "implement")).toHaveLength(2);
      expect(await lastReason(db, run)).toContain("implement reached its rework limit of 1");
      expect(o.gh.pulls).toEqual([]);
    },
  );

  dbTest(
    "a state's reason is stored redacted, including a secret that the 1000-character cut would split",
    async () => {
      const SECRET = "sk-ant-TESTSECRET0123456789";
      const dir = flatOfs();
      addOfsIntake(dir);
      const o = outside(dir);
      const { db } = await freshDb();
      const eng = factory(db, o);
      const run = await untilState(eng, db, o, "implement");
      await eng.escalate(run, `${"a".repeat(990)}${SECRET}`);
      const ended = (await db.getRun(run.id))!;
      expect(ended.state).toBe("ESCALATED");
      expect(await lastReason(db, ended)).toContain("[REDACTED]");
      expect((await db.states(run.id)).some((s) => (s.reason ?? "").includes("sk-ant"))).toBe(false);
    },
  );

  dbTest(
    "a verifier that routes to done while the factory's own tamper finding stands does not open a PR",
    async () => {
      const { o, run } = await play(variant(), (o) => {
        o.results.implement = (call) => {
          const result = implementOk(call);
          writeIn(call.root, "workspace/repo/test/index.test.js", "test.skip('adds', () => {});\n");
          return result;
        };
        o.results.verify = (call) => verdict(call, { tamper_check: "clean", route: "done" });
      });
      expect(run.state).toBe("ESCALATED");
      expect(o.gh.pulls).toEqual([]);
    },
  );

  dbTest("a verifier whose own tamper check is suspicious cannot route to done", async () => {
    const { o, run } = await play(variant(), (o) => {
      o.results.verify = (call) =>
        verdict(call, { tamper_check: "suspicious", tamper_reasons: ["edited the checker"], route: "done" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(o.gh.pulls).toEqual([]);
  });

  dbTest("a verdict for another commit is no evidence: it cannot route to done", async () => {
    const { o, run } = await play(variant(), (o) => {
      o.results.verify = (call) => verdict(call, { commit_sha: o.base, route: "done" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(o.gh.pulls).toEqual([]);
  });
});

// ---- grading ----

describe("Grading of unaided Stake attachments is a core phase after verification", () => {
  const stake = "---\ncheck: No new any.\nsuspended: false\n---\nNever use the any type in new code.\n";
  const withStake = () => variant((_f, d) => writeOfsFile(d, "stakes/no-any.md", stake));

  /** The run takes the stake as an unaided attachment, as the schedule decides for a stake that is due for recall. */
  async function attachUnaided(db: PgDb, o: Outside): Promise<void> {
    const ref = `${o.gh.repo}#${ISSUE}`;
    const run = (await db.runForIssue(ref))!;
    const at = new Date();
    await db.q("UPDATE runs SET stakes_attached_at = $2 WHERE id = $1", run.id, at);
    await db.q(
      "INSERT INTO stake_attachments (run_id, stake, kind, rule, stake_check, attached_at) VALUES ($1, 'no-any', 'unaided', $2, $3, $4)",
      run.id,
      "Never use the any type in new code.",
      JSON.stringify("No new any."),
      at,
    );
  }

  dbTest("grades an OFS unaided attachment with scorerDefaults and no Grader Worker", async () => {
    const dir = flatOfs((definition: Dict) => {
      definition.scorerDefaults = { model: "stake-judge", runner: "judging" };
    });
    writeOfsFile(dir, "runners/judging.yaml", "platform:\n  arch: aarch64\n  linux:\n    dockerImage: judge-test:1\n");
    writeOfsFile(dir, "stakes/no-any.md", stake);
    addOfsIntake(dir);
    const o = outside(dir);
    o.results.verify = (call) => verdict(call, { route: "end" });
    const { db } = await freshDb();
    const eng = factory(db, o);
    await cycle(eng);
    await attachUnaided(db, o);
    const run = await runToEnd(eng, db, o);
    const gradeCall = o.agentCalls.find((call) => call.skill === "grade");
    // state verification
    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "verify", "GRADE", "OPEN_PR", "DONE"]);
    expect(await db.attachmentsForRun(run.id)).toMatchObject([{ stake: "no-any", kind: "unaided", grade: "good" }]);
    expect(gradeCall?.command).toContain("--model stake-judge");
    expect(gradeCall?.command).toContain("Grade each unaided Stake attachment");
    expect(o.sb.created).toContainEqual(expect.objectContaining({ image: "judge-test:1" }));
    expect(o.gh.pulls).toHaveLength(1);
  });

  dbTest("grades an OFS unaided attachment on the default model and Runner without scorerDefaults", async () => {
    const dir = flatOfs();
    writeOfsFile(dir, "stakes/no-any.md", stake);
    addOfsIntake(dir);
    const o = outside(dir);
    o.results.verify = (call) => verdict(call, { route: "end" });
    const { db } = await freshDb();
    const eng = factory(db, o);
    await cycle(eng);
    await attachUnaided(db, o);
    const run = await runToEnd(eng, db, o);
    const gradeCall = o.agentCalls.find((call) => call.skill === "grade");
    // state verification
    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "verify", "GRADE", "OPEN_PR", "DONE"]);
    expect(await db.attachmentsForRun(run.id)).toMatchObject([{ stake: "no-any", kind: "unaided", grade: "good" }]);
    expect(gradeCall?.command).not.toContain("--model");
    expect(o.sb.created).toContainEqual(expect.objectContaining({ image: "factory-test:1" }));
  });

  dbTest(
    "runs automatically between verification and the PR, outside the blueprint, and records the grades",
    async () => {
      const o = outside(withStake());
      const { db } = await freshDb();
      const eng = factory(db, o);
      await cycle(eng); // intake creates the run
      await attachUnaided(db, o);
      const run = await runToEnd(eng, db, o);
      expect(await history(db, run)).toEqual([
        "RECEIVED",
        "triage",
        "plan",
        "implement",
        "verify",
        "GRADE",
        "OPEN_PR",
        "DONE",
      ]);
      expect(o.cfg.blueprint!.stages.has("GRADE")).toBe(false);
      const attachments = await db.attachmentsForRun(run.id);
      expect(attachments).toMatchObject([{ stake: "no-any", kind: "unaided", grade: "good" }]);
      // The unaided rule is not in the coder's prompt: the coder is being recalled on it.
      expect(o.agentCalls.find((c) => c.skill === "implement")!.command).not.toContain(
        "Never use the any type in new code.",
      );
      // Grading uses the configured Stake judge model.
      const gradeStep = (await db.stepsForRun(run.id)).find((s) => s.state === "GRADE")!;
      expect(gradeStep.model).toBe("claude-opus-5-5");
      expect(o.gh.pulls).toHaveLength(1);
    },
  );

  dbTest.each([
    ["Stop", "Continue"],
    ["Stop", "Rerun OPEN_PR"],
    ["Escalate", "Continue"],
    ["Escalate", "Rerun OPEN_PR"],
  ])(
    "%s from OPEN_PR and %s grade the unaided attachments again, so their lapses reach the PR and their schedule moves",
    async (action, resume) => {
      const o = outside(withStake());
      o.results.grade = () => ({
        skill: "grade",
        grades: [
          {
            stake: "no-any",
            grade: "again",
            violation_count: 1,
            cited_lines: [{ path: "src/index.js", line: 1 }],
            reason: "the change used the any type",
          },
        ],
      });
      const { db } = await freshDb();
      const eng = factory(db, o);
      await cycle(eng);
      await attachUnaided(db, o);
      // The stake is in review, due for recall, with no lapse yet.
      const seeded = (await db.runForIssue(`${o.gh.repo}#${ISSUE}`))!;
      await db.q(
        "INSERT INTO stake_schedules (factory, stake, phase, gap_days, ease_percent, due_at) VALUES ($1, 'no-any', 'review', 5, 250, now())",
        seeded.factory,
      );
      const atPr = await untilState(eng, db, o, "OPEN_PR");
      if (action === "Stop") await eng.stopRun(atPr.id, atPr.state_seq);
      else await eng.escalate(atPr, "The PR step was interrupted");
      const paused = (await db.getRun(atPr.id))!;
      if (resume === "Continue") await eng.continueRun(paused.id, paused.state_seq);
      else await eng.rerunRun(paused.id, "OPEN_PR", paused.state_seq);
      const run = await runToEnd(eng, db, o);
      // state verification
      expect(await history(db, run)).toEqual([
        "RECEIVED",
        "triage",
        "plan",
        "implement",
        "verify",
        "GRADE",
        "OPEN_PR",
        action === "Stop" ? "STOPPED" : "ESCALATED",
        "GRADE",
        "OPEN_PR",
        "DONE",
      ]);
      expect(await db.attachmentsForRun(run.id)).toMatchObject([{ stake: "no-any", kind: "unaided", grade: "again" }]);
      expect(await db.q("SELECT stakes_scheduled_at FROM runs WHERE id = $1", run.id)).toMatchObject([
        { stakes_scheduled_at: expect.any(Date) },
      ]);
      expect(await db.stakeSchedules(run.factory)).toMatchObject([{ stake: "no-any", phase: "relearning", lapses: 1 }]);
      expect(o.gh.pulls).toHaveLength(1);
      expect(o.gh.pulls[0]!.body).toContain("## Stake lapses");
      expect(o.gh.pulls[0]!.body).toContain("- `no-any` (1 violation): the change used the any type");
    },
  );

  dbTest("does not run for a run with no unaided attachment", async () => {
    const { db, run } = await play(withStake());
    expect(await history(db, run)).not.toContain("GRADE");
    expect((await db.attachmentsForRun(run.id)).every((a) => a.kind === "enforced")).toBe(true);
  });

  dbTest(
    "does not run for a change that failed verification, and so cannot lapse a stake for work that never shipped",
    async () => {
      const o = outside(withStake());
      o.results.verify = (call) => verdict(call, { verdict: "fail", summary: "no", route: "implement" });
      const { db } = await freshDb();
      const eng = factory(db, o);
      await cycle(eng);
      await attachUnaided(db, o);
      const run = await runToEnd(eng, db, o);
      expect(run.state).toBe("ESCALATED");
      expect(await history(db, run)).not.toContain("GRADE");
    },
  );
});

/** The content of a file on the run's pushed branch. */
async function read2(o: Outside, run: Run, path: string): Promise<string> {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync("git", ["-C", o.remote, "show", `${run.head_sha}:${path}`], { encoding: "utf8" });
  return r.stdout;
}

// ---- an approved plan enters its Stage as any other route does ----

/** Tick until the run waits in `state`. A run that ends first fails the test. */
async function untilState(eng: Engine<StepCtx>, db: PgDb, o: Outside, state: string, max = 40): Promise<Run> {
  const ref = `${o.gh.repo}#${ISSUE}`;
  for (let i = 0; i < max; i++) {
    const run = await db.runForIssue(ref);
    if (run?.state === state) return run;
    if (run && ENDED.has(run.state)) throw new Error(`the run ended in ${run.state} before it reached ${state}`);
    await cycle(eng);
  }
  throw new Error(`the run did not reach ${state}; it is in ${(await db.runForIssue(ref))?.state}`);
}

describe("a comment that GitHub refuses for good does not strand a run", () => {
  const refusal = () => new GitHubError('POST /comments: HTTP 422: {"message":"Validation Failed"}', 422);
  const stopsEarly = () =>
    flatOfs((definition: Dict) => {
      definition.blueprint.stages.implement.to = [
        { stage: "end", when: "ready" },
        { stage: "escalated", when: "needs human judgment" },
        { stage: "rejected", when: "outside the scope" },
      ];
    });

  dbTest.each([
    ["escalated", "ESCALATED", "stopped and needs a person"],
    ["rejected", "REJECTED", "will not start"],
  ] as const)("a refused %s comment is recorded on the Step, and the run still ends", async (route, state, text) => {
    const dir = stopsEarly();
    addOfsIntake(dir);
    const { o, db, run } = await play(dir, (world) => {
      world.results.implement = (call) => ({ ...implementOk(call), route: "verify" });
      world.results.transition = () => ({ skill: "transition", route, reason: "Needs a person" });
      world.gh.commentFailure = (body) => (body.includes(text) ? refusal() : undefined);
    });
    const steps = await db.stepsForRun(run.id);

    expect(run.state).toBe(state);
    expect(await lastReason(db, run)).toContain("Needs a person");
    expect(o.gh.comments.filter(({ body }) => body.includes(text))).toEqual([]);
    expect(await o.sb.list()).toEqual([]);
    expect(steps.map(({ comment_undelivered }) => comment_undelivered).filter(Boolean)).toEqual([
      { output: route, reason: expect.stringContaining("422") },
    ]);
  });

  dbTest("a refused escalation comment after a failed step still escalates and kills the sandbox", async () => {
    const dir = flatOfs();
    addOfsIntake(dir);
    const { o, db, run } = await play(dir, (world) => {
      world.results.implement = () => {
        throw new Error("the Worker crashed");
      };
      world.gh.commentFailure = (body) => (body.includes("stopped and needs a person") ? refusal() : undefined);
    });

    const failed = (await db.stepsForRun(run.id)).filter(({ status }) => status === "failed");

    expect(run.state).toBe("ESCALATED");
    expect(await lastReason(db, run)).toContain("implement step failed");
    expect(await o.sb.list()).toEqual([]);
    expect(failed.at(-1)?.comment_undelivered).toEqual({ output: "escalated", reason: expect.stringContaining("422") });
  });

  dbTest("a refused escalation comment after a timed-out Step is recorded and shown as a milestone", async () => {
    const dir = stopsEarly();
    addOfsIntake(dir);
    const world = outside(dir);
    world.cfg.raw.timeouts_minutes.implement = 1;
    world.gh.commentFailure = (body) => (body.includes("stopped and needs a person") ? refusal() : undefined);
    const { db } = await freshDb();
    const engine = factory(db, world);
    const turn = world.sb.holdNextTurn("transition");
    const sleep = world.clock.sleep.bind(world.clock);
    world.clock.sleep = async (ms) => {
      await world.sb.nextTurnEnd();
      await sleep(ms);
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() - 50_000);
      const stage = await untilState(engine, db, world, "implement");
      await cycle(engine);
      vi.setSystemTime(stage.state_entered_at.getTime() + 55_000);
      await engine.advance(stage);
      await turn.started;
      const choice = (await db.currentStep(stage))!;
      vi.setSystemTime(choice.started_at!.getTime() + 61_000);
      await engine.advance((await db.getRun(stage.id))!);
      const run = (await db.getRun(stage.id))!;
      const recorded = (await db.getStep(choice.id))!;

      expect(run.state).toBe("ESCALATED");
      expect(await lastReason(db, run)).toContain("timed out");
      expect(recorded).toMatchObject({
        status: "interrupted",
        comment_undelivered: { output: "escalated", reason: expect.stringContaining("422") },
      });
      const milestones = runMilestones(run, await db.states(run.id), [], (text) => text, await db.stepsForRun(run.id));
      expect(milestones.filter(({ kind }) => kind === "comment_undelivered")).toMatchObject([
        { output: "escalated", stage: "implement" },
      ]);
    } finally {
      await turn.finish();
      await Promise.all(engine.inflight);
      vi.useRealTimers();
    }
  });

  dbTest("a refused escalation comment is recorded on the workflow Step, not on a Foreman follow-up Step", async () => {
    const dir = stopsEarly();
    addOfsIntake(dir);
    const world = outside(dir);
    world.gh.commentFailure = (body) => (body.includes("stopped and needs a person") ? refusal() : undefined);
    const { db } = await freshDb();
    const engine = factory(db, world);
    const stage = await untilState(engine, db, world, "implement");
    const workflow = (await db.createStep(stage, null, null, 1, "claude"))!;
    const turn = randomUUID();
    await db.addFollowUp(stage.id, turn, "operator", "How is it going?");
    const followUp = (await db.createStep(stage, null, null, 2, "claude", turn))!;

    await engine.escalate(stage, "needs a person");

    expect((await db.getStep(workflow.id))?.comment_undelivered).toEqual({
      output: "escalated",
      reason: expect.stringContaining("422"),
    });
    expect((await db.getStep(followUp.id))?.comment_undelivered).toBeNull();
  });

  dbTest("a Stage that times out before its Step starts still records the refused escalation comment", async () => {
    const dir = stopsEarly();
    addOfsIntake(dir);
    const world = outside(dir);
    world.cfg.raw.timeouts_minutes.implement = 1;
    world.gh.commentFailure = (body) => (body.includes("stopped and needs a person") ? refusal() : undefined);
    const { db } = await freshDb();
    const engine = factory(db, world);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const stage = await untilState(engine, db, world, "implement");
      const pending = (await db.createStep(stage, null, null, 1, "claude"))!;
      vi.setSystemTime(stage.state_entered_at.getTime() + 61_000);

      await engine.advance((await db.getRun(stage.id))!);

      expect((await db.getRun(stage.id))?.state).toBe("ESCALATED");
      expect(pending.status).toBe("pending");
      expect((await db.getStep(pending.id))?.comment_undelivered).toEqual({
        output: "escalated",
        reason: expect.stringContaining("422"),
      });
    } finally {
      await Promise.all(engine.inflight);
      vi.useRealTimers();
    }
  });

  dbTest("a refused pull request comment still completes OPEN_PR", async () => {
    const dir = flatOfs();
    addOfsIntake(dir);
    const { o, db, run } = await play(dir, (world) => {
      world.results.verify = (call) => verdict(call);
      world.gh.commentFailure = (body) => (body.includes("A pull request was opened") ? refusal() : undefined);
    });

    expect(await history(db, run)).toEqual(["RECEIVED", "implement", "verify", "OPEN_PR", "DONE"]);
    expect(run.pr).toMatchObject({ done: true });
    expect(o.gh.pulls).toHaveLength(1);
    expect(o.gh.comments.filter(({ body }) => body.includes("A pull request was opened"))).toEqual([]);
    expect((await db.stepsForRun(run.id)).find(({ state }) => state === "OPEN_PR")?.comment_undelivered).toEqual({
      output: "pr-opened",
      reason: expect.stringContaining("422"),
    });
  });
});
