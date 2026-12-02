/**
 * The Claude Code runner (src/claude.ts). The first cases port tests/test_claude_runner.py 1:1;
 * the rest cover shell quoting and the sandbox environment.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import * as claude from "../src/claude.js";

const TURN = claude.turnFiles("step-1", 2);

describe("tests/test_claude_runner.py", () => {
  test("command runs headless with model and no api key", () => {
    const cmd = claude.command("do it", "claude-sonnet-5-5", TURN);
    expect(cmd.startsWith("unset ANTHROPIC_API_KEY;")).toBe(true);
    expect(cmd).toContain("--model claude-sonnet-5-5");
    expect(cmd).toContain("--output-format stream-json");
    expect(cmd).not.toContain("--bare");
  });

  test("env carries only the oauth token", () => {
    const e = claude.env("value");
    expect(e.CLAUDE_CODE_OAUTH_TOKEN).toBe("value");
    expect(e).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  test("with a gateway, env carries its url and key and no subscription token", () => {
    const e = claude.env("value", { url: "http://172.17.0.1:8317", token: "gateway-key" });
    expect(e.ANTHROPIC_BASE_URL).toBe("http://172.17.0.1:8317");
    expect(e.ANTHROPIC_AUTH_TOKEN).toBe("gateway-key");
    expect(e).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(e).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  test("without a gateway, env has no gateway variables", () => {
    const e = claude.env("value");
    expect(e).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(e).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
  });

  test("prompt is the step's rendered prompt, then the step contract", () => {
    const p = claude.prompt("# Foreman\nScope the issue.\n\n## Automation\nA label was added.", "triage");
    expect(p.startsWith("# Foreman\nScope the issue.\n\n## Automation\nA label was added.\n\n---")).toBe(true);
    expect(p).toContain("/workspace/schemas/triage.result.schema.json");
    expect(p.endsWith("by the FACTORY_RESULT_FILE environment variable.")).toBe(true);
  });
});

describe("command", () => {
  test("the exact command: a session that writes the pid file, removes the old result, runs Claude, writes the exit code last", () => {
    const session =
      "echo $$ > /workspace/.factory/turns/step-1/2.pid.tmp && " +
      "mv /workspace/.factory/turns/step-1/2.pid.tmp /workspace/.factory/turns/step-1/2.pid && " +
      "rm -f /workspace/.factory/result.json && cd /workspace/repo && " +
      "claude -p hi --model m --output-format stream-json --verbose " +
      "--permission-mode bypassPermissions --max-turns 5 > /workspace/.factory/transcript.jsonl 2> /workspace/.factory/claude-stderr.txt; " +
      "code=$?; echo $code > /workspace/.factory/turns/step-1/2.exit.tmp && " +
      "mv /workspace/.factory/turns/step-1/2.exit.tmp /workspace/.factory/turns/step-1/2.exit; exit $code";
    expect(claude.command("hi", "m", TURN, 5)).toBe(
      "unset ANTHROPIC_API_KEY; mkdir -p /workspace/.factory/turns/step-1 && " +
        `if setsid -w true 2>/dev/null; then setsid -w sh -c '${session}'; else sh -c '${session}'; fi`,
    );
    expect(claude.command("hi", "m", TURN)).toContain("--max-turns 80");
  });

  test("an agent's effort is passed as --effort; without one Claude Code uses its default", () => {
    expect(claude.command("hi", "m", TURN, 5, "low")).toContain(" --model m --effort low ");
    expect(claude.command("hi", "m", TURN, 5)).not.toContain("--effort");
  });

  test("resume continues the sandbox's last session with --continue", () => {
    expect(claude.command("hi", "m", TURN, 5, undefined, true)).toContain(" && claude -p --continue hi --model m ");
    expect(claude.command("hi", "m", TURN, 5)).not.toContain("--continue");
  });

  test("a relaunch records its number first, before the pid file", () => {
    const cmd = claude.command("hi", "m", TURN, 5, undefined, true, { stepId: "step-1", number: 2 });
    expect(cmd).toContain(
      "mkdir -p /workspace/.factory/turns/step-1 && : > /workspace/.factory/turns/step-1/relaunch-2 && " +
        "if setsid -w true 2>/dev/null; then setsid -w sh -c 'echo $$ > ",
    );
    expect(claude.command("hi", "m", TURN, 5)).not.toContain("relaunch-");
  });

  test("shell quoting matches shlex.quote and survives the shell", () => {
    expect(claude.shellQuote("")).toBe("''");
    expect(claude.shellQuote("a-b_c.d/e:f,g@h%i+j=k")).toBe("a-b_c.d/e:f,g@h%i+j=k");
    expect(claude.shellQuote("it's $HOME `x`")).toBe(`'it'"'"'s $HOME \`x\`'`);
    expect(claude.shellQuote("é")).toBe("'é'");
    const tricky = 'line1\nit\'s "quoted" $(rm -rf /) `x` \\ ; | & *';
    const r = spawnSync("sh", ["-c", `printf %s ${claude.shellQuote(tricky)}`], { encoding: "utf8" });
    expect(r.stdout).toBe(tricky);
  });

  test("the prompt has no surrounding whitespace", () => {
    const p = claude.prompt("  body  ", "plan");
    expect(p.startsWith("body")).toBe(true);
    expect(p.endsWith("by the FACTORY_RESULT_FILE environment variable.")).toBe(true);
    expect(p).toContain("/home/agent/.claude/skills/");
    expect(p).toContain("/workspace/schemas/plan.result.schema.json");
  });
});

describe("stopTurnCommand", () => {
  /**
   * Runs the stop command for turn 2 against a sandbox root whose pid file holds `pidText` (null: no pid file). `kill` is
   * replaced by a function that records its arguments and signals nothing: `kill` is a shell builtin, so a PATH entry would
   * not shadow it, and a real `kill -KILL -0` or `-1` would signal this test's own processes.
   */
  function runStop(pidText: string | null): { exitCode: number; signals: string } {
    const root = mkdtempSync(join(tmpdir(), "stop-turn-"));
    try {
      const log = join(root, "signals.log");
      const turns = join(root, ".factory/turns/step-1");
      mkdirSync(turns, { recursive: true });
      if (pidText !== null) writeFileSync(join(turns, "2.pid"), pidText);
      const recorder = `kill() { echo "$@" >> ${claude.shellQuote(log)}; return 1; }`;
      const command = `${recorder}; ${claude.stopTurnCommand("step-1", 2).replaceAll("/workspace", root)}`;
      const r = spawnSync("sh", ["-c", command], { encoding: "utf8" });
      const signals = existsSync(log) ? readFileSync(log, "utf8") : "";
      return { exitCode: r.status ?? -1, signals };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("a turn with no pid file has no process group: it stops at once, signalling nothing", () => {
    expect(runStop(null)).toEqual({ exitCode: 0, signals: "" });
  });

  test.each(["0", "1", "-5", "junk", ""])(
    "a pid file that holds %j names no process group: the stop is refused and nothing is signalled",
    (pidText) => {
      expect(runStop(pidText)).toEqual({ exitCode: 1, signals: "" });
    },
  );
});

