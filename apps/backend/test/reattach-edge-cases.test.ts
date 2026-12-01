/**
 * The edge cases of a re-attach (spec #282, ticket #286): a dead agent, a push already done, a restart during setup, a
 * step resumed from a wait, goal rounds, and the Verify step's own checks. The world is reattach-harness.ts: two or more
 * engines on one real Postgres, sharing one fake OpenSandbox server whose agent outlives the Orchestrator that called it.
 * Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect } from "vitest";

import type { PgDb } from "../src/db.js";
import type { Run, Step } from "../src/db.js";
import { remoteSha, sh, writeIn } from "./fakes.js";
import {
  cycle,
  dbTest,
  freshDb,
  orchestrator,
  outside,
  stateRunning,
  triageAgentCalls,
  triageRunning,
  triageSteps,
  TRIAGE,
  untilDies,
  verifyOk,
} from "./reattach-harness.js";
import type { Orchestrator, Outside } from "./reattach-harness.js";

/** The id of the run's first step of the state it is in: `<run>-s<state_seq>-t1`. */
const firstStepOf = (run: Run) => `${run.id}-s${run.state_seq}-t1`;

/** Claude Code's session file in a sandbox: what `claude --continue` resumes. A turn that dies leaves the session it had. */
function startSession(world: Outside, sandbox: string): void {
  writeIn(
    world.sb.root(sandbox),
    "home/agent/.claude/projects/-workspace-repo/session.json",
    JSON.stringify({ session_id: `session-${sandbox}` }),
  );
}

async function sandboxOf(db: PgDb, stepId: string): Promise<string> {
  return (await db.getStep(stepId))!.sandbox_id!;
}

/**
 * Put the run's entry into its state `ageS` seconds back, and the last heartbeat of the Orchestrator that died `downS`
 * seconds back: the outage the new Orchestrator finds when it starts.
 */
async function aged(db: PgDb, run: Run, ageS: number, downS: number): Promise<void> {
  const at = Date.now();
  await db.q("UPDATE runs SET state_entered_at = $2 WHERE id = $1", run.id, new Date(at - Math.round(ageS * 1000)));
  await db.q("UPDATE heartbeat SET at = $1", new Date(at - Math.round(downS * 1000)));
}

const summary = (steps: Array<Step>) => steps.map((step) => `${step.try}:${step.status}:${step.error}`);
const deathsSeen = (world: Outside) => world.clock.slept.filter((ms) => ms === 6000).length;

