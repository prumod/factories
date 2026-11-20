/**
 * The Claude Code runner (src/claude.ts). The first four cases port tests/test_claude_runner.py 1:1;
 * the rest cover shell quoting, transcript parsing edge cases and the sandbox environment.
 */
import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";

import * as claude from "../src/claude.js";

describe("tests/test_claude_runner.py", () => {
  test("command runs headless with model and no api key", () => {
    const cmd = claude.command("do it", "claude-sonnet-5-5");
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

  test("models used and final result", () => {
    const lines: unknown[] = [
      { type: "system", subtype: "init", model: "claude-opus-5-5" },
      { type: "assistant", message: { model: "claude-opus-5-5", content: [] } },
      "not json",
      { type: "result", is_error: false, modelUsage: { "claude-opus-5-5": {}, "claude-haiku-5-5": {} } },
    ];
    const transcript = lines.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");
    expect(claude.modelsUsed(transcript)).toEqual(["claude-haiku-5-5", "claude-opus-5-5"]);
    expect(claude.finalResult(transcript)!.is_error).toBe(false);
    expect(claude.finalResult("")).toBeNull();
  });

  test("prompt is the step's rendered prompt, then the step contract", () => {
    const p = claude.prompt("# Foreman\nScope the issue.\n\n## Automation\nA label was added.", "triage");
    expect(p.startsWith("# Foreman\nScope the issue.\n\n## Automation\nA label was added.\n\n---")).toBe(true);
    expect(p).toContain("/workspace/schemas/triage.result.schema.json");
    expect(p.endsWith("by the SUPERPLANE_RESULT_FILE environment variable.")).toBe(true);
  });
});

describe("command", () => {
  test("the exact command: workdir, flags in order, output files", () => {
    expect(claude.command("hi", "m", 5)).toBe(
      "unset ANTHROPIC_API_KEY; cd /workspace/repo && claude -p hi --model m --output-format stream-json --verbose " +
        "--permission-mode bypassPermissions --max-turns 5 > /workspace/.factory/transcript.jsonl 2> /workspace/.factory/claude-stderr.txt",
    );
    expect(claude.command("hi", "m")).toContain("--max-turns 80");
  });

  test("an agent's effort is passed as --effort; without one Claude Code uses its default", () => {
    expect(claude.command("hi", "m", 5, "low")).toContain(" --model m --effort low ");
    expect(claude.command("hi", "m", 5)).not.toContain("--effort");
  });

  test("resume continues the sandbox's last session with --continue", () => {
    expect(claude.command("hi", "m", 5, undefined, true)).toContain(" && claude -p --continue hi --model m ");
    expect(claude.command("hi", "m", 5)).not.toContain("--continue");
  });

  test("shell quoting matches shlex.quote and survives the shell", () => {
    expect(claude.shellQuote("")).toBe("''");
    expect(claude.shellQuote("a-b_c.d/e:f,g@h%i+j=k")).toBe("a-b_c.d/e:f,g@h%i+j=k");
    expect(claude.shellQuote("it's $HOME `x`")).toBe(`'it'"'"'s $HOME \`x\`'`);
    expect(claude.shellQuote("é")).toBe("'é'");
    const tricky = "line1\nit's \"quoted\" $(rm -rf /) `x` \\ ; | & *";
    const r = spawnSync("sh", ["-c", `printf %s ${claude.shellQuote(tricky)}`], { encoding: "utf-8" });
    expect(r.stdout).toBe(tricky);
  });

  test("the prompt has no surrounding whitespace", () => {
    const p = claude.prompt("  body  ", "plan");
    expect(p.startsWith("body")).toBe(true);
    expect(p.endsWith("by the SUPERPLANE_RESULT_FILE environment variable.")).toBe(true);
    expect(p).toContain("/home/agent/.claude/skills/plan/SKILL.md");
  });
});

describe("env", () => {
  test("only the OAuth token, the result file and quiet-mode switches", () => {
    expect(claude.env("t")).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "t",
      SUPERPLANE_RESULT_FILE: claude.RESULT_FILE,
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

describe("transcript parsing", () => {
  test("non-object JSON lines, CRLF and other line breaks are handled like Python", () => {
    const t = ['[1,2]', '"s"', "null", JSON.stringify({ type: "system", model: "a" }), JSON.stringify({ type: "result", n: 1 })].join("\r\n") +
      " " + JSON.stringify({ type: "result", n: 2 });
    expect(claude.modelsUsed(t)).toEqual(["a"]);
    expect(claude.finalResult(t)).toEqual({ type: "result", n: 2 });
  });

  test("models are de-duplicated and sorted by code point; empty names are ignored", () => {
    const t = [
      JSON.stringify({ type: "system", model: "b" }),
      JSON.stringify({ type: "system", model: "" }),
      JSON.stringify({ type: "assistant", message: null }),
      JSON.stringify({ type: "assistant", message: { model: "B" } }),
      JSON.stringify({ type: "result", modelUsage: null }),
      JSON.stringify({ type: "result", modelUsage: { b: {}, a: {} } }),
    ].join("\n");
    expect(claude.modelsUsed(t)).toEqual(["B", "a", "b"]);
  });

  test("splitLines follows str.splitlines", () => {
    expect(claude.splitLines("a\nb\r\nc\rd\x0be\x0cf\x1cg\x85h i\n")).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
    expect(claude.splitLines("")).toEqual([]);
    expect(claude.splitLines("\n\n")).toEqual(["", ""]);
  });
});
