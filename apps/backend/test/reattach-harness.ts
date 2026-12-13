/**
 * The world of the re-attach tests (spec #282): each Orchestrator is a real engine with the real step handlers, on its own
 * pool of one real Postgres; all use one fake OpenSandbox server, whose agent goes on working when the Orchestrator that
 * called it dies. GitHub and Claude Code are fakes. Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { test } from "vitest";

import { GitHubIntake } from "../src/adapters/github.js";
import { NullNotifier } from "../src/adapters/notify.js";
import { load } from "../src/config.js";
import type { Config } from "../src/config.js";
import type {
  Clock,
  CommandResult,
  CommandStatus,
  CreateSandbox,
  EngineCtx,
  RestoreSandbox,
  RunOptions,
  SandboxClient,
  SandboxInfo,
  StepCtx,
} from "../src/ctx.js";
import { PgDb } from "../src/db.js";
import type { Run, Step } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { createPushBroker } from "../src/push-broker.js";
import { Redactor } from "../src/redact.js";
import { execute } from "../src/steps.js";
import { cannedAgent, FakeGitHub, makeRemote, tmp, writeIn } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import type { AgentCall } from "./fakes/local-sandboxes.js";
import { WaitingClock } from "./fakes/waiting-clock.js";
import { ENGINE_DEF } from "./engine-definition.js";
import { REDACTION } from "./helpers.js";
import { GH_TOKEN, usePostgres } from "./step-harness.js";

const postgres = usePostgres("the re-attach tests");
export const dbTest: typeof test.skip = postgres.dbTest;
export const freshDb = postgres.freshDb;
const { opened } = postgres;

export const ISSUE = 7;
export const TRIAGE = {
  skill: "triage",
  decision: "accept",
  summary: "clear",
  deliverable: "A subtract function",
  verification: "unit test",
  route: "plan",
};
export const PLAN = {
  skill: "plan",
  summary: "Add subtract",
  steps: ["write it"],
  files: ["src/sub.js"],
  tests: ["test/index.test.js"],
  risk: "low",
  route: "implement",
};

/**
 * One Orchestrator's view of the sandbox server. `die()` is a SIGKILL: from then on none of its calls returns, and the
 * agents it started go on in their sandboxes. With `dieOnDelete`, it dies as it is about to delete a sandbox.
 */
export class Mortal implements SandboxClient {
  private dead = false;
  private onDeath: () => void = () => undefined;
  dieOnDelete = false;
  /** The Orchestrator dies as it is about to send a command this matches: the server never gets it. */
  dieBeforeCommand: ((command: string) => boolean) | null = null;
  /** Its deletes are lost on the way: the call returns, and the sandbox is not deleted (a network blip). */
  loseDeletes = false;
  private refusals: { count: number; error: Error } | null = null;
  /** Resolves when the Orchestrator has died. */
  readonly died = new Promise<void>((resolve) => {
    this.onDeath = resolve;
  });

  constructor(private readonly server: LocalSandboxes) {}

  die(): void {
    this.dead = true;
    this.onDeath();
  }

  /** A call that never returns once the Orchestrator is dead, as nothing returns to a killed process. */
  private call<Value>(work: () => Promise<Value>): Promise<Value> {
    if (this.dead) return new Promise<Value>(() => {});
    return new Promise<Value>((resolve, reject) => {
      work().then(
        (value) => {
          if (!this.dead) resolve(value);
        },
        (error: unknown) => {
          if (!this.dead) reject(error);
        },
      );
    });
  }

  create(opts: CreateSandbox): Promise<string> {
    return this.call(() => this.server.create(opts));
  }
  list(): Promise<Array<SandboxInfo>> {
    return this.call(() => this.server.list());
  }
  delete(id: string): Promise<void> {
    if (this.dieOnDelete) this.die();
    if (this.loseDeletes) return Promise.resolve();
    return this.call(() => this.server.delete(id));
  }
  snapshot(id: string): Promise<string> {
    return this.call(() => this.server.snapshot(id));
  }
  restore(snapshot: string, opts: RestoreSandbox): Promise<string> {
    return this.call(() => this.server.restore(snapshot, opts));
  }
  deleteSnapshot(snapshot: string): Promise<void> {
    return this.call(() => this.server.deleteSnapshot(snapshot));
  }
  /** The next `count` command calls (a command, a start or a status read) fail with `error` at once: the server never ran them. */
  refuseNextRuns(count: number, error: Error): void {
    this.refusals = { count, error };
  }
  /** The next command `match` takes fails with `error` at once, as a call the server never got: the command never runs. */
  private refusedMatch: { match: (command: string) => boolean; error: Error } | null = null;
  refuseNextMatching(match: (command: string) => boolean, error: Error): void {
    this.refusedMatch = { match, error };
  }