describe("a dead agent", () => {
  dbTest(
    "is relaunched with its session continued and the restart prompt: the step finishes as the same step and try",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.die();
        startSession(world, await sandboxOf(first.db, firstStepOf(run)));
        await turn.die(); // the agent's process dies inside the live sandbox while no Orchestrator runs

        const second = orchestrator(url, world);
        await second.eng.recover();
        for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

        const steps = await triageSteps(second.db, run);
        const relaunch = world.agentCalls[0]!.command;
        const after = (await second.db.getRun(run.id))!;
        expect(summary(steps)).toEqual(["1:succeeded:null"]);
        expect(steps[0]!.reattaches).toHaveLength(1);
        expect(after.state).toBe("plan");
        expect(triageAgentCalls(world)).toBe(1); // the dead agent never finished; only the relaunch did
        expect(relaunch).toContain(" -p --continue ");
        expect(relaunch).toContain("interrupted by an Orchestrator restart");
        expect(relaunch).toContain("last tool call");
        expect(deathsSeen(world)).toBe(1); // the pid was read dead, then again 6 s later
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest("a turn that ends between the two reads is collected: the agent is not relaunched", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      first.sandboxes.die();
      startSession(world, await sandboxOf(first.db, firstStepOf(run)));
      // The agent's wrapper is gone, and its exit code appears while the new Orchestrator waits out the 6 s between its reads.
      await turn.die();
      const sandbox = await sandboxOf(first.db, firstStepOf(run));
      world.clock.onSleep = async () => {
        world.clock.onSleep = async () => undefined;
        const root = world.sb.root(sandbox);
        writeIn(root, "workspace/.factory/result.json", JSON.stringify({ ...TRIAGE, summary: "finished late" }));
        writeIn(root, `workspace/.factory/turns/${firstStepOf(run)}/1.exit`, "0\n");
      };

      const second = orchestrator(url, world);
      await second.eng.recover();
      for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

      const steps = await triageSteps(second.db, run);
      expect(summary(steps)).toEqual(["1:succeeded:null"]);
      expect(triageAgentCalls(world)).toBe(0); // collected, not launched again
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("that dies again after each relaunch fails the step on its third death", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      first.sandboxes.die();
      startSession(world, await sandboxOf(first.db, firstStepOf(run)));
      await turn.die(); // death 1
      const relaunches = [world.sb.holdNextTurn("triage"), world.sb.holdNextTurn("triage")];
      void (async () => {
        for (const relaunch of relaunches) await relaunch.die(); // deaths 2 and 3
      })();

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const [step] = await triageSteps(second.db, run);
      expect(step).toMatchObject({
        status: "failed",
        error: "triage: the agent died again after it was relaunched twice",
      });
      expect(triageAgentCalls(world)).toBe(0);
      expect(deathsSeen(world)).toBe(3);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("relaunches are counted across Orchestrator restarts, not once for each Orchestrator", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      first.sandboxes.die();
      startSession(world, await sandboxOf(first.db, firstStepOf(run)));
      await turn.die(); // death 1
      const [firstRelaunch, secondRelaunch] = [world.sb.holdNextTurn("triage"), world.sb.holdNextTurn("triage")];

      const second = orchestrator(url, world);
      await second.eng.recover(); // relaunch 1
      await firstRelaunch.started;
      second.sandboxes.die(); // the second Orchestrator dies, and the relaunched agent with it, as far as the files tell
      await firstRelaunch.die(); // death 2

      const third = orchestrator(url, world);
      await third.eng.recover(); // relaunch 2
      await secondRelaunch.die(); // death 3
      await Promise.all(third.eng.inflight);

      const [step] = await triageSteps(third.db, run);
      expect(step).toMatchObject({
        status: "failed",
        error: "triage: the agent died again after it was relaunched twice",
      });
      expect(step!.reattaches).toHaveLength(2);
      expect(triageAgentCalls(world)).toBe(0); // no third relaunch ran the agent
    } finally {
      world.sb.cleanup();
    }
  });
});

/** The Orchestrator reaches IMPLEMENT with its agent held. A test sets the world's results before this. */
async function implementRunning(first: Orchestrator, world: Outside) {
  return stateRunning(first, world, "implement");
}

describe("a push already done", () => {
  dbTest("is recorded as bundled at the run's head, not as no changes", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await implementRunning(first, world);
      const stepId = firstStepOf(run);
      // The first Orchestrator commits, bundles and pushes, but its delete of the sandbox is lost and it dies before it
      // records the step's outcome.
      first.sandboxes.loseDeletes = true;
      const completeStep = first.db.completeStep.bind(first.db);
      first.db.completeStep = async (id, end) => {
        if (id !== stepId) return completeStep(id, end);
        first.sandboxes.die();
        return new Promise<boolean>(() => {});
      };
      await turn.finish(); // the agent ends; the first Orchestrator goes on as far as the push
      await first.sandboxes.died;
      const pushed = (await first.db.getRun(run.id))!;
      const unrecorded = (await first.db.getStep(stepId))!.status;

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(stepId))!;
      expect(pushed.head_sha).not.toBeNull(); // the first Orchestrator pushed ...
      expect(unrecorded).toBe("running"); // ... and died before it recorded the step
      expect(step.status).toBe("succeeded");
      expect(step.outcome).toMatchObject({ ok: true, head_sha: pushed.head_sha, branch: pushed.branch });
      expect(remoteSha(world.remote, `refs/heads/${pushed.branch}`)).toBe(pushed.head_sha);
      expect(world.agentCalls.filter((call) => call.skill === "implement")).toHaveLength(1);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest(
    "is not assumed when the sandbox holds no bundle: a re-attached step that changed nothing is no changes",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        world.results.implement = () => ({
          skill: "implement",
          status: "done",
          summary: "nothing to do",
          commit_message: "Nothing",
          notes: "",
          route: "verify",
        });
        const first = orchestrator(url, world);
        const { run, turn } = await implementRunning(first, world);
        first.sandboxes.die();
        const sandbox = await sandboxOf(first.db, firstStepOf(run));
        // An earlier try pushed the head the sandbox started from: HEAD equals the run's recorded head, with nothing bundled.
        const head = sh(join(world.sb.root(sandbox), "workspace/repo"), "git rev-parse HEAD");
        await first.db.q("UPDATE runs SET head_sha = $2 WHERE id = $1", run.id, head);
        await turn.finish();

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const step = (await second.db.getStep(firstStepOf(run)))!;
        expect(step.status).toBe("succeeded");
        expect(step.outcome).toMatchObject({ ok: false, reason: "the coder made no changes" });
      } finally {
        world.sb.cleanup();
      }
    },
  );
});

