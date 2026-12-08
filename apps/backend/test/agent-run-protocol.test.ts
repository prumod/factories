/**
 * The agent run protocol (spec #282): each agent turn runs as a background command, recorded on the step, and the
 * Orchestrator waits for it by reading its status, so an OpenSandbox restart, a dropped call or an Orchestrator restart does
 * not lose it. The world is step-harness.ts: the real step handlers, the fake OpenSandbox (`LocalSandboxes`, reached through
 * the real client) and a fake Claude.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import type { AgentCommand } from "../src/db.js";
import { AgentSandbox } from "../src/sandbox-runner.js";
import { doTriage, execute } from "../src/steps.js";
import type { ServerRequest } from "./fakes/local-sandboxes.js";
import { writeIn } from "./fakes.js";
import { stepFor, TRIAGE_OK, world } from "./step-harness.js";

describe("each agent turn is a background command recorded on the step", () => {
  test("its entry is recorded before it starts and its id once known; its exit code comes from its status", async () => {
    const sandboxWorld = await world();
    const step = stepFor(sandboxWorld);
    const whileRunning: { commands: Array<AgentCommand>; staleResult: boolean } = { commands: [], staleResult: true };
    sandboxWorld.sb.agent = (call) => {
      whileRunning.commands = structuredClone(sandboxWorld.mem.steps.get(step.id)!.agent_commands);
      whileRunning.staleResult = existsSync(join(call.root, "workspace/.factory/result.json"));
      return 3;
    };
    // A result file from an earlier turn: the command itself removes it, the Orchestrator does not.
    sandboxWorld.sb.before.push((id, command) => {
      if (command.startsWith("unset ANTHROPIC_API_KEY;"))
        writeIn(sandboxWorld.sb.root(id), "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
    });

    const failure = await doTriage(sandboxWorld.ctx, sandboxWorld.run, step).catch((error: unknown) => error);

    const started = sandboxWorld.sb.commands.find((call) => call.command.startsWith("unset ANTHROPIC_API_KEY;"))!;
    expect(String(failure)).toContain("triage: no result file (claude exit 3;");
    expect(whileRunning).toEqual({ commands: [{ id: null, turn: 1, relaunch: 0 }], staleResult: false });
    expect(sandboxWorld.mem.steps.get(step.id)!.agent_commands).toEqual([{ id: "cmd-1", turn: 1, relaunch: 0 }]);
    expect(started.opts.cwd).toBe("/workspace/repo");
    expect(started.command).toContain(" && exec claude -p ");
  });
});

describe("a turn whose command fails before Claude starts", () => {
  test("does not collect the result an earlier turn left: the step fails and the agent never runs", async () => {
    const sandboxWorld = await world();
    sandboxWorld.sb.before.push((id, command) => {
      if (!command.startsWith("unset ANTHROPIC_API_KEY;")) return undefined;
      writeIn(sandboxWorld.sb.root(id), "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
      return { exitCode: 1, stdout: "", stderr: "" };
    });

    const outcome = await doTriage(sandboxWorld.ctx, sandboxWorld.run, stepFor(sandboxWorld)).catch(
      (error: unknown) => error,
    );

    expect(String(outcome)).toContain("triage: the agent's turn exited 1");
    expect(sandboxWorld.agentCalls).toHaveLength(0);
  });
});

describe("a step waits for its agent by reading its status", () => {
  test("the agent ends between two reads: the step finishes with its result as the same step and try", async () => {
    const sandboxWorld = await world();
    const turn = sandboxWorld.sb.holdNextTurn();
    sandboxWorld.clock.sleep = async (ms) => {
      sandboxWorld.clock.slept.push(ms);
      sandboxWorld.clock.t += ms;
      await turn.finish();
    };
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(
      [...sandboxWorld.mem.steps.values()].map((row) => ({ id: row.id, try: row.try, status: row.status })),
    ).toEqual([{ id: step.id, try: 1, status: "succeeded" }]);
    expect(sandboxWorld.mem.steps.get(step.id)!.outcome).toEqual(TRIAGE_OK);
    expect(sandboxWorld.agentCalls).toHaveLength(1);
    expect(sandboxWorld.sb.created).toHaveLength(1);
    expect(sandboxWorld.clock.slept).toEqual([5000]);
  });

  test("a non-zero exit code read from the status fails the step", async () => {
    const sandboxWorld = await world();
    sandboxWorld.sb.agent = () => 1;
    const turn = sandboxWorld.sb.holdNextTurn();
    sandboxWorld.clock.sleep = async (ms) => {
      sandboxWorld.clock.t += ms;
      await turn.finish();
    };
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({ status: "failed" });
    expect(sandboxWorld.mem.steps.get(step.id)!.error).toContain("triage: no result file (claude exit 1;");
  });

  test("an agent that dies in a step no Orchestrator restart re-attached fails the step: it is not relaunched", async () => {
    const sandboxWorld = await world();
    const turn = sandboxWorld.sb.holdNextTurn();
    sandboxWorld.clock.sleep = async (ms) => {
      sandboxWorld.clock.t += ms;
      await turn.die();
    };
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({
      status: "failed",
      error: "triage: the agent's turn ended without an exit code",
    });
    expect(sandboxWorld.sb.commands.filter((call) => call.command.includes(" -p --continue "))).toEqual([]);
  });

  test("reading stops when the step's time is spent, and the step fails", async () => {
    const sandboxWorld = await world();
    sandboxWorld.sb.holdNextTurn(); // the agent never finishes
    const step = stepFor(sandboxWorld);
    const limitS = sandboxWorld.ctx.cfg.timeoutS("triage");

    await execute(sandboxWorld.ctx, step.id);

    const waitedS = sandboxWorld.clock.slept.reduce((sum, ms) => sum + ms, 0) / 1000;
    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({
      status: "failed",
      error: "triage: timed out waiting for the agent",
    });
    expect(waitedS).toBeGreaterThanOrEqual(limitS);
    expect(waitedS).toBeLessThan(limitS + 60);
    expect(sandboxWorld.sb.deleted).toEqual(["sb-1"]); // the sandbox goes with the failed step, and the agent with it
  });

  test("a status read the server cannot take backs off instead of failing the step", async () => {
    const sandboxWorld = await world();
    const turn = sandboxWorld.sb.holdNextTurn();
    let unreachableReads = 0;
    // An OpenSandbox server that restarts refuses the connection.
    sandboxWorld.sb.faultHooks.push(({ kind }) => {
      if (kind === "status" && ++unreachableReads <= 3) return { unreachable: true };
    });
    sandboxWorld.clock.sleep = async (ms) => {
      sandboxWorld.clock.slept.push(ms);
      sandboxWorld.clock.t += ms;
      if (unreachableReads >= 3) await turn.finish();
    };
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({ status: "succeeded", try: 1 });
    expect(sandboxWorld.clock.slept).toEqual([10_000, 20_000, 40_000]); // doubles after each transport error
  });

  test("a status read that finds its sandbox gone (HTTP 404) stops at once and fails the step", async () => {
    const sandboxWorld = await world();
    const turn = sandboxWorld.sb.holdNextTurn(); // the agent never finishes
    let started = false;
    void turn.started.then(() => {
      started = true;
    });
    sandboxWorld.sb.faultHooks.push(({ kind }) => {
      if (started && kind === "endpoint") return { status: 404, body: "no sandbox" };
    });
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({ status: "failed" });
    expect(sandboxWorld.mem.steps.get(step.id)!.error).toContain("execd endpoint for sb-1: HTTP 404");
    expect(sandboxWorld.clock.slept).toEqual([]);
  });

  test("a start whose sandbox cannot be reached is not waited for: the command was never sent", async () => {
    const sandboxWorld = await world();
    const requests: Array<ServerRequest> = [];
    sandboxWorld.sb.faultHooks.push((request) => {
      requests.push(request);
      if (request.kind === "endpoint" && request.command.startsWith("unset ANTHROPIC_API_KEY;"))
        return { unreachable: true };
    });
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({ status: "failed" });
    expect(sandboxWorld.mem.steps.get(step.id)!.error).toContain("unreachable");
    expect(sandboxWorld.clock.slept).toEqual([]);
    expect(requests.filter((request) => request.kind === "status")).toEqual([]);
    expect(sandboxWorld.agentCalls).toHaveLength(0);
  });

  test("a start whose call drops before the id fails the step, and its entry stays with no id", async () => {
    const sandboxWorld = await world();
    sandboxWorld.sb.holdNextTurn(); // the agent started; no one knows its id
    sandboxWorld.sb.faultHooks.push(({ kind, command }) => {
      if (kind === "command" && command.startsWith("unset ANTHROPIC_API_KEY;")) return { drop: true };
    });
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({
      status: "failed",
      error: "triage: the agent's start call dropped before its command id was known",
      agent_commands: [{ id: null, turn: 1, relaunch: 0 }],
    });
    expect(sandboxWorld.sb.deleted).toEqual(["sb-1"]); // the sandbox goes, and the agent no one can read with it
  });

  test("each status read asks for no more time than the step has left, or the 10 s a last read gets; no sleep is negative", async () => {
    const sandboxWorld = await world();
    sandboxWorld.sb.holdNextTurn(); // the agent never finishes
    const step = stepFor(sandboxWorld);
    const limitS = sandboxWorld.ctx.cfg.timeoutS("triage");
    const startMs = sandboxWorld.clock.t;
    const reads: Array<{ leftS: number; abortS?: number }> = [];
    const status = sandboxWorld.sb.commandStatus.bind(sandboxWorld.sb);
    sandboxWorld.sb.commandStatus = (id, commandId, abortS) => {
      reads.push({ leftS: limitS - (sandboxWorld.clock.t - startMs) / 1000, abortS });
      return status(id, commandId, abortS);
    };

    await execute(sandboxWorld.ctx, step.id);

    expect(reads.length).toBeGreaterThan(1);
    expect(reads.filter((read) => (read.abortS ?? Infinity) > Math.max(read.leftS, 10))).toEqual([]);
    expect(reads.at(-1)!.leftS).toBeLessThanOrEqual(0); // the spent time still allows one read
    expect(sandboxWorld.clock.slept.filter((ms) => ms < 0)).toEqual([]);
  });
});

/**
 * A call's time bounds come from the step's time left, which is any number of milliseconds: 32.041 s into the step,
 * 867.959 s are left, and 867.959 * 1000 is not a whole number in floating point.
 */
