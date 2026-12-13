import { expect } from "vitest";

import { NullNotifier } from "../src/adapters/notify.js";
import type { Ticket } from "../src/adapters/intake.js";
import { load } from "../src/config.js";
import type { Config } from "../src/config.js";
import type { EngineCtx } from "../src/ctx.js";
import { now } from "../src/db.js";
import type { PgDb, Run } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { routeRunActions } from "../src/engine-actions.js";
import type { RunActions } from "../src/engine-actions.js";
import { createPushBroker } from "../src/push-broker.js";
import { Redactor } from "../src/redact.js";
import { runPrompt } from "../src/run-views.js";
import { makeRemote, tmp } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import { REDACTION } from "./helpers.js";
import { stageOf, variant } from "./engine-definition.js";
import { roleFor } from "./step-harness.js";

type Dict = Record<string, any>;

export const FACTORY = "factory-test";
export const DAY_MS = 24 * 60 * 60 * 1000;

/** The definition for the wait scenarios: built once per test file that imports this module. */
let definitionDir: string | undefined;
export function waitsDefinition(): string {
  if (definitionDir) return definitionDir;
  definitionDir = variant((factory) => {
    const plan = stageOf(factory, "plan");
    delete factory.blueprint.stages.plan;
    factory.blueprint.stages.spec = {
      ...plan,
      rework_limit: 1,
      to: [
        { stage: "spec", when: "The plan needs rework" },
        { stage: "implement", when: "The plan is ready" },
      ],
    };
    stageOf(factory, "triage").to = "spec";
    factory.timeouts_minutes.spec = factory.timeouts_minutes.plan;
    delete factory.timeouts_minutes.plan;
  });
  return definitionDir;
}

export function makeTicket(): Ticket {
  return {
    source: "github",
    ref: "acme/api#7",
    repo: "acme/api",
    number: 7,
    title: "Add subtraction",
    body: "please do it",
    url: "https://example.test/acme/api/issues/7",
    author: "alice",
    labels: ["factory"],
    state: "open",
    created_at: new Date(Date.now() - 60_000).toISOString(),
    comments: [],
  };
}

/** One run in a Stage, with its Worker's sandbox, the engine, and the fakes behind them. */
export class Waits {
  /** The sandbox of the Worker running now. */
  sandboxId = "";

  constructor(
    readonly cfg: Config,
    readonly db: PgDb,
    readonly sb: LocalSandboxes,
    readonly engine: Engine,
    readonly actions: RunActions,
    readonly runId: string,
  ) {}

  async run(): Promise<Run> {
    const run = await this.db.getRun(this.runId);
    if (!run) throw new Error(`no run ${this.runId}`);
    return run;
  }

  /** Sets the run's state_seq, as the Given of a scenario does. */
  async atSeq(stateSeq: number): Promise<void> {
    await this.db.updateRun(this.runId, { state_seq: stateSeq });
  }

  /** The Worker of the run's current state starts in a sandbox. */
  async startWorker(): Promise<void> {
    const run = await this.run();
    const step = await this.db.createStep(run, roleFor(this.cfg, run.state), "claude-sonnet-5-5", 1, "claude");
    if (!step) throw new Error(`no step for ${run.state}`);
    this.sandboxId = await this.sb.create({
      image: "factory-worker",
      env: {},
      metadata: { "factory-run": run.id, "factory-step": step.id },
      egressAllow: [],
      cpu: "1",
      memory: "1g",
      timeoutS: 3600,
      uid: 1000,
      gid: 1000,
      home: "/home/factory",
    });
    await this.db.claimStep(step.id);
    await this.db.updateStep(step.id, { sandbox_id: this.sandboxId });
  }

  /** The Worker's result: its step succeeds with `outcome`, and the engine takes the next tick. */
  async submit(outcome: Dict): Promise<void> {
    const step = await this.db.currentStep(await this.run());
    if (!step) throw new Error(`no current step for run ${this.runId}`);
    await this.db.updateStep(step.id, { status: "succeeded", outcome, finished_at: now() });
    await this.engine.tick();
  }

  /** The run's Run Thread prompt, as the dashboard builds it. */
  async prompt(): Promise<unknown> {
    const run = await this.run();
    return runPrompt(run, await this.db.states(run.id), await this.db.stepsForRun(run.id), (text) => text);
  }

  /** The state of the run's latest move, and its reason. */
  async lastMove(): Promise<{ state: string; reason: string | null }> {
    const states = await this.db.states(this.runId);
    const last = states.at(-1);
    if (!last) throw new Error(`no moves for ${this.runId}`);
    return { state: last.state, reason: last.reason ?? null };
  }
}

/** A fresh run in `stage`, with its Worker in a sandbox and the engine that runs it. */
export async function startWaits(db: PgDb, stage: string): Promise<Waits> {
  const cfg = load(waitsDefinition());
  const { remote } = makeRemote();
  const dataDir = tmp("factory-data-");
  const sb = new LocalSandboxes(() => undefined);
  const ctx = {
    cfg,
    db,
    execute: async () => undefined,
    redactor: new Redactor(REDACTION),
    intake: {
      poll: async () => [],
      get: async () => makeTicket(),
      comment: async () => "",
    },
    notifier: new NullNotifier(),
    sandboxes: sb,
    gitRemote: () => remote,
    dataDir,
    pushBroker: createPushBroker({ db, cfg, gitRemote: () => remote, dataDir }),
  } as unknown as EngineCtx;
  const engine = new Engine(ctx);
  const run = await db.createRun("run-1", FACTORY, makeTicket(), "v", "issue-assigned");
  if (!run) throw new Error("the run was not created");
  await db.move(run.id, stage, "entered for the test");
  return new Waits(cfg, db, sb, engine, routeRunActions([engine]), run.id);
}

/**
 * The Given of a wait: the Worker's request enters `state`. Its failure names the precondition, so a missing wait reads as the
 * missing behavior it is.
 */
export async function enterWait(w: Waits, state: "AWAIT_GATE" | "AWAIT_ANSWER", outcome: Dict): Promise<void> {
  await w.startWorker();
  await w.submit(outcome);
  expect((await w.run()).state, `precondition: the Worker's request enters ${state}`).toBe(state);
}

/** Moves the run to `seq` after it entered a wait, so the scenario's stateSeq is the one the operator sends. */
export async function atStateSeq(w: Waits, state: string, seq: number): Promise<void> {
  expect((await w.run()).state).toBe(state);
  await w.atSeq(seq);
}

const HOUR_MS = 60 * 60 * 1000;
/** A gap threshold above any test span, so no heartbeat gap counts as downtime (the engine's DOWNTIME_GAP_S is shorter). */
const RUNNING_GAP_S = (30 * DAY_MS) / 1000;

/**
 * Heartbeats of a running factory, one an hour from `from` (exclusive) to `to`. A test that jumps the clock past a wait's timeout
 * needs them: without them the whole jump is stored as downtime and the wait never counts its days as running time.
 */
export async function tickedHourly(db: PgDb, from: number, to: number): Promise<void> {
  for (let at = from + HOUR_MS; at <= to; at += HOUR_MS) await db.heartbeat(new Date(at), RUNNING_GAP_S);
}