describe("env", () => {
  test("only the OAuth token, the result file and quiet-mode switches", () => {
    expect(claude.env("t")).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "t",
      FACTORY_RESULT_FILE: claude.RESULT_FILE,
      HOME: "/home/agent",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CI: "1",
    });
    expect(JSON.stringify(claude.env("t"))).not.toMatch(/GITHUB|ANTHROPIC_API_KEY/);
  });
});

describe("what a step's turn files say", () => {
  /** The turn files of step `step-1` in a scratch folder that stands in for the sandbox's /workspace, run through a real shell. */
  function stateOf(files: Record<string, string>): ReturnType<typeof claude.parseTurnState> {
    const root = mkdtempSync(join(tmpdir(), "factory-turns-"));
    try {
      const dir = join(root, "workspace/.factory/turns/step-1");
      mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      const ran = spawnSync(
        "sh",
        ["-c", claude.turnStateCommand("step-1").replaceAll("/workspace", `${root}/workspace`)],
        {
          encoding: "utf8",
        },
      );
      expect(ran.status).toBe(0);
      return claude.parseTurnState(ran.stdout);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  /** The pid of a process that has ended. */
  async function deadPid(): Promise<number> {
    const child = spawn("true");
    await new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });
    return child.pid!;
  }

  test("no files: turn 0", () => {
    expect(stateOf({})).toEqual({ turn: 0, exit: null, alive: null, relaunches: 0 });
  });

  test("a pid file with no exit code: the turn runs while its process is alive", () => {
    expect(stateOf({ "1.pid": `${process.pid}\n` })).toEqual({ turn: 1, exit: null, alive: true, relaunches: 0 });
  });

  test("a pid file with no exit code and a process that is gone: not alive", async () => {
    expect(stateOf({ "1.pid": `${await deadPid()}\n` })).toEqual({ turn: 1, exit: null, alive: false, relaunches: 0 });
  });

  test("an exit code wins over the pid, and the latest turn is the highest number", async () => {
    const files = { "1.pid": "1\n", "1.exit": "0\n", "2.pid": `${await deadPid()}\n`, "2.exit": "3\n" };
    expect(stateOf(files)).toEqual({ turn: 2, exit: 3, alive: null, relaunches: 0 });
  });

  test("a file still being written (.tmp) is not a turn, and relaunches are counted", async () => {
    const files = { "1.pid": `${process.pid}\n`, "2.pid.tmp": "99\n", "relaunch-1": "", "relaunch-2": "" };
    expect(stateOf(files)).toEqual({ turn: 1, exit: null, alive: true, relaunches: 2 });
  });

  test("output that is not a turn state is not parsed", () => {
    expect(claude.parseTurnState("sh: kill: not found\n")).toBeNull();
  });
});
