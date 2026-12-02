import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { tmp } from "./fakes.js";
import { agentRunning } from "./fakes/durable-sandboxes.js";

/** A state folder with one sandbox whose one turn has a pid file holding `pid`. */
function sandboxWithTurn(pid: string, { deleted = false }: { deleted?: boolean } = {}): string {
  const stateDir = tmp("durable-sandboxes-");
  const sandbox = join(stateDir, "sb-1");
  const turn = join(sandbox, "root", "workspace", ".factory", "turns", "step-1");
  mkdirSync(turn, { recursive: true });
  writeFileSync(join(turn, "1.pid"), pid);
  if (deleted) writeFileSync(join(sandbox, "deleted"), "");
  return stateDir;
}

describe("agentRunning", () => {
  test("a turn whose pid file names a live process is running", () => {
    expect(agentRunning(sandboxWithTurn(String(process.pid)))).toBe(true);
  });

  test("an empty pid file is not a running turn", () => {
    expect(agentRunning(sandboxWithTurn(""))).toBe(false);
  });

  test("pid 0 is not a running turn: kill(0) would probe the test runner's own process group", () => {
    expect(agentRunning(sandboxWithTurn("0"))).toBe(false);
  });

  test("a deleted sandbox's turn is not running, even while its process lives", () => {
    expect(agentRunning(sandboxWithTurn(String(process.pid), { deleted: true }))).toBe(false);
  });
});