  run(id: string, command: string, opts: RunOptions): Promise<CommandResult> {
    return this.send(command, () => this.server.run(id, command, opts));
  }
  startCommand(id: string, command: string, opts: RunOptions): Promise<string> {
    return this.send(command, () => this.server.startCommand(id, command, opts));
  }
  commandStatus(id: string, commandId: string, abortS?: number): Promise<CommandStatus | null> {
    if (this.refusals !== null && this.refusals.count > 0) {
      this.refusals.count -= 1;
      return Promise.reject(this.refusals.error);
    }
    return this.call(() => this.server.commandStatus(id, commandId, abortS));
  }
  interruptCommand(id: string, commandId: string): Promise<void> {
    return this.call(() => this.server.interruptCommand(id, commandId));
  }

  /** A command call: the Orchestrator may die before it is sent, or the call may be refused (see the fields above). */
  private send<Value>(command: string, work: () => Promise<Value>): Promise<Value> {
    if (this.dieBeforeCommand?.(command)) {
      this.dieBeforeCommand = null;
      this.die();
    }
    if (this.refusedMatch?.match(command)) {
      const { error } = this.refusedMatch;
      this.refusedMatch = null;
      return Promise.reject(error);
    }
    if (this.refusals !== null && this.refusals.count > 0) {
      this.refusals.count -= 1;
      return Promise.reject(this.refusals.error);
    }
    return this.call(work);
  }
  upload(id: string, path: string, data: Uint8Array): Promise<void> {
    return this.call(() => this.server.upload(id, path, data));
  }
  download(id: string, path: string): Promise<Buffer | null> {
    return this.call(() => this.server.download(id, path));
  }
}

/** The verifier's pass on the head it was given. */
export function verifyOk(call: AgentCall): Record<string, unknown> {
  const head = JSON.parse(readFileSync(join(call.root, "workspace/.factory/verify-context.json"), "utf8")).head_sha;
  writeIn(call.root, "workspace/.factory/evidence/notes.txt", "checked\n");
  return {
    skill: "verify",
    verdict: "pass",
    tamper_check: "clean",
    commit_sha: head,
    summary: "looks right",
    checks: [{ name: "unit tests", result: "pass", detail: "1 passed" }],
    evidence: [{ kind: "log", path: ".factory/evidence/notes.txt" }],
    route: "done",
  };
}

/** What outlives an Orchestrator: GitHub, the sandbox server, the git remote, the data directory and the clock. */
export interface Outside {
  config: Config;
  gh: FakeGitHub;
  intake: GitHubIntake;
  sb: LocalSandboxes;
  clock: WaitingClock;
  remote: string;
  dataDir: string;
  agentCalls: Array<AgentCall>;
  /** What the fake Claude writes for each skill; a test replaces one to change what its agent does. */
  results: Record<string, (call: AgentCall) => Record<string, unknown>>;
  ref: string;
}

