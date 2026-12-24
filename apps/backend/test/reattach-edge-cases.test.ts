import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect } from "vitest";

import type { PgDb } from "../src/db.js";
import type { Run, Step } from "../src/db.js";
import { SandboxTransportError } from "../src/opensandbox.js";
import { remoteSha, sh, writeIn } from "./fakes.js";
import {
  awaitRecordedAgent,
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

const firstStepOf = (run: Run) => `${run.id}-s${run.state_seq}-t1`;

function startSession(world: Outside, sandbox: string): void {
  writeIn(
    world.sb.root(sandbox),
    "home/agent/.claude/projects/-workspace-repo/session.json",
    JSON.stringify({ session_id: `session-${sandbox}` }),
  );
}

const relaunchCommands = (world: Outside) =>
  world.sb.commands.filter((call) => call.command.includes(" -p --continue "));

async function sandboxOf(db: PgDb, stepId: string): Promise<string> {
  return (await db.getStep(stepId))!.sandbox_id!;
}

async function aged(db: PgDb, run: Run, ageS: number, downS: number): Promise<void> {
  const at = Date.now();
  await db.q("UPDATE runs SET state_entered_at = $2 WHERE id = $1", run.id, new Date(at - Math.round(ageS * 1000)));
  await db.q("UPDATE heartbeat SET at = $1", new Date(at - Math.round(downS * 1000)));
}

const summary = (steps: Array<Step>) => steps.map((step) => `${step.try}:${step.status}:${step.error}`);

function recordStatusReads(world: Outside): Array<{ command: string; abortS?: number }> {
  const reads: Array<{ command: string; abortS?: number }> = [];
  const status = world.sb.commandStatus.bind(world.sb);
  world.sb.commandStatus = (id, commandId, abortS) => {
    reads.push({ command: world.sb.commandOf(commandId), abortS });
    return status(id, commandId, abortS);
  };
  return reads;
}

function dieBeforeTheAgent(first: Orchestrator): void {
  first.db.recordAgentCommands = async () => {
    first.sandboxes.die();
    return new Promise<boolean>(() => {});
  };
}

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
        await turn.die();

        const second = orchestrator(url, world);
        await second.eng.recover();
        for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

        const steps = await triageSteps(second.db, run);
        const relaunch = world.agentCalls[0]!.command;
        const after = (await second.db.getRun(run.id))!;
        expect(summary(steps)).toEqual(["1:succeeded:null"]);
        expect(steps[0]!.reattaches).toHaveLength(1);
        expect(after.state).toBe("plan");
        expect(triageAgentCalls(world)).toBe(1);
        expect(relaunch).toContain(" -p --continue ");
        expect(relaunch).toContain("interrupted by an Orchestrator restart");
        expect(relaunch).toContain("last tool call");
        expect(steps[0]!.agent_commands).toEqual([
          { id: "cmd-1", turn: 1, relaunch: 0 },
          { id: "cmd-2", turn: 1, relaunch: 1 },
        ]);
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest(
    "whose command the sandbox's server no longer knows (an execd restart) is not relaunched: the sandbox goes, and the step is tried again in a clean one",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.die();
        const sandbox = await sandboxOf(first.db, firstStepOf(run));
        startSession(world, sandbox);
        await turn.lose();

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const [lost] = await triageSteps(second.db, run);
        expect(lost).toMatchObject({
          status: "failed",
          error: expect.stringContaining("does not know the agent's command"),
        });
        expect(relaunchCommands(world)).toHaveLength(0);
        expect(world.sb.deleted).toContain(sandbox);
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest("that dies again after each relaunch fails the step on its third death", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      first.sandboxes.die();
      startSession(world, await sandboxOf(first.db, firstStepOf(run)));
      await turn.die();
      const relaunches = [world.sb.holdNextTurn("triage"), world.sb.holdNextTurn("triage")];
      const deaths = (async () => {
        for (const relaunch of relaunches) await relaunch.die();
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
      expect(relaunchCommands(world)).toHaveLength(2);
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
      await turn.die();
      const [firstRelaunch, secondRelaunch] = [world.sb.holdNextTurn("triage"), world.sb.holdNextTurn("triage")];

      const second = orchestrator(url, world);
      await second.eng.recover();
      await firstRelaunch.started;
      await awaitRecordedAgent(second.db, run);
      second.sandboxes.die();
      await firstRelaunch.die();

      const third = orchestrator(url, world);
      await third.eng.recover();
      await secondRelaunch.die();
      await Promise.all(third.eng.inflight);

      const [step] = await triageSteps(third.db, run);
      expect(step).toMatchObject({
        status: "failed",
        error: "triage: the agent died again after it was relaunched twice",
      });
      expect(step!.reattaches).toHaveLength(2);
      expect(triageAgentCalls(world)).toBe(0);
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest(
    "whose relaunch fails before Claude starts is not repeated: the step fails, its output kept once",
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
        await turn.die();
        world.sb.before.push((_id, command) =>
          command.includes(" -p --continue ") ? { exitCode: 1, stdout: "", stderr: "disk full" } : undefined,
        );

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const [step] = await triageSteps(second.db, run);
        const kept = readFileSync(join(world.dataDir, "runs", run.id, "transcripts", `${stepId}-triage.jsonl`), "utf8");
        expect(step!.status).toBe("failed");
        expect(step!.error).toContain("claude exit 1");
        expect(relaunchCommands(world)).toHaveLength(1);
        expect(triageAgentCalls(world)).toBe(0);
        expect(kept).toBe('{"turn":1}\n');
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest(
    "whose relaunch's start call drops is not repeated: the step fails, and its entry stays with no id",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        const stepId = firstStepOf(run);
        first.sandboxes.die();
        startSession(world, await sandboxOf(first.db, stepId));
        await turn.die();
        const second = orchestrator(url, world);
        second.sandboxes.refuseNextMatching(
          (command) => command.includes(" -p --continue "),
          new SandboxTransportError("connection reset"),
        );
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const [step] = await triageSteps(second.db, run);
        expect(step).toMatchObject({
          status: "failed",
          error: "triage: the agent's start call dropped before its command id was known",
        });
        expect(step!.agent_commands.at(-1)).toEqual({ id: null, turn: 1, relaunch: 1 });
        expect(triageAgentCalls(world)).toBe(0);
      } finally {
        world.sb.cleanup();
      }
    },
  );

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
      writeIn(
        root,
        "workspace/.factory/transcript.jsonl",
        '{"type":"assistant","message":{"model":"claude-opus-5-5"}}',
      );
      await turn.die();
      const relaunches = [world.sb.holdNextTurn("triage"), world.sb.holdNextTurn("triage")];
      const deaths = (async () => {
        for (const [index, relaunch] of relaunches.entries()) {
          await relaunch.started;
          writeIn(root, "workspace/.factory/transcript.jsonl", `{"death":${index + 2}}\n`);
          await relaunch.die();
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
        writeIn(world.sb.root(sandbox), "workspace/.factory/transcript.jsonl", '{"death":1}');
        await turn.die();

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const steps = await triageSteps(second.db, run);
        const kept = join(world.dataDir, "runs", run.id, "transcripts", `${stepId}-triage.jsonl`);
        const [death, relaunch] = readFileSync(kept, "utf8").split("\n");
        expect(summary(steps)).toEqual(["1:succeeded:null"]);
        expect(death).toBe('{"death":1}');
        expect(JSON.parse(relaunch!)).toMatchObject({ type: "system" });
      } finally {
        world.sb.cleanup();
      }
    },
  );
});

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
      const unrecorded = (await first.db.getStep(stepId))!.status;

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(stepId))!;
      expect(pushed.head_sha).not.toBeNull();
      expect(unrecorded).toBe("running");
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
  async function dyingAt(first: Orchestrator, world: Outside, command: (command: string) => boolean) {
    first.sandboxes.dieBeforeCommand = command;
    first.eng.lastIntake = 0;
    await first.eng.tick();
    first.eng.lastIntake = 0;
    await first.eng.tick();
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
      expect(inputTarballs(world)).toBe(2);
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
      dieBeforeTheAgent(first);
      const run = await dyingAt(first, world, () => false);
      const loadedBefore = inputTarballs(world);

      const second = orchestrator(url, world);
      await second.eng.recover();
      for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

      const steps = await triageSteps(second.db, run);
      expect(loadedBefore).toBe(1);
      expect(summary(steps)).toEqual(["1:succeeded:null"]);
      expect(inputTarballs(world)).toBe(1);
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
      rmSync(join(world.sb.root(sandbox), "workspace/.factory/inputs.done"));
      first.sandboxes.die();
      world.clock.onSleep = () => turn.finish();

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const steps = await triageSteps(second.db, run);
      expect(summary(steps)).toEqual(["1:succeeded:null"]);
      expect(inputTarballs(world)).toBe(1);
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

        dieBeforeTheAgent(first);
        void first.eng.answerRun(run!.id, "v2", run!.state_seq);
        await first.sandboxes.died;

        const second = orchestrator(url, world);
        await second.eng.recover();
        for (let tick = 0; tick < 2; tick++) await cycle(second.eng);

        const steps = await triageSteps(second.db, run!);
        const call = world.agentCalls.at(-1)!;
        expect(waiting).toBe("AWAIT_ANSWER");
        expect(summary(steps)).toEqual(["1:succeeded:null", "1:succeeded:null"]);
        expect(steps[1]!.reattaches).toHaveLength(1);
        expect(call.command).toContain("A person replied to your request");
        expect(call.command).toContain("v2");
        expect(call.command).toContain(" -p --continue ");
        expect(world.sb.uploads.length).toBe(tarballs);
      } finally {
        world.sb.cleanup();
      }
    },
  );
});