describe("a restart during setup", () => {
  /** The first Orchestrator takes the issue to its triage step, whose agent never launches because the Orchestrator dies first. */
  async function dyingAt(first: Orchestrator, world: Outside, command: (command: string) => boolean) {
    first.sandboxes.dieBeforeCommand = command;
    first.eng.lastIntake = 0;
    await first.eng.tick(); // RECEIVED -> triage
    first.eng.lastIntake = 0;
    await first.eng.tick(); // the triage step starts
    await first.sandboxes.died;
    return (await first.db.runForIssue(world.ref))!;
  }
  const inputTarballs = (world: Outside) =>
    world.sb.uploads.filter((upload) => upload.path === "/workspace/.factory-input.tgz").length;

  dbTest("before the inputs' done-marker loads the inputs again", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      // The first Orchestrator uploaded the inputs and dies as it is about to extract them.
      const run = await dyingAt(first, world, (command) =>
        command.startsWith("tar -xzf /workspace/.factory-input.tgz"),
      );
      const loadedBefore = inputTarballs(world);

      const second = orchestrator(url, world);
      await second.eng.recover();
      for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

      const steps = await triageSteps(second.db, run);
      expect(loadedBefore).toBe(1);
      expect(summary(steps)).toEqual(["1:succeeded:null"]);
      expect(steps[0]!.reattaches).toHaveLength(1);
      expect(inputTarballs(world)).toBe(2); // loaded again
      expect(triageAgentCalls(world)).toBe(1);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("after the inputs' done-marker does not load the inputs again", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      // The first Orchestrator finished its setup and dies as it is about to launch the agent.
      const run = await dyingAt(first, world, (command) => command.startsWith("unset ANTHROPIC_API_KEY;"));
      const loadedBefore = inputTarballs(world);

      const second = orchestrator(url, world);
      await second.eng.recover();
      for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

      const steps = await triageSteps(second.db, run);
      expect(loadedBefore).toBe(1);
      expect(summary(steps)).toEqual(["1:succeeded:null"]);
      expect(inputTarballs(world)).toBe(1); // not loaded again
      expect(triageAgentCalls(world)).toBe(1);
    } finally {
      world.sb.cleanup();
    }
  });
});

describe("a step resumed from a wait", () => {
  dbTest(
    "keeps the wait-reply prompt and the continued session after a re-attach, and its inputs are not loaded again",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        let asked = false;
        world.results.triage = () => {
          if (asked) return TRIAGE;
          asked = true;
          return { skill: "question", prompt: "Which API version should the change target?", choices: ["v1", "v2"] };
        };
        const first = orchestrator(url, world);
        let run: Run | null = null;
        for (let tick = 0; tick < 6 && run?.state !== "AWAIT_ANSWER"; tick++) {
          await cycle(first.eng);
          run = await first.db.runForIssue(world.ref);
        }
        const waiting = run!.state;
        const tarballs = world.sb.uploads.length;

        // The Owner answers; the first Orchestrator restores the sandbox from the wait's snapshot and dies as it launches the agent.
        first.sandboxes.dieBeforeCommand = (command) => command.startsWith("unset ANTHROPIC_API_KEY;");
        void first.eng.answerRun(run!.id, "v2", run!.state_seq);
        await first.sandboxes.died;

        const second = orchestrator(url, world);
        await second.eng.recover();
        for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

        const steps = await triageSteps(second.db, run!);
        const call = world.agentCalls.at(-1)!;
        expect(waiting).toBe("AWAIT_ANSWER");
        expect(summary(steps)).toEqual(["1:succeeded:null", "1:succeeded:null"]); // the asking step, then the resumed one
        expect(steps[1]!.reattaches).toHaveLength(1);
        expect(call.command).toContain("A person replied to your request");
        expect(call.command).toContain("v2");
        expect(call.command).toContain(" -p --continue ");
        expect(world.sb.uploads.length).toBe(tarballs); // no inputs were loaded into the restored sandbox
      } finally {
        world.sb.cleanup();
      }
    },
  );
});

describe("goal rounds after a re-attach", () => {
  /** A triage whose verification is a command the implementer never makes pass. */
  const failingCheck = (world: Outside) => {
    world.results.triage = () => ({ ...TRIAGE, verification: { run: "test -f done.txt" } });
  };

  dbTest("start from round 1, and the round limit bounds them", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      failingCheck(world);
      const first = orchestrator(url, world);
      const { run, turn } = await implementRunning(first, world);
      first.sandboxes.die();
      await turn.finish(); // the first session ends during the outage

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(firstStepOf(run)))!;
      const limit = world.config.limit("max_goal_rounds");
      const sessions = world.agentCalls.filter((call) => call.skill === "implement");
      expect(sessions).toHaveLength(limit); // the collected session, then continued rounds up to the limit
      expect(sessions.slice(1).every((call) => call.command.includes(" -p --continue "))).toBe(true);
      expect(step.status).toBe("succeeded");
      expect(step.outcome).toMatchObject({
        ok: false,
        done_check: { rounds: Array.from({ length: limit }, (_, index) => ({ round: index + 1, exit_code: 1 })) },
      });
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("are bounded by the step's time: no round starts when too little of it is left", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      failingCheck(world);
      const first = orchestrator(url, world);
      const { run, turn } = await implementRunning(first, world);
      first.sandboxes.die();
      await turn.finish();
      await aged(first.db, run, world.config.timeoutS("implement") - 300, 0); // 300 s of the step's time are left

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(firstStepOf(run)))!;
      expect(world.agentCalls.filter((call) => call.skill === "implement")).toHaveLength(1);
      expect(step.status).toBe("succeeded");
      expect(step.outcome).toMatchObject({ ok: false, done_check: { rounds: [{ round: 1, exit_code: 1 }] } });
    } finally {
      world.sb.cleanup();
    }
  });
});

