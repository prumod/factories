/**
 * An Orchestrator restart while a step's agent works in its sandbox (spec #282, ticket #285). Each Orchestrator is a
 * real engine with the real step handlers, on its own pool of one real Postgres; both use one fake OpenSandbox server,
 * whose agent goes on working when the Orchestrator that called it dies. GitHub and Claude Code are fakes.
 * Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";

import { GitHubIntake } from "../src/adapters/github.js";
import { NullNotifier } from "../src/adapters/notify.js";
import { load } from "../src/config.js";
import type { Config } from "../src/config.js";
import type {
  CommandResult,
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
import { SandboxUnreachableError } from "../src/opensandbox.js";
import { sandboxStart } from "../src/sandbox-runner.js";
import { execute } from "../src/steps.js";
import { cannedAgent, FakeGitHub, makeRemote, tmp } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import type { AgentCall } from "./fakes/local-sandboxes.js";
import { WaitingClock } from "./fakes/waiting-clock.js";
import { ENGINE_DEF, stageOf, variant } from "./engine-definition.js";
import { REDACTION } from "./helpers.js";
import { GH_TOKEN, usePostgres } from "./step-harness.js";

const { dbTest, freshDb, opened } = usePostgres("reattach.test.ts");

const ISSUE = 7;
const TRIAGE = {
  skill: "triage",
  decision: "accept",
  summary: "clear",
  deliverable: "A subtract function",
  verification: "unit test",
  route: "plan",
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

/**
 * One Orchestrator's view of the sandbox server. `die()` is a SIGKILL: from then on none of its calls returns, and the
 * agents it started go on in their sandboxes. With `dieOnDelete`, it dies as it is about to delete a sandbox.
 */
class Mortal implements SandboxClient {
  private dead = false;
  private onDeath: () => void = () => undefined;
  dieOnDelete = false;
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
  /** The next `count` command calls fail with `error` at once: the server answered, and the command never ran. */
  refuseNextRuns(count: number, error: Error): void {
    this.refusals = { count, error };
  }

  run(id: string, command: string, opts: RunOptions): Promise<CommandResult> {
    if (this.refusals !== null && this.refusals.count > 0) {
      this.refusals.count -= 1;
      return Promise.reject(this.refusals.error);
    }
    return this.call(() => this.server.run(id, command, opts));
  }
  upload(id: string, path: string, data: Uint8Array): Promise<void> {
    return this.call(() => this.server.upload(id, path, data));
  }
  download(id: string, path: string): Promise<Buffer | null> {
    return this.call(() => this.server.download(id, path));
  }
}

/** What outlives an Orchestrator: GitHub, the sandbox server, the git remote, the data directory and the clock. */
interface Outside {
  config: Config;
  gh: FakeGitHub;
  intake: GitHubIntake;
  sb: LocalSandboxes;
  clock: WaitingClock;
  remote: string;
  dataDir: string;
  agentCalls: Array<AgentCall>;
  ref: string;
}

function outside(): Outside {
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
  const agent = cannedAgent({ triage: () => TRIAGE, plan: () => PLAN });
  const sb = new LocalSandboxes((call) => {
    agentCalls.push(call);
    return agent(call);
  });
  return {
    config,
    gh,
    intake: new GitHubIntake(gh, config.targetRepo, [[trig.name, trig.filter.assignees, trig.filter.labels]]),
    sb,
    clock: new WaitingClock(),
    remote,
    dataDir: tmp("factory-data-"),
    agentCalls,
    ref: `${gh.repo}#${ISSUE}`,
  };
}

interface Orchestrator {
  eng: Engine<StepCtx>;
  db: PgDb;
  sandboxes: Mortal;
}

/** An Orchestrator process: the real engine and step handlers, its own database pool, and its own view of the sandboxes. */
function orchestrator(
  url: string,
  world: Outside,
  options: { reattach?: boolean; config?: Config } = {},
): Orchestrator {
  const db = new PgDb({ connectionString: url });
  opened.push(db);
  const sandboxes = new Mortal(world.sb);
  const githubToken = async () => GH_TOKEN;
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
    clock: world.clock,
    ...(options.reattach === undefined ? {} : { reattach: options.reattach }),
    execute,
  };
  return { eng: new Engine<StepCtx>(ctx), db, sandboxes };
}