describe("a re-attach within the step's time", () => {
  dbTest("bounds each read of the agent's status by the step's remaining time", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      first.sandboxes.die();
      await aged(first.db, run, world.config.timeoutS("triage") - 15, 0);
      world.clock.onSleep = () => turn.finish();

      const reads = recordStatusReads(world);

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads) {
        expect(read.abortS).toBeGreaterThan(0);
        expect(read.abortS).toBeLessThanOrEqual(15);
      }
    } finally {
      world.sb.cleanup();
    }
  });

  dbTest(
    "gives the relaunched agent's command at least the step's remaining time, so execd does not end it before the step is due",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.die();
        startSession(world, await sandboxOf(first.db, firstStepOf(run)));
        await turn.die();
        await aged(first.db, run, world.config.timeoutS("triage") - 600, 0);

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const [relaunch] = relaunchCommands(world);
        expect(relaunch!.opts.timeoutS).toBeGreaterThanOrEqual(590);
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest("does not relaunch a dead agent once the step's time is spent during the read", async () => {
    const world = outside();
    try {
      const { url } = await freshDb();
      const first = orchestrator(url, world);
      const { run, turn } = await triageRunning(first, world);
      first.sandboxes.die();
      await turn.die();
      await aged(first.db, run, world.config.timeoutS("triage") - 60, 0);
      world.sb.faultHooks.push(({ kind }) => {
        if (kind === "status") world.clock.millis += 120_000;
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
      await turn.die();
      await aged(first.db, run, world.config.timeoutS("triage") - 60, 0);
      let relaunched = false;
      let dropped = false;
      world.sb.faultHooks.push((request) => {
        if (request.kind === "command" && request.command.includes(" -p --continue ")) relaunched = true;
        if (!relaunched || dropped || request.kind !== "status") return undefined;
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
        await turn.die();
        await aged(first.db, run, world.config.timeoutS("triage") - 36, 0);
        world.sb.before.push((_id, command) => {
          if (command.includes(" -p --continue ")) world.clock.millis += 29_500;
        });
        const reads = recordStatusReads(world);

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const steps = await triageSteps(second.db, run);
        const afterRelaunch = reads.filter((read) => read.command.includes(" -p --continue "));
        expect(summary(steps)).toEqual(["1:succeeded:null"]);
        expect(afterRelaunch.length).toBeGreaterThan(0);
        expect(afterRelaunch.map((read) => read.abortS)).toEqual(afterRelaunch.map(() => 10));
      } finally {
        world.sb.cleanup();
      }
    },
  );

  dbTest(
    "collects a relaunch that completes after the step's time is spent: the agent that ended is not lost to the clock",
    async () => {
      const world = outside();
      try {
        const { url } = await freshDb();
        const first = orchestrator(url, world);
        const { run, turn } = await triageRunning(first, world);
        first.sandboxes.die();
        startSession(world, await sandboxOf(first.db, firstStepOf(run)));
        await turn.die();
        await aged(first.db, run, world.config.timeoutS("triage") - 36, 0);
        world.sb.before.push((_id, command) => {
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
      await turn.finish();

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(firstStepOf(run)))!;
      const limit = world.config.limit("max_goal_rounds");
      const sessions = world.agentCalls.filter((call) => call.skill === "implement");
      expect(sessions).toHaveLength(limit);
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
      await aged(first.db, run, world.config.timeoutS("implement") - 300, 0);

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
        const { run, turn } = await implementRunning(first, world);
        const stepId = firstStepOf(run);
        const sandbox = await sandboxOf(first.db, stepId);
        const round2 = world.sb.holdNextTurn("implement");
        await turn.finish();
        await round2.started;
        await awaitRecordedAgent(first.db, run);
        first.sandboxes.die();
        await round2.finish();

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const step = (await second.db.getStep(stepId))!;
        const sessions = world.agentCalls.filter((call) => call.skill === "implement" && call.sandbox === sandbox);
        expect(step.reattaches).toHaveLength(1);
        expect(step.agent_commands.slice(0, 3).map((entry) => entry.turn)).toEqual([1, 2, 3]);
        expect(new Set(step.agent_commands.map((entry) => entry.id)).size).toBe(step.agent_commands.length);
        expect(sessions).toHaveLength(step.agent_commands.length);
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
  const CHECK_COMMAND =
    "echo run >> /workspace/check-runs.log; test ! -f /workspace/.factory/verify-context.json || exit 4";

  async function verifyWorld(): Promise<Outside> {
    const world = outside();
    world.config.raw.test_command = TEST_COMMAND;
    world.results.triage = () => ({ ...TRIAGE, verification: { run: CHECK_COMMAND } });
    world.results.verify = verifyOk;
    return world;
  }

  const runs = (world: Outside, sandbox: string, log: string) => {
    const file = join(world.sb.roots.get(sandbox)!, "workspace", log);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;
  };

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
          } else world.clock.onSleep = () => turn.finish();

          const second = orchestrator(url, world);
          await second.eng.recover();
          await Promise.all(second.eng.inflight);

          const step = (await second.db.getStep(stepId))!;
          const evidence = (step.evidence ?? []).find((file) => file.endsWith("test-command-output.txt"));
          expect(run.state).toBe("verify");
          expect(step.status).toBe("succeeded");
          expect(runs(world, sandbox, "test-runs.log")).toBe(1);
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
        const evidence = join(world.sb.root(sandbox), "workspace/.factory/evidence");
        rmSync(join(evidence, "test-command-exit.txt"));
        rmSync(join(evidence, "done-check-exit.txt"));
        first.sandboxes.die();
        world.clock.onSleep = () => turn.finish();

        const second = orchestrator(url, world);
        await second.eng.recover();
        await Promise.all(second.eng.inflight);

        const step = (await second.db.getStep(stepId))!;
        expect(step.status).toBe("succeeded");
        expect(runs(world, sandbox, "test-runs.log")).toBe(2);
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
      world.clock.onSleep = () => turn.finish();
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
      expect(runs(world, sandbox, "test-runs.log")).toBe(1);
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
      world.clock.onSleep = () => turn.finish();
      world.sb.downloadFaults.push((path) =>
        path.endsWith("test-command-exit.txt") ? new TypeError("fetch failed") : undefined,
      );

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(stepId))!;
      expect(step.status).toBe("succeeded");
      expect(runs(world, sandbox, "test-runs.log")).toBe(1);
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
      const evidence = join(world.sb.root(sandbox), "workspace/.factory/evidence");
      rmSync(join(evidence, "test-command-exit.txt"));
      rmSync(join(evidence, "done-check-exit.txt"));
      first.sandboxes.die();
      let runsWhileAgentWorks: number | null = null;
      world.clock.onSleep = async () => {
        if (runsWhileAgentWorks === null) runsWhileAgentWorks = runs(world, sandbox, "test-runs.log");
        await turn.finish();
      };

      const second = orchestrator(url, world);
      await second.eng.recover();
      await Promise.all(second.eng.inflight);

      const step = (await second.db.getStep(stepId))!;
      expect(step.status).toBe("succeeded");
      expect(runsWhileAgentWorks).toBe(1);
      expect(runs(world, sandbox, "test-runs.log")).toBe(2);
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
      expect(runs(world, sandbox, "test-runs.log")).toBe(1);
      expect(runs(world, sandbox, "check-runs.log")).toBe(1);
      expect(step.outcome).toEqual(factoryChecks({ test: 3, check: 4 }));
    } finally {
      world.sb.cleanup();
    }
  });
});