describe("a re-attached verify step", () => {
  const TEST_COMMAND = "echo run >> /workspace/test-runs.log; echo suite output; exit 3";
  // It passes in IMPLEMENT (a goal-round check), whose sandbox has no verify-context.json, and fails in VERIFY.
  const CHECK_COMMAND =
    "echo run >> /workspace/check-runs.log; test ! -f /workspace/.factory/verify-context.json || exit 4";

  /** A verify step whose factory test command and done check fail: the factory's facts, which override the agent's pass. */
  async function verifyWorld(): Promise<Outside> {
    const world = outside();
    world.config.raw.test_command = TEST_COMMAND;
    world.results.triage = () => ({ ...TRIAGE, verification: { run: CHECK_COMMAND } });
    world.results.verify = verifyOk;
    return world;
  }

  const runs = (world: Outside, sandbox: string, log: string) => {
    const file = join(world.sb.roots.get(sandbox)!, "workspace", log); // the step has released its sandbox
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;
  };

  /** What the verdict says of the factory's own checks: the test command and the done check, each as `name`, `result` and `detail`. */
  const factoryChecks = (exits: { test: number; check: number }) =>
    expect.objectContaining({
      checks: expect.arrayContaining([
        expect.objectContaining({
          name: "factory test command",
          result: "fail",
          detail: expect.stringContaining(`exited ${exits.test}`),
        }),
        expect.objectContaining({
          name: "factory done check",
          result: "fail",
          detail: expect.stringContaining(`exited ${exits.check}`),
        }),
      ]),
    });

  for (const [label, during] of [
    ["is still working", "running"],
    ["ended during the outage", "exited"],
    ["died during the outage and is relaunched", "dead"],
  ] as const) {
    dbTest(
      `does not run the test command or the done check again while its agent ${label}: it collects what they found`,
      async () => {
        const world = await verifyWorld();
        try {
          const { url } = await freshDb();
          const first = orchestrator(url, world);
          const { run, turn } = await stateRunning(first, world, "verify");
          const stepId = firstStepOf(run);
          const sandbox = await sandboxOf(first.db, stepId);
          first.sandboxes.die();
          if (during === "exited") await turn.finish();
          else if (during === "dead") {
            startSession(world, sandbox);
            await turn.die();
          } else world.clock.onSleep = () => turn.finish(); // the agent ends while the new Orchestrator waits for it

          const second = orchestrator(url, world);
          await second.eng.recover();
          await Promise.all(second.eng.inflight);

          const step = (await second.db.getStep(stepId))!;
          const evidence = (step.evidence ?? []).find((file) => file.endsWith("test-command-output.txt"));
          expect(run.state).toBe("verify");
          expect(step.status).toBe("succeeded");
          expect(runs(world, sandbox, "test-runs.log")).toBe(1); // the first Orchestrator's run only
          expect(runs(world, sandbox, "check-runs.log")).toBe(1);
          expect(step.outcome).toEqual(factoryChecks({ test: 3, check: 4 }));
          expect(readFileSync(evidence!, "utf8")).toContain("suite output");
        } finally {
          world.sb.cleanup();
        }
      },
    );
  }

  dbTest("runs the test command and the done check when its agent has not begun", async () => {
    const world = await verifyWorld();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      // The first Orchestrator loaded the inputs and dies as it is about to run the test command: no agent turn exists yet.
      first.sandboxes.dieBeforeCommand = (command) => command.includes("test-command-output.txt");
      await untilDies(first);
      const run = (await first.db.runForIssue(world.ref))!;
      const stepId = firstStepOf(run);
      const sandbox = await sandboxOf(first.db, stepId);

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(stepId))!;
      expect(run.state).toBe("verify");
      expect(step.status).toBe("succeeded");
      expect(runs(world, sandbox, "test-runs.log")).toBe(1); // the second Orchestrator's run: the first never sent it
      expect(runs(world, sandbox, "check-runs.log")).toBe(1);
      expect(step.outcome).toEqual(factoryChecks({ test: 3, check: 4 }));
    } finally {
      world.sb.cleanup();
    }
  });
});