/** The agent's work on implement: a new source file in the sandbox's repository. */
export function implementOk(call: AgentCall): Record<string, unknown> {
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

export function outside(): Outside {
  const config = load(ENGINE_DEF);
  const { remote } = makeRemote();
  const trig = config.issueTriggers()[0]!;
  const gh = new FakeGitHub(config.targetRepo);
  const login = trig.filter.assignees[0]!;
  const label = trig.filter.labels[0]!;
  gh.issue(ISSUE, {
    title: "Add subtraction",
    labels: [label, "other"],
    assignees: [login],
    events: [
      { event: "labeled", label: { name: label } },
      { event: "assigned", assignee: { login }, actor: { type: "User", login: "alice" } },
    ],
  });
  const agentCalls: Array<AgentCall> = [];
  const results: Outside["results"] = { triage: () => TRIAGE, plan: () => PLAN, implement: implementOk };
  const agent = cannedAgent(results);
  const sb = new LocalSandboxes((call) => {
    agentCalls.push(call);
    return agent(call);
  });
  // An Orchestrator that waits on a held agent sleeps until that agent ends, as a real one waits in real time: its reads do
  // not spend the step's time while the test acts. A test that wants its sleeps to do something else replaces `onSleep`.
  const clock = new WaitingClock();
  clock.onSleep = () => sb.nextTurnEnd();
  return {
    config,
    gh,
    intake: new GitHubIntake(gh, config.targetRepo, [
      {
        name: trig.name,
        event: "issue_assigned",
        assignees: trig.filter.assignees,
        labels: trig.filter.labels,
        authors: [],
      },
    ]),
    sb,
    clock,
    remote,
    dataDir: tmp("factory-data-"),
    agentCalls,
    results,
    ref: `${gh.repo}#${ISSUE}`,
  };
}

export interface Orchestrator {
  eng: Engine<StepCtx>;
  db: PgDb;
  sandboxes: Mortal;
  /** Each sleep of this Orchestrator, as asked for; `world.clock.slept` holds every Orchestrator's. */
  slept: Array<number>;
}

/** An Orchestrator process: the real engine and step handlers, its own database pool, and its own view of the sandboxes. */
export function orchestrator(
  url: string,
  world: Outside,
  options: { reattach?: boolean; config?: Config } = {},
): Orchestrator {
  const db = new PgDb({ connectionString: url });
  opened.push(db);
  const sandboxes = new Mortal(world.sb);
  const githubToken = async () => GH_TOKEN;
  const slept: Array<number> = [];
  const clock: Clock = {
    now: () => world.clock.now(),
    sleep: (ms) => {
      slept.push(ms);
      return world.clock.sleep(ms);
    },
  };
  const ctx: EngineCtx<StepCtx> = {
    ["cfg"]: options.config ?? world.config, // the context's field is `cfg`; the lint rule bans the identifier
    db,
    intake: world.intake,
    notifier: new NullNotifier(),
    redactor: new Redactor(REDACTION),
    sandboxes,
    pushBroker: createPushBroker({
      db,
      ["cfg"]: world.config,
      githubToken,
      dataDir: world.dataDir,
      gitRemote: () => world.remote,
    }),
    gh: world.gh,
    githubToken,
    dataDir: world.dataDir,
    gitRemote: () => world.remote,
    clock,
    ...(options.reattach === undefined ? {} : { reattach: options.reattach }),
    execute,
  };
  return { eng: new Engine<StepCtx>(ctx), db, sandboxes, slept };
}

/** One scheduler tick with intake due, then the steps it started, run to their end. */
export async function cycle(eng: Engine<StepCtx>): Promise<void> {
  eng.lastIntake = 0;
  await eng.tick();
  await Promise.all(eng.inflight);
}

/**
 * The first Orchestrator takes the issue into triage and starts its step, whose agent `o.sb.holdNextTurn()` holds
 * mid-run. Returns the run and the held turn once the agent works.
 */
export async function triageRunning(
  first: Orchestrator,
  world: Outside,
): Promise<{ run: Run; turn: ReturnType<LocalSandboxes["holdNextTurn"]> }> {
  const turn = world.sb.holdNextTurn();
  await cycle(first.eng); // RECEIVED -> triage
  first.eng.lastIntake = 0;
  await first.eng.tick(); // the triage step starts; its agent is held
  await turn.started;
  const run = (await first.db.runForIssue(world.ref))!;
  await awaitRecordedAgent(first.db, run);
  return { run, turn };
}

/**
 * Wait until the run's running step has recorded the id of its latest agent command: the Orchestrator then waits on the
 * agent. A test that kills the Orchestrator before that kills it in the window between the start and the id's record.
 */
export async function awaitRecordedAgent(db: PgDb, run: Run): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const running = (await db.stepsForRun(run.id)).filter((step) => step.status === "running");
    if (running.some((step) => (step.agent_commands.at(-1)?.id ?? null) !== null && !hasPendingStart(step))) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error(`run ${run.id} recorded no agent command id`);
}

const hasPendingStart = (step: Step) => step.agent_commands.some((command) => command.id === null);

/**
 * The first Orchestrator takes the issue through the stages before `state`, and starts the step of `state`, whose agent the
 * fake holds mid-run (`holdNextTurn` for that skill). Returns the run and the held turn once the agent works.
 */
export async function stateRunning(
  first: Orchestrator,
  world: Outside,
  state: string,
): Promise<{ run: Run; turn: ReturnType<LocalSandboxes["holdNextTurn"]> }> {
  const turn = world.sb.holdNextTurn(state);
  let held = false;
  void turn.started.then(() => {
    held = true;
  });
  for (let tick = 0; !held; tick++) {
    if (tick > 40) throw new Error(`the run did not reach the ${state} agent`);
    first.eng.lastIntake = 0;
    await first.eng.tick();
    await Promise.race([Promise.all(first.eng.inflight), turn.started]);
  }
  const run = (await first.db.runForIssue(world.ref))!;
  await awaitRecordedAgent(first.db, run);
  return { run, turn };
}

/** The first Orchestrator works through the run until it dies (`first.sandboxes.dieBeforeCommand`). */
export async function untilDies(first: Orchestrator): Promise<void> {
  let dead = false;
  void first.sandboxes.died.then(() => {
    dead = true;
  });
  for (let tick = 0; !dead; tick++) {
    if (tick > 40) throw new Error("the Orchestrator did not reach the command it was to die at");
    first.eng.lastIntake = 0;
    await first.eng.tick();
    await Promise.race([Promise.all(first.eng.inflight), first.sandboxes.died]);
  }
}

export async function triageSteps(db: PgDb, run: Run): Promise<Array<Step>> {
  return (await db.stepsForRun(run.id)).filter((step) => step.state === "triage");
}

export const triageAgentCalls = (world: Outside) => world.agentCalls.filter((call) => call.skill === "triage").length;

/** Runs `before` after a decision to re-attach and before its fenced re-attach: what a concurrent change lands in between. */
export function beforeFence(db: PgDb, before: () => Promise<void>): void {
  const fenced = db.recordReattach.bind(db);
  db.recordReattach = async (...args: Parameters<PgDb["recordReattach"]>) => {
    await before();
    return fenced(...args);
  };
}
