import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { tmp } from "./fakes.js";
import { agentRunning } from "./fakes/durable-sandboxes.js";

/** A state folder with one sandbox whose one background command's shell is `pid`, with its exit code once it ended. */
function sandboxWithTurn(
  pid: string,
  { deleted = false, exitCode }: { deleted?: boolean; exitCode?: number } = {},
): string {
  const stateDir = tmp("durable-sandboxes-");
  const sandbox = join(stateDir, "sb-1");
  const commands = join(sandbox, "commands");
  mkdirSync(commands, { recursive: true });
  writeFileSync(join(commands, "cmd-1.pid"), pid);
  if (exitCode !== undefined) writeFileSync(join(commands, "cmd-1.exit"), `${exitCode}\n`);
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

  test("a turn that wrote its exit code is not running, even while a process has its pid", () => {
    expect(agentRunning(sandboxWithTurn(String(process.pid), { exitCode: 0 }))).toBe(false);
  });

  test("a deleted sandbox's turn is not running, even while its process lives", () => {
    expect(agentRunning(sandboxWithTurn(String(process.pid), { deleted: true }))).toBe(false);
  });
});
