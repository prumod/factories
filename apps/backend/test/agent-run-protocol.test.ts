/**
 * The agent run protocol (spec #282, ticket #284): each agent turn leaves its outcome in the sandbox, so a call that
 * drops mid-run does not lose it. The world is step-harness.ts: the real step handlers, the fake OpenSandbox
 * (`LocalSandboxes`, which runs the turn's shell wrapper for real) and a fake Claude.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { doTriage } from "../src/steps.js";
import { walkFiles, writeIn } from "./fakes.js";
import { stepFor, TRIAGE_OK, world } from "./step-harness.js";

/** The files a sandbox holds under its turn folder, by extension. */
function turnFiles(root: string, extension: "pid" | "exit"): Array<string> {
  const folder = join(root, "workspace/.factory/turns");
  return existsSync(folder) ? walkFiles(folder).filter((file) => file.endsWith(`.${extension}`)) : [];
}

describe("each agent turn leaves its outcome in the sandbox", () => {
  test("a pid file exists while the agent runs, and the exit-code file written last holds the agent's exit code", async () => {
    const w = await world();
    const whileRunning: { pids: number; exits: number; staleResult: boolean } = {
      pids: -1,
      exits: -1,
      staleResult: true,
    };
    w.sb.agent = (call) => {
      whileRunning.pids = turnFiles(call.root, "pid").length;
      whileRunning.exits = turnFiles(call.root, "exit").length;
      whileRunning.staleResult = existsSync(join(call.root, "workspace/.factory/result.json"));
      return 3;
    };
    // A result file from an earlier turn: the turn itself removes it, the Orchestrator does not.
    w.sb.before.push((id, command) => {
      if (command.startsWith("unset ANTHROPIC_API_KEY;"))
        writeIn(w.sb.root(id), "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
    });

    await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow("triage: no result file (claude exit 3;");

    const root = w.sb.roots.get("sb-1")!;
    expect(whileRunning).toEqual({ pids: 1, exits: 0, staleResult: false });
    const [exitFile] = turnFiles(root, "exit");
    expect(turnFiles(root, "exit")).toHaveLength(1);
    expect(Number(readFileSync(exitFile!, "utf8"))).toBe(3);
    expect(Number(readFileSync(turnFiles(root, "pid")[0]!, "utf8"))).toBeGreaterThan(0);
  });
});