describe("a call made at any millisecond of the step's time", () => {
  const INTO_STEP_MS = 32_041;

  test("a start is sent, and its agent runs", async () => {
    const sandboxWorld = await world();
    const sb = await AgentSandbox.enter(sandboxWorld.ctx, sandboxWorld.run, stepFor(sandboxWorld));
    sandboxWorld.clock.t += INTO_STEP_MS;

    const outcome = await sb.claude("triage the issue");

    expect(outcome).toEqual({ kind: "result", result: TRIAGE_OK });
    expect(sandboxWorld.agentCalls).toHaveLength(1);
    expect(sandboxWorld.clock.slept).toEqual([]); // the first read found the agent done
  });

  test("a status read reads the agent's exit at its first read after the agent ends", async () => {
    const sandboxWorld = await world();
    const turn = sandboxWorld.sb.holdNextTurn();
    sandboxWorld.sb.before.push((_id, command) => {
      // The start is sent with the step's whole time; its reads come 32.041 s into the step.
      if (command.startsWith("unset ANTHROPIC_API_KEY;")) sandboxWorld.clock.t += INTO_STEP_MS;
    });
    sandboxWorld.clock.sleep = async (ms) => {
      sandboxWorld.clock.slept.push(ms);
      sandboxWorld.clock.t += ms;
      await turn.finish();
    };
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({ status: "succeeded", outcome: TRIAGE_OK });
    expect(sandboxWorld.clock.slept).toEqual([5000]); // one read before the agent ended, one after
  });
});