/** One scheduler tick with intake due, then the steps it started, run to their end. */
async function cycle(eng: Engine<StepCtx>): Promise<void> {
  eng.lastIntake = 0;
  await eng.tick();
  await Promise.all(eng.inflight);
}

/**
 * The first Orchestrator takes the issue into triage and starts its step, whose agent `o.sb.holdNextTurn()` holds
 * mid-run. Returns the run and the held turn once the agent works.
 */
async function triageRunning(
  first: Orchestrator,
  world: Outside,
): Promise<{ run: Run; turn: ReturnType<LocalSandboxes["holdNextTurn"]> }> {
  const turn = world.sb.holdNextTurn();
  await cycle(first.eng); // RECEIVED -> triage
  first.eng.lastIntake = 0;
  await first.eng.tick(); // the triage step starts; its agent is held
  await turn.started;
  return { run: (await first.db.runForIssue(world.ref))!, turn };
}

async function triageSteps(db: PgDb, run: Run): Promise<Array<Step>> {
  return (await db.stepsForRun(run.id)).filter((step) => step.state === "triage");
}

const triageAgentCalls = (world: Outside) => world.agentCalls.filter((call) => call.skill === "triage").length;

/** Runs `before` after a decision to re-attach and before its fenced re-attach: what a concurrent change lands in between. */
function beforeFence(db: PgDb, before: () => Promise<void>): void {
  const fenced = db.recordReattach.bind(db);
  db.recordReattach = async (...args: Parameters<PgDb["recordReattach"]>) => {
    await before();
    return fenced(...args);
  };
}

