/**
 * Runs a definition of the corpus from its automation to the end of its run: the real engine, step handlers, Postgres
 * and a git remote on disk, with GitHub, OpenSandbox and Claude Code faked (docs/testing.md). A definition's own
 * automation starts the run: the harness opens the issue its first GitHub trigger asks for. The Foreman's Transitions
 * come from a script of Stage names, and every Worker answers as the canned agent says; a test checks what the factory
 * does with those answers.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { automationIntake } from "../../src/adapters/automations.js";
import { NullNotifier } from "../../src/adapters/notify.js";
import { load } from "../../src/config.js";
import type { Config } from "../../src/config.js";
import type { Clock, EngineCtx, StepCtx } from "../../src/ctx.js";
import type { PgDb, Run } from "../../src/db.js";
import { Engine } from "../../src/engine.js";
import { createPushBroker } from "../../src/push-broker.js";
import { Redactor } from "../../src/redact.js";
import { execute } from "../../src/steps.js";
import { cannedAgent, FakeGitHub, makeRemote, tmp } from "../fakes.js";
import { LocalSandboxes } from "../fakes/local-sandboxes.js";
import type { AgentCall } from "../fakes/local-sandboxes.js";
import { REDACTION } from "../helpers.js";
import { GH_TOKEN } from "../step-harness.js";
import type { Dict } from "../step-harness.js";

export const ISSUE = 7;
/** The name of the engine context's configuration field, which the identifier denylist keeps out of new code. */
const CONFIG_KEY = "cfg";
const ENDED = new Set(["DONE", "ESCALATED", "REJECTED", "CANCELLED"]);

class FakeClock implements Clock {
  at = 1_000_000;
  now(): number {
    return this.at;
  }
  async sleep(ms: number): Promise<void> {
    this.at += ms;
  }
}

export const transitionContext = (call: AgentCall): Dict =>
  JSON.parse(readFileSync(join(call.root, "workspace/.factory/transition.json"), "utf8"));

/** A Worker that changes the file on every round, so each round commits something new. */
function implementEachRound(): (call: AgentCall) => Dict {
  let round = 0;
  return (call) => {
    writeFileSync(
      join(call.root, "workspace/repo/src/sub.js"),
      `module.exports = (a, b) => a - b; // round ${++round}\n`,
    );
    return { skill: "implement", status: "done", summary: "changed", commit_message: "Change", notes: "" };
  };
}

function passingVerdict(call: AgentCall): Dict {
  const head = JSON.parse(readFileSync(join(call.root, "workspace/.factory/verify-context.json"), "utf8")).head_sha;
  return {
    skill: "verify",
    verdict: "pass",
    tamper_check: "clean",
    commit_sha: head,
    summary: "looks right",
    checks: [{ name: "unit tests", result: "pass", detail: "1 passed" }],
    evidence: [],
  };
}

export interface CorpusWorld {
  config: Config;
  gh: FakeGitHub;
  sb: LocalSandboxes;
  remote: string;
  agentCalls: Array<AgentCall>;
  clock: FakeClock;
  dataDir: string;
  /** The Stage names the Foreman and the Scopes' drivers pick, in the order they are asked. */
  choices: Array<string>;
  /** The canned result per step kind. */
  results: Record<string, (call: AgentCall) => Dict>;
}

/**
 * The world of the definition at `root`: a fake GitHub holding one issue that its first GitHub trigger matches. `choices`
 * lists the Stage each Transition goes to; a Transition not in the list takes the Stage's first one.
 */
export function corpusWorld(root: string, choices: ReadonlyArray<string>): CorpusWorld {
  const config = load(root);
  config.raw.test_command = "sh run-tests.sh";
  const trigger = config.githubTriggers()[0];
  if (!trigger) throw new Error(`Fixture failed: ${root} has no GitHub trigger to start a run`);
  const { remote } = makeRemote();
  const gh = new FakeGitHub(config.targetRepo);
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const actor = { type: "User", login: "alice" };
  gh.issue(ISSUE, {
    title: "Add subtraction",
    labels: trigger.labels,
    assignees: trigger.assignees,
    events: [
      ...trigger.labels.map((name) => ({ event: "labeled", label: { name }, actor, created_at: at })),
      ...trigger.assignees.map((login) => ({ event: "assigned", assignee: { login }, actor, created_at: at })),
    ],
  });
  const agentCalls: Array<AgentCall> = [];
  const script = [...choices];
  const results: CorpusWorld["results"] = {
    triage: () => ({
      skill: "triage",
      decision: "accept",
      summary: "clear",
      deliverable: "A subtract function",
      verification: "unit test",
    }),
    implement: implementEachRound(),
    stage: () => ({ skill: "stage", summary: "Done" }),
    verify: passingVerdict,
    transition: (call) => ({
      skill: "transition",
      route: script.shift() ?? transitionContext(call).routes[0].to,
      reason: "Follow the corpus script",
    }),
  };
  const agent = cannedAgent(results, `token ${GH_TOKEN}`);
  const sb = new LocalSandboxes((call) => {
    agentCalls.push(call);
    return agent(call);
  });
  return {
    config,
    gh,
    sb,
    remote,
    agentCalls,
    clock: new FakeClock(),
    dataDir: tmp("factory-data-"),
    choices: script,
    results,
  };
}

export function engineFor(db: PgDb, world: CorpusWorld): Engine<StepCtx> {
  const githubToken = async () => GH_TOKEN;
  const ctx: EngineCtx<StepCtx> = {
    [CONFIG_KEY]: world.config,
    db,
    intake: automationIntake(world.config, world.gh),
    notifier: new NullNotifier(),
    redactor: new Redactor(REDACTION),
    sandboxes: world.sb,
    pushBroker: createPushBroker({
      db,
      [CONFIG_KEY]: world.config,
      githubToken,
      dataDir: world.dataDir,
      gitRemote: () => world.remote,
    }),
    gh: world.gh,
    githubToken,
    dataDir: world.dataDir,
    gitRemote: () => world.remote,
    clock: world.clock,
    execute,
  };
  return new Engine<StepCtx>(ctx);
}

async function cycle(engine: Engine<StepCtx>): Promise<void> {
  engine.lastIntake = 0;
  await engine.tick();
  await Promise.all(engine.inflight);
}

const refOf = (world: CorpusWorld): string => `${world.gh.repo}#${ISSUE}`;

/** Tick until the run is in `state` (a Stage, a wait or an end). */
export async function untilState(
  engine: Engine<StepCtx>,
  db: PgDb,
  world: CorpusWorld,
  state: string | "END",
  max = 60,
): Promise<Run> {
  for (let i = 0; i < max; i++) {
    const run = await db.runForIssue(refOf(world));
    if (run && (state === "END" ? ENDED.has(run.state) : run.state === state)) return run;
    if (run && ENDED.has(run.state)) throw new Error(`the run ended in ${run.state} before it reached ${state}`);
    await cycle(engine);
  }
  throw new Error(`the run did not reach ${state}; it is in ${(await db.runForIssue(refOf(world)))?.state}`);
}

export const runToEnd = (engine: Engine<StepCtx>, db: PgDb, world: CorpusWorld): Promise<Run> =>
  untilState(engine, db, world, "END");

/** The states a run moved through, in order. */
export async function historyOf(db: PgDb, run: Run): Promise<Array<string>> {
  return (await db.states(run.id)).map(({ state }) => state);
}

export async function lastReason(db: PgDb, run: Run): Promise<string> {
  return (await db.states(run.id)).at(-1)?.reason ?? "";
}
