/**
 * The agent run protocol (spec #282, ticket #284): each agent turn leaves its outcome in the sandbox, so a call that
 * drops mid-run does not lose it. The world is step-harness.ts: the real step handlers, the fake OpenSandbox
 * (`LocalSandboxes`, which runs the turn's shell wrapper for real) and a fake Claude.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { AgentSandbox } from "../src/sandbox-runner.js";
import { doTriage, execute } from "../src/steps.js";
import { walkFiles, writeIn } from "./fakes.js";
import { stepFor, TRIAGE_OK, world } from "./step-harness.js";

/** The files a sandbox holds under its turn folder, by extension. */
function turnFiles(root: string, extension: "pid" | "exit"): Array<string> {
  const folder = join(root, "workspace/.factory/turns");
  return existsSync(folder) ? walkFiles(folder).filter((file) => file.endsWith(`.${extension}`)) : [];
}

describe("each agent turn leaves its outcome in the sandbox", () => {
  test("a pid file exists while the agent runs, and the exit-code file written last holds the agent's exit code", async () => {
    const sandboxWorld = await world();
    const whileRunning: { pids: number; exits: number; staleResult: boolean } = {
      pids: -1,
      exits: -1,
      staleResult: true,
    };
    sandboxWorld.sb.agent = (call) => {
      whileRunning.pids = turnFiles(call.root, "pid").length;
      whileRunning.exits = turnFiles(call.root, "exit").length;
      whileRunning.staleResult = existsSync(join(call.root, "workspace/.factory/result.json"));
      return 3;
    };
    // A result file from an earlier turn: the turn itself removes it, the Orchestrator does not.
    sandboxWorld.sb.before.push((id, command) => {
      if (command.startsWith("unset ANTHROPIC_API_KEY;"))
        writeIn(sandboxWorld.sb.root(id), "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
    });

    const failure = await doTriage(sandboxWorld.ctx, sandboxWorld.run, stepFor(sandboxWorld)).catch(
      (error: unknown) => error,
    );

    const root = sandboxWorld.sb.roots.get("sb-1")!;
    const exitFiles = turnFiles(root, "exit");
    const pidFiles = turnFiles(root, "pid");
    expect(String(failure)).toContain("triage: no result file (claude exit 3;");
    expect(whileRunning).toEqual({ pids: 1, exits: 0, staleResult: false });
    expect(exitFiles).toHaveLength(1);
    expect(Number(readFileSync(exitFiles[0]!, "utf8"))).toBe(3);
    expect(Number(readFileSync(pidFiles[0]!, "utf8"))).toBeGreaterThan(0);
  });
});

describe("a turn whose setup fails", () => {
  test("does not collect the result an earlier turn left: the step fails and the agent never runs", async () => {
    const sandboxWorld = await world();
    sandboxWorld.sb.before.push((id, command) => {
      if (!command.startsWith("unset ANTHROPIC_API_KEY;")) return;
      writeIn(sandboxWorld.sb.root(id), "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
      // The turn's folder cannot be created, so the turn's shell fails before it starts claude.
      writeIn(sandboxWorld.sb.root(id), "workspace/.factory/turns", "not a folder");
    });

    const outcome = await doTriage(sandboxWorld.ctx, sandboxWorld.run, stepFor(sandboxWorld)).catch(
      (error: unknown) => error,
    );

    expect(String(outcome)).toContain("triage: the agent's turn exited 1");
    expect(sandboxWorld.agentCalls).toHaveLength(0);
  });
});

describe("a call that drops mid-run", () => {
  test("waits for the agent: the step finishes with its result as the same step and try, with no failure", async () => {
    const sandboxWorld = await world();
    const turn = sandboxWorld.sb.dropNextCall();
    // The agent ends while the Orchestrator waits between two polls.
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
    expect(sandboxWorld.agentCalls).toHaveLength(1); // the agent was not launched again
    expect(sandboxWorld.sb.created).toHaveLength(1);
    expect(sandboxWorld.clock.slept).toEqual([5000]);
  });

  test("a non-zero agent exit after the drop fails the step as it does without a drop", async () => {
    const sandboxWorld = await world();
    sandboxWorld.sb.agent = () => 1;
    const turn = sandboxWorld.sb.dropNextCall();
    sandboxWorld.clock.sleep = async (ms) => {
      sandboxWorld.clock.t += ms;
      await turn.finish();
    };
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({ status: "failed" });
    expect(sandboxWorld.mem.steps.get(step.id)!.error).toContain("triage: no result file (claude exit 1;");
  });

  test("polling stops when the step's time is spent, and the step fails", async () => {
    const sandboxWorld = await world();
    sandboxWorld.sb.dropNextCall(); // the agent never finishes
    const step = stepFor(sandboxWorld);
    const limitS = sandboxWorld.ctx.cfg.timeoutS("triage");

    await execute(sandboxWorld.ctx, step.id);

    const waitedS = sandboxWorld.clock.slept.reduce((sum, ms) => sum + ms, 0) / 1000;
    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({
      status: "failed",
      error: "triage: timed out waiting for the agent after its call dropped",
    });
    expect(waitedS).toBeGreaterThanOrEqual(limitS);
    expect(waitedS).toBeLessThan(limitS + 60);
    expect(sandboxWorld.sb.deleted).toEqual(["sb-1"]); // the sandbox goes with the failed step, and the agent with it
  });

  test("a poll whose server is unreachable backs off instead of failing the step", async () => {
    const sandboxWorld = await world();
    const turn = sandboxWorld.sb.dropNextCall();
    let unreachablePolls = 0;
    // The fault hits the execd endpoint lookup of a poll, inside the real OpenSandbox.run, as an OpenSandbox server does while it restarts.
    sandboxWorld.sb.faultHooks.push(({ kind, command }) => {
      if (kind === "endpoint" && command.startsWith("cat ") && ++unreachablePolls <= 3) return { unreachable: true };
    });
    sandboxWorld.clock.sleep = async (ms) => {
      sandboxWorld.clock.slept.push(ms);
      sandboxWorld.clock.t += ms;
      if (unreachablePolls >= 3) await turn.finish();
    };
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({ status: "succeeded", try: 1 });
    expect(sandboxWorld.clock.slept).toEqual([10_000, 20_000, 40_000]); // doubles after each transport error
  });

  test("a poll that finds its sandbox gone (HTTP 404) stops polling at once and fails the step", async () => {
    const sandboxWorld = await world();
    sandboxWorld.sb.dropNextCall(); // the agent never finishes
    sandboxWorld.sb.faultHooks.push(({ kind, command }) => {
      if (kind === "endpoint" && command.startsWith("cat ")) return { status: 404, body: "no sandbox" };
    });
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({ status: "failed" });
    expect(sandboxWorld.mem.steps.get(step.id)!.error).toContain("execd endpoint for sb-1: HTTP 404");
    expect(sandboxWorld.clock.slept).toEqual([]); // no poll waited for the agent
  });

  test("a launch whose sandbox cannot be reached is not polled: the command was never sent", async () => {
    const sandboxWorld = await world();
    sandboxWorld.sb.faultHooks.push(({ kind, command }) => {
      if (kind === "endpoint" && command.startsWith("unset ANTHROPIC_API_KEY;")) return { unreachable: true };
    });
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({ status: "failed" });
    expect(sandboxWorld.mem.steps.get(step.id)!.error).toContain("unreachable");
    expect(sandboxWorld.clock.slept).toEqual([]);
    expect(sandboxWorld.sb.commands.filter((call) => call.command.startsWith("cat "))).toEqual([]);
    expect(sandboxWorld.agentCalls).toHaveLength(0);
  });

  test("each poll asks for no more time than the step has left, and no sleep is negative", async () => {
    const sandboxWorld = await world();
    sandboxWorld.sb.dropNextCall(); // the agent never finishes
    const step = stepFor(sandboxWorld);
    const limitS = sandboxWorld.ctx.cfg.timeoutS("triage");
    const startMs = sandboxWorld.clock.t;
    const polls: Array<{ leftS: number; timeoutS?: number; abortS?: number }> = [];
    sandboxWorld.sb.before.push((_id, command) => {
      if (!command.startsWith("cat ")) return;
      const sent = sandboxWorld.sb.commands.at(-1)!.opts;
      polls.push({
        leftS: limitS - (sandboxWorld.clock.t - startMs) / 1000,
        timeoutS: sent.timeoutS,
        abortS: sent.abortS,
      });
    });

    await execute(sandboxWorld.ctx, step.id);

    const overdrawn = polls.filter(
      (poll) => (poll.timeoutS ?? Infinity) > poll.leftS || (poll.abortS ?? Infinity) > poll.leftS,
    );
    expect(polls.length).toBeGreaterThan(1);
    expect(overdrawn).toEqual([]);
    expect(sandboxWorld.clock.slept.filter((ms) => ms < 0)).toEqual([]);
  });
});

/**
 * A call's time bounds come from the step's time left, which is any number of milliseconds: 32.041 s into the step,
 * 867.959 s are left, and 867.959 * 1000 is not a whole number in floating point.
 */
describe("a call made at any millisecond of the step's time", () => {
  const INTO_STEP_MS = 32_041;

  test("a launch is sent, and its agent runs", async () => {
    const sandboxWorld = await world();
    const sb = await AgentSandbox.enter(sandboxWorld.ctx, sandboxWorld.run, stepFor(sandboxWorld));
    sandboxWorld.clock.t += INTO_STEP_MS;

    const outcome = await sb.claude("triage the issue");

    expect(outcome).toEqual({ kind: "result", result: TRIAGE_OK });
    expect(sandboxWorld.agentCalls).toHaveLength(1);
    expect(sandboxWorld.clock.slept).toEqual([]); // nothing waited for an exit file
  });

  test("a wait after a dropped call reads the agent's exit at its first poll after the agent ends", async () => {
    const sandboxWorld = await world();
    const turn = sandboxWorld.sb.dropNextCall();
    sandboxWorld.sb.before.push((_id, command) => {
      // The launch is sent with the step's whole time; its polls come 32.041 s into the step.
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
    expect(sandboxWorld.clock.slept).toEqual([5000]); // one poll before the agent ended, one after
  });
});

describe("a sandbox an Orchestrator restart re-attached", () => {
  test("its next turn after the collected one is new: a dropped call waits for that turn, not the earlier turn's exit code", async () => {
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
    const turn = sandboxWorld.sb.dropNextCall();
    sandboxWorld.clock.sleep = async (ms) => {
      sandboxWorld.clock.slept.push(ms);
      sandboxWorld.clock.t += ms;
      await turn.finish();
    };
    const next = await reattached.claude("go on", { round: 2 });

    expect(collected).toEqual({ kind: "result", result: TRIAGE_OK });
    expect(next).toEqual({ kind: "result", result: { ...TRIAGE_OK, summary: "second turn" } });
    expect(sandboxWorld.agentCalls).toHaveLength(2); // the collected turn was not launched again
    expect(sandboxWorld.clock.slept).toEqual([5000]); // it waited for the new turn's agent
  });
});
