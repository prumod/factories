/**
 * The edge cases of a re-attach (spec #282, ticket #286): a dead agent, a push already done, an Orchestrator restart during setup, a
 * step resumed from a wait, goal rounds, and the Verify step's own checks. The world is reattach-harness.ts: two or more
 * engines on one real Postgres, sharing one fake OpenSandbox server whose agent outlives the Orchestrator that called it.
 * Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect } from "vitest";

import type { PgDb } from "../src/db.js";
import type { Run, Step } from "../src/db.js";
import { SandboxTransportError } from "../src/opensandbox.js";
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
  implementOk,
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

/** The commands that relaunch a dead agent in its sandbox, as the sandbox received them. */
const relaunchCommands = (world: Outside) =>
  world.sb.commands.filter((call) => call.command.includes(" -p --continue "));

/** A process's state letter from /proc (R, S, Z ...), or null once no process has the pid. */
function stateOf(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.charAt(stat.lastIndexOf(")") + 2);
  } catch {
    return null;
  }
}

/** Whether a process is running: a zombie, or a pid no process has, is not. */
function isRunning(pid: number): boolean {
  const state = stateOf(pid);
  return state !== null && state !== "Z" && state !== "X";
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

  dbTest(
    "is relaunched only after the agent its dead wrapper started is stopped: two agents never run at once",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.die();
        const sandbox = await sandboxOf(first.db, firstStepOf(run));
        startSession(world, sandbox);
        await turn.wrapperDies(); // the wrapper's shell is killed; its agent goes on running
        const [orphan] = readFileSync(join(world.sb.root(sandbox), "home/agent/claude-pids"), "utf8")
          .trim()
          .split("\n");
        let orphanRunning: boolean | null = null;
        world.results.triage = () => {
          orphanRunning = isRunning(Number(orphan));
          return TRIAGE;
        };

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const steps = await triageSteps(second.db, run);
        expect(summary(steps)).toEqual(["1:succeeded:null"]);
        expect(triageAgentCalls(world)).toBe(1); // the relaunch ran the agent
        expect(orphanRunning).toBe(false);
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest(
    "is relaunched when the agent it stopped is an unreaped zombie: a zombie in the group is not a live process",
    async () => {
      const world = outside();
      world.sb.leaveZombies = true; // the sandbox's PID 1 adopts the orphan and never reaps it
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.die();
        const sandbox = await sandboxOf(first.db, firstStepOf(run));
        startSession(world, sandbox);
        await turn.wrapperDies(); // the wrapper is killed; its agent goes on, orphaned
        const [orphan] = readFileSync(join(world.sb.root(sandbox), "home/agent/claude-pids"), "utf8")
          .trim()
          .split("\n")
          .map(Number);
        const orphanBefore = stateOf(orphan!); // the orphan survived its wrapper
        let orphanAtRelaunch: string | null = null;
        world.sb.before.push((_id, command) => {
          // The relaunch comes after the stop: the stopped agent is still in its group, as an unreaped zombie.
          if (command.includes(" -p --continue ")) orphanAtRelaunch = stateOf(orphan!);
        });

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const steps = await triageSteps(second.db, run);
        expect(orphanBefore).toMatch(/^[RSD]$/);
        expect(orphanAtRelaunch).toBe("Z");
        expect(summary(steps)).toEqual(["1:succeeded:null"]);
        expect(triageAgentCalls(world)).toBe(1); // the relaunch ran the agent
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
      const deaths = (async () => {
        for (const relaunch of relaunches) await relaunch.die(); // deaths 2 and 3
      })();

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all([...second.eng.inflight, deaths]);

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

  dbTest(
    "whose shell fails before it records its relaunch is not repeated: the step fails once, its output kept once",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        const stepId = firstStepOf(run);
        first.sandboxes.die();
        const sandbox = await sandboxOf(first.db, stepId);
        startSession(world, sandbox);
        writeIn(world.sb.root(sandbox), "workspace/.factory/transcript.jsonl", '{"turn":1}\n');
        await turn.die(); // death 1
        // The relaunch's shell fails before it writes the relaunch file: nothing starts, and the dead turn stays dead.
        world.sb.before.push((_id, command) =>
          command.includes(" -p --continue ") && command.includes("relaunch-1")
            ? { exitCode: 1, stdout: "", stderr: "disk full" }
            : undefined,
        );

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const [step] = await triageSteps(second.db, run);
        const kept = readFileSync(join(world.dataDir, "runs", run.id, "transcripts", `${stepId}-triage.jsonl`), "utf8");
        expect(step!.status).toBe("failed");
        expect(step!.error).toContain("could not be relaunched");
        expect(relaunchCommands(world)).toHaveLength(1); // not repeated
        expect(triageAgentCalls(world)).toBe(0);
        expect(kept).toBe('{"turn":1}\n'); // kept once
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest(
    "whose call drops before it records its relaunch is not repeated: the step fails, the agent does not run",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        const stepId = firstStepOf(run);
        first.sandboxes.die();
        startSession(world, await sandboxOf(first.db, stepId));
        await turn.die(); // death 1
        // The call of the relaunch drops before the server gets it, so the relaunch file is never written.
        const second = orchestrator(url, world);
        second.sandboxes.refuseNextMatching(
          (command) => command.includes(" -p --continue ") && command.includes("relaunch-1"),
          new SandboxTransportError("connection reset"),
        );
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const [step] = await triageSteps(second.db, run);
        expect(step!.status).toBe("failed");
        expect(step!.error).toContain("could not be relaunched");
        expect(triageAgentCalls(world)).toBe(0);
        expect(relaunchCommands(world)).toHaveLength(0); // the relaunch never reached the server
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest("whose exit code cannot be written is collected, not relaunched again", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      const stepId = firstStepOf(run);
      first.sandboxes.die();
      startSession(world, await sandboxOf(first.db, stepId));
      await turn.die(); // death 1
      // The relaunched agent finishes, but its exit-code file cannot be written: that name is taken by a directory.
      world.results.triage = (call) => {
        if (call.command.includes(" -p --continue ")) {
          mkdirSync(join(call.root, `workspace/.factory/turns/${stepId}/2.exit.tmp`), { recursive: true });
        }
        return TRIAGE;
      };

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const steps = await triageSteps(second.db, run);
      expect(summary(steps)).toEqual(["1:succeeded:null"]);
      expect(relaunchCommands(world)).toHaveLength(1);
      expect(triageAgentCalls(world)).toBe(1); // the relaunch ran the agent once
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("keeps every session that died on the step, in order, when the agent dies a third time", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      const stepId = firstStepOf(run);
      first.sandboxes.die();
      const sandbox = await sandboxOf(first.db, stepId);
      startSession(world, sandbox);
      const root = world.sb.root(sandbox);
      // The first session's output ends mid-line, as a session killed while it writes does.
      writeIn(
        root,
        "workspace/.factory/transcript.jsonl",
        '{"type":"assistant","message":{"model":"claude-opus-5-5"}}',
      );
      await turn.die(); // death 1
      const relaunches = [world.sb.holdNextTurn("triage"), world.sb.holdNextTurn("triage")];
      const deaths = (async () => {
        for (const [index, relaunch] of relaunches.entries()) {
          await relaunch.started; // the relaunch has truncated the transcript, so what is written now is its own output
          writeIn(root, "workspace/.factory/transcript.jsonl", `{"death":${index + 2}}\n`);
          await relaunch.die(); // deaths 2 and 3
        }
      })();

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all([...second.eng.inflight, deaths]);

      const [step] = await triageSteps(second.db, run);
      const kept = join(world.dataDir, "runs", run.id, "transcripts", `${stepId}-triage.jsonl`);
      expect(step).toMatchObject({
        status: "failed",
        error: "triage: the agent died again after it was relaunched twice",
      });
      expect(readFileSync(kept, "utf8")).toBe(
        '{"type":"assistant","message":{"model":"claude-opus-5-5"}}\n{"death":2}\n{"death":3}\n',
      );
      expect(step!.transcripts).toEqual([kept]);
      expect(step!.models_used).toEqual(["claude-opus-5-5"]);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest(
    "a relaunch that finishes after a session that ended mid-line keeps the two sessions on separate lines",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        const stepId = firstStepOf(run);
        first.sandboxes.die();
        const sandbox = await sandboxOf(first.db, stepId);
        startSession(world, sandbox);
        writeIn(world.sb.root(sandbox), "workspace/.factory/transcript.jsonl", '{"death":1}'); // ends mid-line
        await turn.die(); // death 1

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const steps = await triageSteps(second.db, run);
        const kept = join(world.dataDir, "runs", run.id, "transcripts", `${stepId}-triage.jsonl`);
        const [death, relaunch] = readFileSync(kept, "utf8").split("\n");
        expect(summary(steps)).toEqual(["1:succeeded:null"]);
        expect(death).toBe('{"death":1}'); // the torn line is whole: the relaunch's first line starts on the next line
        expect(JSON.parse(relaunch!)).toMatchObject({ type: "system" });
      } finally {
        world.sb.cleanup();
      }
    },
  );
});

describe("a call that does not report its wrapper's exit", () => {
  // OpenSandbox reports -1 for a command a signal or its timeout killed, and 127 for one whose error is not a number.
  for (const code of [-1, 127]) {
    dbTest(
      `during a relaunch (reported as ${code}) is settled from the turn's files: the agent is collected`,
      async () => {
        const world = outside();
        try {
          const { url } = await freshDb();
          const first = orchestrator(url, world);
          const { run, turn } = await triageRunning(first, world);
          first.sandboxes.die();
          startSession(world, await sandboxOf(first.db, firstStepOf(run)));
          await turn.die(); // death 1
          world.sb.reportedCodes.push((command) => (command.includes(" -p --continue ") ? code : undefined));
          const relaunch = world.sb.holdNextTurn("triage");

          const second = orchestrator(url, world);
          const recovered = second.eng.recover();
          await relaunch.started;
          await relaunch.finish(); // the agent ends; its call reports `code`, though the wrapper exited 0
          await recovered;
          await Promise.all(second.eng.inflight);

          const steps = await triageSteps(second.db, run);
          expect(summary(steps)).toEqual(["1:succeeded:null"]);
          expect(triageAgentCalls(world)).toBe(1);
        } finally {
          world.sb.cleanup();
        }
      },
    );
  }

  dbTest("on the agent's first launch (reported as -1) is settled from its files: the agent is collected", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      world.sb.reportedCodes.push((command) =>
        command.includes("/workspace/schemas/triage.result.schema.json") ? -1 : undefined,
      );
      const first = orchestrator(url, world);
      for (let tick = 0; tick < 2; tick++) await cycle(first.eng);

      const run = (await first.db.runForIssue(world.ref))!;
      const steps = await triageSteps(first.db, run);
      expect(summary(steps)).toEqual(["1:succeeded:null"]);
      expect(triageAgentCalls(world)).toBe(1);
    } finally {
      world.sb.cleanup();
    }
  });
});

describe("a turn without a util-linux setsid", () => {
  for (const flavor of ["busybox", "missing"] as const) {
    dbTest(`runs the agent in a plain shell when the sandbox's setsid is ${flavor}: the step finishes`, async () => {
      const world = outside();
      try {
        world.sb.setsid = flavor;
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        for (let tick = 0; tick < 2; tick++) await cycle(first.eng);

        const run = (await first.db.runForIssue(world.ref))!;
        const steps = await triageSteps(first.db, run);
        expect(summary(steps)).toEqual(["1:succeeded:null"]);
        expect(triageAgentCalls(world)).toBe(1);
      } finally {
        world.sb.cleanup();
      }
    });
  }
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

  dbTest("is not recorded when git cannot read the tree: a failed status is not a clean tree", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await implementRunning(first, world);
      const stepId = firstStepOf(run);
      first.sandboxes.loseDeletes = true;
      const completeStep = first.db.completeStep.bind(first.db);
      first.db.completeStep = async (id, end) => {
        if (id !== stepId) return completeStep(id, end);
        first.sandboxes.die();
        return new Promise<boolean>(() => {});
      };
      await turn.finish();
      await first.sandboxes.died;
      // The index is unreadable: `git status` fails, while HEAD still reads as the pushed commit.
      const sandbox = await sandboxOf(first.db, stepId);
      writeFileSync(join(world.sb.root(sandbox), "workspace/repo/.git/index"), "not an index\n");

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(stepId))!;
      expect(step.status).toBe("failed");
      expect(step.error).toContain("could not commit the agent's changes");
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("on a goal-rounds step whose check passes at the pushed head is recorded as bundled", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      world.results.triage = () => ({ ...TRIAGE, verification: { run: "test -f done.txt" } });
      // The implementer's change makes the verification pass: the first Orchestrator pushes it, and dies before it records the step.
      world.results.implement = (call) => {
        writeIn(call.root, "workspace/repo/done.txt", "done\n");
        return implementOk(call);
      };
      const first = orchestrator(url, world);
      const { run, turn } = await implementRunning(first, world);
      const stepId = firstStepOf(run);
      first.sandboxes.loseDeletes = true;
      const completeStep = first.db.completeStep.bind(first.db);
      first.db.completeStep = async (id, end) => {
        if (id !== stepId) return completeStep(id, end);
        first.sandboxes.die();
        return new Promise<boolean>(() => {});
      };
      await turn.finish();
      await first.sandboxes.died;
      const pushed = (await first.db.getRun(run.id))!;

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(stepId))!;
      expect(pushed.head_sha).not.toBeNull();
      expect(step.status).toBe("succeeded");
      expect(step.outcome).toMatchObject({
        ok: true,
        head_sha: pushed.head_sha,
        branch: pushed.branch,
        done_check: { rounds: [{ round: 1, exit_code: 0 }] },
      });
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("on a goal-rounds step runs no new agent turn: its failing check is recorded at the pushed head", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      // The verification never passes: the first Orchestrator runs every goal round, pushes, and dies before it records the step.
      world.results.triage = () => ({ ...TRIAGE, verification: { run: "test -f done.txt" } });
      const first = orchestrator(url, world);
      const { run, turn } = await implementRunning(first, world);
      const stepId = firstStepOf(run);
      first.sandboxes.loseDeletes = true;
      const completeStep = first.db.completeStep.bind(first.db);
      first.db.completeStep = async (id, end) => {
        if (id !== stepId) return completeStep(id, end);
        first.sandboxes.die();
        return new Promise<boolean>(() => {});
      };
      await turn.finish();
      await first.sandboxes.died;
      const pushed = (await first.db.getRun(run.id))!;
      const sessionsBefore = world.agentCalls.filter((call) => call.skill === "implement").length;

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(stepId))!;
      expect(pushed.head_sha).not.toBeNull();
      expect(world.agentCalls.filter((call) => call.skill === "implement")).toHaveLength(sessionsBefore);
      expect(step.status).toBe("succeeded");
      // The check never passes, so the pushed head is a failed check, not a bundle that passed it.
      expect(step.outcome).toMatchObject({
        ok: false,
        head_sha: pushed.head_sha,
        branch: pushed.branch,
        reason: expect.stringContaining("still exits 1"),
        done_check: { rounds: [{ round: 1, exit_code: 1 }] },
      });
      expect(remoteSha(world.remote, `refs/heads/${pushed.branch}`)).toBe(pushed.head_sha);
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

describe("an Orchestrator restart during setup", () => {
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

  dbTest("after the agent began does not load the inputs again, even with no done-marker", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      const sandbox = await sandboxOf(first.db, firstStepOf(run));
      // An Orchestrator that ran before the done-marker existed loaded the inputs and let the agent start without it.
      rmSync(join(world.sb.root(sandbox), "workspace/.factory/inputs.done"));
      first.sandboxes.die();
      world.clock.onSleep = () => turn.finish(); // the agent ends while the new Orchestrator waits for it

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const steps = await triageSteps(second.db, run);
      expect(summary(steps)).toEqual(["1:succeeded:null"]);
      expect(inputTarballs(world)).toBe(1); // the inputs were not written over the agent's work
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

describe("a re-attach within the step's time", () => {
  const TURN_READ = "n=0; for f in";

  dbTest("bounds each read of the agent's turn files by the step's remaining time", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      first.sandboxes.die();
      await aged(first.db, run, world.config.timeoutS("triage") - 200, 0); // 200 s of the step's time are left
      world.clock.onSleep = () => turn.finish();

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const reads = world.sb.commands.filter((call) => call.command.startsWith(TURN_READ));
      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads) {
        // A read the server stalls on cannot outlast the step: its client gives up when the step's time is spent.
        expect(read.opts.abortS).toBeGreaterThan(0);
        expect(read.opts.abortS).toBeLessThanOrEqual(200);
      }
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("does not relaunch a dead agent once the step's time is spent during the check", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      first.sandboxes.die();
      await turn.die(); // the agent is dead: the new Orchestrator reads it twice
      await aged(first.db, run, world.config.timeoutS("triage") - 60, 0); // 60 s of the step's time are left
      let reads = 0;
      world.sb.before.push((_id, command) => {
        // The second read of the turn's files returns after the step's time is spent.
        if (command.startsWith(TURN_READ) && ++reads === 2) world.clock.millis += 120_000;
      });

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const [step] = await triageSteps(second.db, run);
      expect(step).toMatchObject({ status: "failed", error: expect.stringContaining("not relaunched") });
      expect(world.sb.commands.some((call) => call.command.includes(" -p --continue "))).toBe(false);
      expect(triageAgentCalls(world)).toBe(0);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("reads the relaunched agent's state again when a read drops: the step finishes as the same step", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      first.sandboxes.die();
      startSession(world, await sandboxOf(first.db, firstStepOf(run)));
      await turn.die(); // death 1
      await aged(first.db, run, world.config.timeoutS("triage") - 60, 0); // 60 s of the step's time are left
      let relaunched = false;
      let dropped = false;
      world.sb.faultHooks.push((request) => {
        if (request.kind !== "command") return undefined;
        if (request.command.includes(" -p --continue ")) relaunched = true;
        // The first read of the turn's files once the relaunch is done drops: the call did not reach the sandbox.
        if (!relaunched || dropped || !request.command.startsWith(TURN_READ)) return undefined;
        dropped = true;
        return { unreachable: true };
      });

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const steps = await triageSteps(second.db, run);
      expect(dropped).toBe(true);
      expect(summary(steps)).toEqual(["1:succeeded:null"]);
      expect(triageAgentCalls(world)).toBe(1);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest(
    "keeps a sane timeout for the read after a relaunch that ran while little of the step's time was left",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.die();
        startSession(world, await sandboxOf(first.db, firstStepOf(run)));
        await turn.die(); // death 1
        await aged(first.db, run, world.config.timeoutS("triage") - 36, 0); // 36 s of the step's time are left
        world.sb.before.push((_id, command) => {
          // The relaunch starts with half a second of the step's time left: the read of its files after it has little time.
          if (command.includes(" -p --continue ")) world.clock.millis += 29_500;
        });

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const steps = await triageSteps(second.db, run);
        const relaunchAt = world.sb.commands.findIndex((call) => call.command.includes(" -p --continue "));
        const reads = world.sb.commands.slice(relaunchAt + 1).filter((call) => call.command.startsWith(TURN_READ));
        expect(summary(steps)).toEqual(["1:succeeded:null"]);
        expect(reads.length).toBeGreaterThan(0);
        for (const read of reads) expect(read.opts.abortS).toBeGreaterThanOrEqual(5); // not 1 s
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest(
    "settles a relaunch that completes after the step's time is spent: the completed turn is not lost to the clock",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.die();
        startSession(world, await sandboxOf(first.db, firstStepOf(run)));
        await turn.die(); // death 1
        await aged(first.db, run, world.config.timeoutS("triage") - 36, 0); // 36 s of the step's time are left
        world.sb.before.push((_id, command) => {
          // The relaunched turn runs past the step's time: it completes with the time already spent.
          if (command.includes(" -p --continue ")) world.clock.millis += 40_000;
        });

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const steps = await triageSteps(second.db, run);
        expect(summary(steps)).toEqual(["1:succeeded:null"]);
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

  dbTest(
    "a re-attach in round 2 collects that round's session, and the next session takes its own turn number",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        failingCheck(world);
        const first = orchestrator(url, world);
        const { run, turn } = await implementRunning(first, world); // round 1's session is held
        const stepId = firstStepOf(run);
        const sandbox = await sandboxOf(first.db, stepId);
        const round2 = world.sb.holdNextTurn("implement");
        await turn.finish(); // round 1 ends; its check fails, so round 2 starts and is held
        await round2.started;
        first.sandboxes.die(); // the first Orchestrator dies mid-round-2
        await round2.finish(); // round 2's session ends during the outage

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        // Each implement session writes its turn's pid file, which names the turn it was launched as.
        const turns = world.agentCalls
          .filter((call) => call.skill === "implement")
          .map((call) => Number(new RegExp(`turns/${stepId}/(\\d+)\\.pid\\.tmp`).exec(call.command)![1]));
        const step = (await second.db.getStep(stepId))!;
        const turnFiles = join(world.sb.roots.get(sandbox)!, "workspace/.factory/turns", stepId);
        expect(step.reattaches).toHaveLength(1);
        expect(turns.slice(0, 2)).toEqual([1, 2]); // round 1, then round 2, which the second Orchestrator collects
        expect(turns[2]).toBe(3); // the session after it starts its own turn
        expect(new Set(turns).size).toBe(turns.length); // no turn number is used twice
        expect(readFileSync(join(turnFiles, "2.exit"), "utf8").trim()).toBe("0"); // the collected turn is not run again
        expect(step.status).toBe("succeeded");
        expect(step.outcome).toMatchObject({ ok: false });
      } finally {
        world.sb.cleanup();
      }
    },
  );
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

  dbTest(
    "runs the test command and the done check again when their exit codes are missing, so the factory's checks stay",
    async () => {
      const world = await verifyWorld();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await stateRunning(first, world, "verify");
        const stepId = firstStepOf(run);
        const sandbox = await sandboxOf(first.db, stepId);
        // The checks ran, then their exit-code files are gone while the agent works (a lost write, or a definition change).
        const evidence = join(world.sb.root(sandbox), "workspace/.factory/evidence");
        rmSync(join(evidence, "test-command-exit.txt"));
        rmSync(join(evidence, "done-check-exit.txt"));
        first.sandboxes.die();
        world.clock.onSleep = () => turn.finish(); // the agent ends while the new Orchestrator waits for it

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const step = (await second.db.getStep(stepId))!;
        expect(step.status).toBe("succeeded");
        expect(runs(world, sandbox, "test-runs.log")).toBe(2); // the first run, then the run its missing code asked for
        expect(runs(world, sandbox, "check-runs.log")).toBe(2);
        expect(step.outcome).toEqual(factoryChecks({ test: 3, check: 4 }));
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest("reads a recorded exit code through a dropped read: the step does not fail", async () => {
    const world = await verifyWorld();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await stateRunning(first, world, "verify");
      const stepId = firstStepOf(run);
      const sandbox = await sandboxOf(first.db, stepId);
      first.sandboxes.die();
      world.clock.onSleep = () => turn.finish(); // the agent ends while the new Orchestrator waits for it
      let dropped = false;
      world.sb.faultHooks.push((request) => {
        if (dropped || !request.command.includes("test-command-exit.txt")) return undefined;
        dropped = true;
        return { unreachable: true };
      });

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(stepId))!;
      expect(dropped).toBe(true);
      expect(step.status).toBe("succeeded");
      expect(runs(world, sandbox, "test-runs.log")).toBe(1); // the read was retried: no run again
      expect(step.outcome).toEqual(factoryChecks({ test: 3, check: 4 }));
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("reads a recorded exit code through a download that fails: the step does not fail", async () => {
    const world = await verifyWorld();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await stateRunning(first, world, "verify");
      const stepId = firstStepOf(run);
      const sandbox = await sandboxOf(first.db, stepId);
      first.sandboxes.die();
      world.clock.onSleep = () => turn.finish(); // the agent ends while the new Orchestrator waits for it
      // Every download of the exit code fails, as a connection the server resets does.
      world.sb.downloadFaults.push((path) =>
        path.endsWith("test-command-exit.txt") ? new TypeError("fetch failed") : undefined,
      );

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(stepId))!;
      expect(step.status).toBe("succeeded");
      expect(runs(world, sandbox, "test-runs.log")).toBe(1); // the code was read, so the test command did not run again
      expect(step.outcome).toEqual(factoryChecks({ test: 3, check: 4 }));
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest("runs a missing exit code's check after the agent's turn, never beside a running agent", async () => {
    const world = await verifyWorld();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await stateRunning(first, world, "verify");
      const stepId = firstStepOf(run);
      const sandbox = await sandboxOf(first.db, stepId);
      // The checks ran, then their exit-code files are gone while the agent works (a lost write, or a definition change).
      const evidence = join(world.sb.root(sandbox), "workspace/.factory/evidence");
      rmSync(join(evidence, "test-command-exit.txt"));
      rmSync(join(evidence, "done-check-exit.txt"));
      first.sandboxes.die();
      let runsWhileAgentWorks: number | null = null;
      world.clock.onSleep = async () => {
        // The first wait is for the agent: its turn is still running.
        if (runsWhileAgentWorks === null) runsWhileAgentWorks = runs(world, sandbox, "test-runs.log");
        await turn.finish();
      };

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(stepId))!;
      expect(step.status).toBe("succeeded");
      expect(runsWhileAgentWorks).toBe(1); // the first Orchestrator's run only: none started beside the agent
      expect(runs(world, sandbox, "test-runs.log")).toBe(2); // then the run its missing code asked for, after the agent ended
      expect(runs(world, sandbox, "check-runs.log")).toBe(2);
      expect(step.outcome).toEqual(factoryChecks({ test: 3, check: 4 }));
    } finally {
      world.sb.cleanup();
    }
  });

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