describe("a sandbox an Orchestrator restart re-attached", () => {
  test("collects the step's latest command, and its next turn is a new command", async () => {
    const sandboxWorld = await world();
    const step = stepFor(sandboxWorld);
    // The Orchestrator that died ran one turn to its end in the sandbox.
    const before = await AgentSandbox.enter(sandboxWorld.ctx, sandboxWorld.run, step);
    await before.claude("triage the issue");
    sandboxWorld.results.triage = () => ({ ...TRIAGE_OK, summary: "second turn" });

    const reattached = await AgentSandbox.enter(sandboxWorld.ctx, sandboxWorld.run, step, {
      reattach: { sandbox: before.sid, restored: false },
    });
    const collected = await reattached.claude("triage the issue");
    const next = await reattached.claude("go on", { round: 2 });

    expect(collected).toEqual({ kind: "result", result: TRIAGE_OK });
    expect(next).toEqual({ kind: "result", result: { ...TRIAGE_OK, summary: "second turn" } });
    expect(sandboxWorld.agentCalls).toHaveLength(2); // the collected turn was not started again
    expect(sandboxWorld.mem.steps.get(step.id)!.agent_commands).toEqual([
      { id: "cmd-1", turn: 1, relaunch: 0 },
      { id: "cmd-2", turn: 2, relaunch: 0 },
    ]);
  });
});
