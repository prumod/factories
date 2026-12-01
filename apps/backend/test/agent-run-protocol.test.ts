/**
 * The agent run protocol (spec #282, ticket #284): each agent turn leaves its outcome in the sandbox, so a call that
 * drops mid-run does not lose it. The world is step-harness.ts: the real step handlers, the fake OpenSandbox
 * (`LocalSandboxes`, which runs the turn's shell wrapper for real) and a fake Claude.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { SandboxTransportError } from "../src/opensandbox.js";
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

  test("a transport error while polling backs off instead of failing the step", async () => {
    const sandboxWorld = await world();
    const turn = sandboxWorld.sb.dropNextCall();
    let polls = 0;
    sandboxWorld.sb.before.push((_id, command) => {
      if (!command.startsWith("cat ")) return;
      if (++polls <= 3) throw new SandboxTransportError("server unreachable");
    });
    sandboxWorld.clock.sleep = async (ms) => {
      sandboxWorld.clock.slept.push(ms);
      sandboxWorld.clock.t += ms;
      if (polls >= 3) await turn.finish();
    };
    const step = stepFor(sandboxWorld);

    await execute(sandboxWorld.ctx, step.id);

    expect(sandboxWorld.mem.steps.get(step.id)).toMatchObject({ status: "succeeded", try: 1 });
    expect(sandboxWorld.clock.slept).toEqual([10_000, 20_000, 40_000]); // doubles after each transport error
  });
});
