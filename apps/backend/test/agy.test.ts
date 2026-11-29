import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import * as agy from "../src/agy.js";
import { doTriage, StepFailure } from "../src/steps.js";
import { tmp, writeIn } from "./fakes.js";
import { stepFor, TRIAGE_OK, world } from "./step-harness.js";

describe("agy runner", () => {
  it("builds a headless stream-json command with model, effort, and optional --continue", () => {
    const first = agy.command("hello world", "gemini-4-neon-medium", "high", false);
    expect(first).toContain("cd /workspace/repo && agy -p 'hello world'");
    expect(first).toContain("--model gemini-4-neon-medium");
    expect(first).toContain("--effort high");
    expect(first).toContain("--output-format stream-json");
    expect(first).toContain("--dangerously-skip-permissions");
    expect(first).not.toContain("--continue");
    expect(first).toContain(`> ${agy.TRANSCRIPT_FILE} 2> ${agy.STDERR_FILE}`);

    const resumed = agy.command("fix tests", "gemini-4-neon-medium", undefined, true);
    expect(resumed).toContain("agy -p --continue 'fix tests'");
    expect(resumed).not.toContain("--effort");
  });

  it("sets FACTORY_RESULT_FILE and HOME in env without leaking tokens", () => {
    const e = agy.env();
    expect(e.FACTORY_RESULT_FILE).toBe(agy.RESULT_FILE);
    expect(e.HOME).toBe("/home/agent");
    expect(e.CI).toBe("1");
  });

  describe("StepSandbox integration", () => {
    const savedAuth = process.env.FACTORY_AGY_AUTH_FILE;
    afterEach(() => {
      if (savedAuth === undefined) delete process.env.FACTORY_AGY_AUTH_FILE;
      else process.env.FACTORY_AGY_AUTH_FILE = savedAuth;
    });

    it("runs TRIAGE via agy, stages and cleans up the OAuth token, and records models_used", async () => {
      const authFile = join(tmp("agy-auth-"), "antigravity-oauth-token");
      writeFileSync(authFile, JSON.stringify({ token: "fake-token" }));
      process.env.FACTORY_AGY_AUTH_FILE = authFile;

      const w = await world("triage");
      const foreman = w.ctx.cfg.workers.get("foreman")!;
      const prevProvider = foreman.provider;
      const prevModel = foreman.model;
      foreman.provider = "agy";
      foreman.model = "gemini-4-neon-medium";

      try {
        let sawAuth = false;
        let capturedCmd = "";
        w.sb.agent = (call) => {
          capturedCmd = call.command;
          sawAuth = existsSync(join(call.root, "home/agent", agy.SANDBOX_AUTH_REL));
          writeIn(
            call.root,
            "workspace/.factory/transcript.jsonl",
            [
              JSON.stringify({ event: "init", init: { model: "gemini-4-neon-medium" } }),
              JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }),
            ].join("\n") + "\n",
          );
          writeIn(call.root, "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
          return 0;
        };

        const step = stepFor(w);
        const out = await doTriage(w.ctx, w.run, step);
        expect(out.decision).toBe("accept");
        expect(capturedCmd).toContain("agy -p ");
        expect(capturedCmd).toContain("--model gemini-4-neon-medium");
        expect(sawAuth).toBe(true);
        const savedStep = w.mem.steps.get(step.id)!;
        expect(savedStep.models_used).toEqual(["gemini-4-neon-medium"]);
        // Auth token cleanup command ran after agy
        expect(w.sb.commands.some((c) => c.command.includes(`rm -f ${agy.SANDBOX_AUTH_STAGE}`))).toBe(true);
      } finally {
        foreman.provider = prevProvider;
        foreman.model = prevModel;
      }
    });

    it("stores the provider that ran the step", async () => {
      const authFile = join(tmp("agy-auth-"), "antigravity-oauth-token");
      writeFileSync(authFile, JSON.stringify({ token: "fake-token" }));
      process.env.FACTORY_AGY_AUTH_FILE = authFile;
      const w = await world("triage");
      const foreman = w.ctx.cfg.workers.get("foreman")!;
      const prevProvider = foreman.provider;
      foreman.provider = "agy";
      try {
        w.sb.agent = (call) => writeIn(call.root, "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
        const step = stepFor(w);
        await doTriage(w.ctx, w.run, step);
        expect(w.mem.steps.get(step.id)!.provider).toBe("agy");
      } finally {
        foreman.provider = prevProvider;
      }
    });

    it("reports agy's error text when the step writes no result file", async () => {
      const authFile = join(tmp("agy-auth-"), "antigravity-oauth-token");
      writeFileSync(authFile, JSON.stringify({ token: "fake-token" }));
      process.env.FACTORY_AGY_AUTH_FILE = authFile;
      const w = await world("triage");
      const foreman = w.ctx.cfg.workers.get("foreman")!;
      const prevProvider = foreman.provider;
      foreman.provider = "agy";
      try {
        w.sb.agent = (call) => {
          writeIn(
            call.root,
            "workspace/.factory/transcript.jsonl",
            JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error: "quota exceeded" } }) +
              "\n",
          );
          return 3;
        };
        await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow(
          "no result file (agy exit 3; ERROR quota exceeded;",
        );
      } finally {
        foreman.provider = prevProvider;
      }
    });

    it("fails cleanly when FACTORY_AGY_AUTH_FILE is missing", async () => {
      process.env.FACTORY_AGY_AUTH_FILE = "/nonexistent/agy-token";
      const w = await world("triage");
      const foreman = w.ctx.cfg.workers.get("foreman")!;
      const prevProvider = foreman.provider;
      foreman.provider = "agy";
      try {
        await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow(StepFailure);
      } finally {
        foreman.provider = prevProvider;
      }
    });
  });
});