describe("an Orchestrator restart while a step's agent works", () => {
  dbTest(
    "the new Orchestrator re-attaches: the step finishes as the same step and try, with one re-attach recorded",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.die();

        const second = orchestrator(url, world);
        await second.eng.recover();
        world.clock.onSleep = () => turn.finish(); // the agent ends while the new Orchestrator waits for it
        for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

        const steps = await triageSteps(second.db, run);
        expect(steps.map((step) => `${step.id}:try ${step.try}:${step.status}`)).toEqual([
          `${run.id}-s2-t1:try 1:succeeded`,
        ]);
        expect(steps[0]!.reattaches).toHaveLength(1);
        expect((await second.db.getRun(run.id))!.state).toBe("plan");
        expect(triageAgentCalls(world)).toBe(1);
        expect(world.sb.deleted).toContain(steps[0]!.sandbox_id); // released when the step ended
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest("an agent that exited while no Orchestrator ran is collected and not launched again", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      first.sandboxes.die();
      await turn.finish(); // the agent ends during the outage

      const second = orchestrator(url, world);
      await second.eng.recover();
      for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

      const steps = await triageSteps(second.db, run);
      expect(steps.map((step) => `${step.try}:${step.status}`)).toEqual(["1:succeeded"]);
      expect((await second.db.getRun(run.id))!.state).toBe("plan");
      expect(triageAgentCalls(world)).toBe(1);
      expect(world.clock.slept).toEqual([]); // nothing to wait for
    } finally {
      world.sb.cleanup();
    }
  });

  /** The first Orchestrator takes the Owner's action and dies before it stops the step's sandbox. */
  const actions: Array<[string, (eng: Engine<StepCtx>, run: Run) => Promise<unknown>, string]> = [
    ["Stop", (eng, run) => eng.stopRun(run.id), "STOPPED"],
    ["Cancel", (eng, run) => eng.cancelRun(run.id), "CANCELLED"],
    ["Rewind", (eng, run) => eng.rewindRun(run.id, "triage"), "STOPPED"],
    ["Rerun", (eng, run) => eng.rerunRun(run.id, "triage"), "triage"],
  ];
  for (const [action, take, state] of actions) {
    dbTest(`${action} taken before the Orchestrator restart wins: the step is not re-attached`, async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.dieOnDelete = true;
        void take(first.eng, run);
        await first.sandboxes.died;

        const second = orchestrator(url, world);
        await second.eng.recover();
        await turn.finish();

        const step = (await second.db.getStep(`${run.id}-s2-t1`))!;
        expect(step).toMatchObject({ status: "interrupted", error: "orchestrator restarted; the run moved on" });
        expect(step.reattaches).toEqual([]);
        expect(world.sb.deleted).toEqual([step.sandbox_id]);
        expect(triageAgentCalls(world)).toBe(0); // its sandbox went before the agent could finish
        expect((await second.db.getRun(run.id))!.state).toBe(state);
      } finally {
        world.sb.cleanup();
      }
    });
  }

  dbTest("a step whose sandbox is gone is interrupted with that reason and runs again uncounted", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run } = await triageRunning(first, world);
      first.sandboxes.die();
      const sandbox = (await first.db.getStep(`${run.id}-s2-t1`))!.sandbox_id!;
      await world.sb.delete(sandbox); // the Docker host restarted

      const second = orchestrator(url, world);
      await second.eng.recover();
      for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

      const steps = await triageSteps(second.db, run);
      expect(steps.map((step) => `${step.try}:${step.status}:${step.error}`)).toEqual([
        "1:interrupted:orchestrator restarted; its sandbox was gone",
        "2:succeeded:null",
      ]);
      expect((await second.db.getRun(run.id))!.state).toBe("plan");
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("the fourth re-attach of a step interrupts it instead, and it runs again uncounted", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run } = await triageRunning(first, world);
      first.sandboxes.die();
      // Three Orchestrators in turn re-attach the step, each dying soon after.
      for (let restart = 0; restart < 3; restart++) {
        const next = orchestrator(url, world);
        await next.eng.recover();
        next.sandboxes.die();
      }
      const before = (await first.db.getStep(`${run.id}-s2-t1`))!;

      const fifth = orchestrator(url, world);
      await fifth.eng.recover();
      for (let tick = 0; tick < 2; tick++) await cycle(fifth.eng);

      const steps = await triageSteps(fifth.db, run);
      expect(before.reattaches).toHaveLength(3);
      expect(steps.map((step) => `${step.try}:${step.status}:${step.error}`)).toEqual([
        "1:interrupted:orchestrator restarted; re-attached too many times",
        "2:succeeded:null",
      ]);
      expect(world.sb.deleted).toContain(before.sandbox_id);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest(
    "an agy step and an Orchestrator with re-attach off keep today's behavior: interrupt and run again",
    async () => {
      for (const [label, setUp] of [
        [
          "agy",
          async (db: PgDb, step: string) => void (await db.q("UPDATE steps SET provider = 'agy' WHERE id = $1", step)),
        ],
        ["off", async () => undefined],
      ] as const) {
        const world = outside();
        try {
          const { url } = await freshDb();
          const first = orchestrator(url, world);
          const { run } = await triageRunning(first, world);
          first.sandboxes.die();
          const sandbox = (await first.db.getStep(`${run.id}-s2-t1`))!.sandbox_id;
          await setUp(first.db, `${run.id}-s2-t1`);

          const second = orchestrator(url, world, { reattach: label !== "off" });
          await second.eng.recover();
          for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

          const steps = await triageSteps(second.db, run);
          expect(steps.map((step) => `${step.try}:${step.status}:${step.error}`)).toEqual([
            `1:interrupted:orchestrator restarted; ${label === "off" ? "re-attach is off" : "its agent runs on agy"}`,
            "2:succeeded:null",
          ]);
          expect(world.sb.deleted).toContain(sandbox);
        } finally {
          world.sb.cleanup();
        }
      }
    },
  );

  dbTest(
    "leftover sandboxes no step holds are deleted; the sweep leaves the re-attached step's sandbox while it runs",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.die();
        const sandbox = (await first.db.getStep(`${run.id}-s2-t1`))!.sandbox_id!;
        // A sandbox an earlier step of the run left, and one of another factory on the same server.
        const start = sandboxStart(world.config, run, { id: `${run.id}-s1-t1`, state: "triage" });
        const leftover = await world.sb.create({ ...start, image: "runner" });
        const sibling = await world.sb.create({ ...start, image: "runner", metadata: { factory: "another-factory" } });

        const second = orchestrator(url, world);
        await second.eng.recover();
        const afterRecovery = [...world.sb.deleted];
        await second.eng.sweepSandboxes(); // while the re-attached step waits for its agent
        const afterSweep = [...world.sb.deleted];
        world.clock.onSleep = () => turn.finish();
        for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

        expect(afterRecovery).toEqual([leftover]);
        expect(afterSweep).toEqual([leftover]);
        expect(world.sb.deleted).toEqual([leftover, sandbox]); // released when the step ended
        expect(world.sb.deleted).not.toContain(sibling);
      } finally {
        world.sb.cleanup();
      }
    },
  );

  /**
   * Put the run's entry into its state `ageS` seconds back, and the last heartbeat of the Orchestrator that died `downS`
   * seconds back: the outage the new Orchestrator finds when it starts.
   */
  async function aged(db: PgDb, run: Run, ageS: number, downS: number): Promise<void> {
    const at = Date.now();
    await db.q("UPDATE runs SET state_entered_at = $2 WHERE id = $1", run.id, new Date(at - Math.round(ageS * 1000)));
    await db.q("UPDATE heartbeat SET at = $1", new Date(at - Math.round(downS * 1000)));
  }

  dbTest("downtime over 120 s is not step time: the agent may use what is left of the step's timeout", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run } = await triageRunning(first, world); // the agent never finishes
      first.sandboxes.die();
      const limitS = world.config.timeoutS("triage");
      await aged(first.db, run, limitS + 600, 1200); // 10 minutes past the timeout, after a 20-minute outage

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(`${run.id}-s2-t1`))!;
      const waitedS = world.clock.slept.reduce((sum, ms) => sum + ms, 0) / 1000;
      expect(step).toMatchObject({
        status: "failed",
        error: "triage: timed out waiting for the agent after an Orchestrator restart",
      });
      expect(waitedS).toBeGreaterThan(600 - 30); // the 10 minutes left of the timeout
      expect(waitedS).toBeLessThanOrEqual(600);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest(
    "a time left that floating point cannot hold exactly: the wait for an agent that never ends still stops when it is spent",
    async () => {
      // Real time stands still, so the outage leaves the step exactly 599.996 s: 300.0039999999999 s of its 900 s ran.
      vi.useFakeTimers({ toFake: ["Date"] });
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run } = await triageRunning(first, world); // the agent never finishes
        first.sandboxes.die();
        const limitS = world.config.timeoutS("triage");
        await aged(first.db, run, limitS + 600.004, 1200);

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const step = (await second.db.getStep(`${run.id}-s2-t1`))!;
        const waitedS = world.clock.slept.reduce((sum, ms) => sum + ms, 0) / 1000;
        expect(step).toMatchObject({
          status: "failed",
          error: "triage: timed out waiting for the agent after an Orchestrator restart",
        });
        expect(waitedS).toBeCloseTo(599.996, 3); // all of the time left, to the millisecond
      } finally {
        vi.useRealTimers();
        world.sb.cleanup();
      }
    },
  );

  dbTest("a short restart counts as step time: a step past its timeout fails as any overlong step does", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run } = await triageRunning(first, world);
      first.sandboxes.die();
      const limitS = world.config.timeoutS("triage");
      await aged(first.db, run, limitS + 60, 0);

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);
      await cycle(second.eng);

      const step = await second.db.getStep(`${run.id}-s2-t1`);
      const escalated = (await second.db.getRun(run.id))!;
      expect(step).toMatchObject({
        status: "failed",
        error: "triage: timed out waiting for the agent after an Orchestrator restart",
      });
      expect(world.clock.slept).toEqual([]);
      expect(escalated.state).toBe("ESCALATED");
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest(
    "a re-attach another Orchestrator recorded first fails this one's fence: the step is not started and its sandbox waits for the sweep",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run } = await triageRunning(first, world);
        first.sandboxes.die();
        const stepId = `${run.id}-s2-t1`;
        const sandbox = (await first.db.getStep(stepId))!.sandbox_id;

        const second = orchestrator(url, world);
        beforeFence(second.db, async () => {
          // Another Orchestrator re-attaches the step between this one's decision and its fence.
          await second.db.q("UPDATE steps SET reattaches = array_append(reattaches, now()) WHERE id = $1", stepId);
        });
        await second.eng.recover();

        const step = (await second.db.getStep(stepId))!;
        expect(step.reattaches).toHaveLength(1); // the other Orchestrator's only
        expect(step.status).toBe("running");
        expect(world.sb.deleted).not.toContain(sandbox);
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest(
    "a Stop that lands between the decision and the fence: the step is not re-attached, and recovery leaves its sandbox to the sweep",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run } = await triageRunning(first, world);
        first.sandboxes.die();
        const stepId = `${run.id}-s2-t1`;
        const sandbox = (await first.db.getStep(stepId))!.sandbox_id;

        const second = orchestrator(url, world);
        beforeFence(second.db, async () => {
          await second.db.interruptStep(stepId, "stopped by operator");
        });
        await second.eng.recover();
        const afterRecovery = [...world.sb.deleted];
        await second.eng.sweepSandboxes();

        const step = (await second.db.getStep(stepId))!;
        expect(step).toMatchObject({ status: "interrupted", error: "stopped by operator" });
        expect(step.reattaches).toEqual([]);
        expect(afterRecovery).not.toContain(sandbox);
        expect(world.sb.deleted).toContain(sandbox); // no running step holds it any more
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest("a Revert that becomes pending between the decision and the fence: the step is not re-attached", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run } = await triageRunning(first, world);
      first.sandboxes.die();
      const stepId = `${run.id}-s2-t1`;
      const sandbox = (await first.db.getStep(stepId))!.sandbox_id;

      const second = orchestrator(url, world);
      beforeFence(second.db, async () => {
        const revert = { token: "t", sha: "a", expected_head: "a", branch: "b", state_seq: 2, move: {} };
        await second.db.q("UPDATE runs SET revert_pending = $2::jsonb WHERE id = $1", run.id, JSON.stringify(revert));
      });
      await second.eng.recover();

      const step = (await second.db.getStep(stepId))!;
      expect(step.reattaches).toEqual([]);
      expect(step.status).toBe("running");
      expect(world.sb.deleted).not.toContain(sandbox);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("a Revert pending when the Orchestrator restarts: the step is interrupted, as the run moved on", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run } = await triageRunning(first, world);
      first.sandboxes.die();
      const revert = { token: "t", sha: "a", expected_head: "a", branch: "b", state_seq: 2, move: {} };
      await first.db.q("UPDATE runs SET revert_pending = $2::jsonb WHERE id = $1", run.id, JSON.stringify(revert));

      const second = orchestrator(url, world);
      await second.eng.recover();

      const step = (await second.db.getStep(`${run.id}-s2-t1`))!;
      expect(step).toMatchObject({ status: "interrupted", error: "orchestrator restarted; the run moved on" });
      expect(step.reattaches).toEqual([]);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest(
    "a sandbox of another factory is not the step's: the step is interrupted, and recovery leaves that sandbox alone",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run } = await triageRunning(first, world);
        first.sandboxes.die();
        const stepId = `${run.id}-s2-t1`;
        const foreign = await world.sb.create({
          ...sandboxStart(world.config, run, { id: `${run.id}-s1-t1`, state: "triage" }),
          image: "runner",
          metadata: { factory: "another-factory" },
        });
        await first.db.q("UPDATE steps SET sandbox_id = $2 WHERE id = $1", stepId, foreign);

        const second = orchestrator(url, world);
        await second.eng.recover();

        const step = (await second.db.getStep(stepId))!;
        expect(step).toMatchObject({
          status: "interrupted",
          error: "orchestrator restarted; its sandbox is not its own",
        });
        expect(step.reattaches).toEqual([]);
        expect(world.sb.deleted).not.toContain(foreign);
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest("60 to 90 s of downtime is a short restart: it counts as step time", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run } = await triageRunning(first, world);
      first.sandboxes.die();
      const limitS = world.config.timeoutS("triage");
      await aged(first.db, run, limitS + 60, 75); // 75 s down: under the 120 s gap, so not downtime

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(`${run.id}-s2-t1`))!;
      expect(step).toMatchObject({
        status: "failed",
        error: "triage: timed out waiting for the agent after an Orchestrator restart",
      });
      expect(world.clock.slept).toEqual([]); // the step had no time left to wait
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest(
    "a stage its definition now runs on another provider: the step is interrupted, not re-attached to a Claude sandbox",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run } = await triageRunning(first, world);
        first.sandboxes.die();
        const stepId = `${run.id}-s2-t1`;
        const sandbox = (await first.db.getStep(stepId))!.sandbox_id;
        // The definition change that restarted the Orchestrator (exit 75): the foreman's Worker now runs on agy.
        const changed = load(
          variant((_factory, dir) => {
            const worker = join(dir, "workers", "foreman", "worker.md");
            const text = readFileSync(worker, "utf8").replace(
              "workerRole: FOREMAN",
              "workerRole: FOREMAN\nprovider: agy",
            );
            writeFileSync(worker, text);
          }),
        );

        const second = orchestrator(url, world, { config: changed });
        await second.eng.recover();

        const step = (await second.db.getStep(stepId))!;
        expect(step).toMatchObject({
          status: "interrupted",
          error: "orchestrator restarted; its stage now runs on agy",
        });
        expect(step.reattaches).toEqual([]);
        expect(world.sb.deleted).toContain(sandbox);
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest("a stage the definition no longer has: the step is interrupted with that reason", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run } = await triageRunning(first, world);
      first.sandboxes.die();
      const stepId = `${run.id}-s2-t1`;
      const sandbox = (await first.db.getStep(stepId))!.sandbox_id;
      const changed = load(
        variant((factory) => {
          stageOf(factory, "triage").id = "intake";
          factory.blueprint.entry = "intake";
          factory.timeouts_minutes.intake = factory.timeouts_minutes.triage;
          delete factory.timeouts_minutes.triage;
        }),
      );

      const second = orchestrator(url, world, { config: changed });
      await second.eng.recover();

      const step = (await second.db.getStep(stepId))!;
      expect(step).toMatchObject({
        status: "interrupted",
        error: "orchestrator restarted; its stage is no longer in the definition",
      });
      expect(world.sb.deleted).toContain(sandbox);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest(
    "with re-attach off, recovery lists the sandboxes once: it does not wait out a sandbox server that is starting",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run } = await triageRunning(first, world);
        first.sandboxes.die();

        const second = orchestrator(url, world, { reattach: false });
        let listings = 0;
        second.sandboxes.list = async () => {
          listings += 1;
          throw new Error("the sandbox server is starting");
        };
        await second.eng.recover();

        const step = (await second.db.getStep(`${run.id}-s2-t1`))!;
        expect(listings).toBe(1);
        expect(world.clock.slept).toEqual([]);
        expect(step).toMatchObject({ status: "interrupted", error: "orchestrator restarted; re-attach is off" });
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest(
    "with no running step, recovery lists the sandboxes once: it does not wait out a sandbox server that is starting",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const second = orchestrator(url, world);
        let listings = 0;
        second.sandboxes.list = async () => {
          listings += 1;
          throw new Error("the sandbox server is starting");
        };
        await second.eng.recover();

        expect(listings).toBe(1);
        expect(world.clock.slept).toEqual([]);
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest(
    "a read the server refuses after a restart is read again: the step finishes as its agent had exited",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.die();
        await turn.finish(); // the agent ends during the outage

        const second = orchestrator(url, world);
        second.sandboxes.refuseNextRuns(2, new SandboxUnreachableError("the sandbox server is restarting"));
        await second.eng.recover();
        for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

        const steps = await triageSteps(second.db, run);
        expect(steps.map((step) => `${step.try}:${step.status}`)).toEqual(["1:succeeded"]);
        expect(triageAgentCalls(world)).toBe(1);
        expect(world.clock.slept.length).toBeGreaterThan(0); // it backed off before it read again
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest("a read the server keeps refusing ends with the step's time, as a wait for the agent does", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run } = await triageRunning(first, world);
      first.sandboxes.die();

      const second = orchestrator(url, world);
      second.sandboxes.refuseNextRuns(Infinity, new SandboxUnreachableError("the sandbox server is down"));
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(`${run.id}-s2-t1`))!;
      const limitS = world.config.timeoutS("triage");
      const waitedS = world.clock.slept.reduce((sum, ms) => sum + ms, 0) / 1000;
      expect(step).toMatchObject({
        status: "failed",
        error: "triage: timed out waiting for the agent after an Orchestrator restart",
      });
      expect(waitedS).toBeGreaterThan(limitS - 60);
      expect(waitedS).toBeLessThanOrEqual(limitS);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("a leftover sandbox the server refuses to delete is logged, and recovery goes on to the others", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      first.sandboxes.die();
      const start = sandboxStart(world.config, run, { id: `${run.id}-s1-t1`, state: "triage" });
      const refused = await world.sb.create({ ...start, image: "runner" });
      const deletable = await world.sb.create({ ...start, image: "runner" });

      const second = orchestrator(url, world);
      const deleteOnServer = second.sandboxes.delete.bind(second.sandboxes);
      second.sandboxes.delete = async (id: string) => {
        if (id === refused) throw new Error("the server refused the delete");
        return deleteOnServer(id);
      };
      await expect(second.eng.recover()).resolves.toBeUndefined();

      expect(world.sb.deleted).toEqual([deletable]);
      world.clock.onSleep = () => turn.finish(); // the re-attached agent ends, so the test ends with its step
      await Promise.all(second.eng.inflight);
    } finally {
      world.sb.cleanup();
    }
  });
});
