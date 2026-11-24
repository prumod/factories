/** AgentSandbox's creation fences and its provider credentials (src/sandbox-runner.ts). The world they run in is in step-harness.ts. */
import { describe, expect, test } from "vitest";

import { AgentSandbox, Superseded } from "../src/sandbox-runner.js";
import { doTriage } from "../src/steps.js";
import { writeIn } from "./fakes.js";
import { moveRun, stepFor, TRIAGE_OK, world } from "./step-harness.js";

describe("AgentSandbox's creation fences", () => {
  test("a step whose run moved on gets no sandbox at all", async () => {
    const w = await world();
    const step = stepFor(w);
    moveRun(w, "STOPPED", { resume_state: "TRIAGE" });

    await expect(AgentSandbox.use(w.ctx, w.run, step, async () => 1)).rejects.toBeInstanceOf(Superseded);
    expect(w.sb.created).toEqual([]);
  });

  test("a run that moves on while its sandbox is created loses the sandbox at once", async () => {
    const w = await world();
    const step = stepFor(w);
    const create = w.ctx.sandboxes.create.bind(w.ctx.sandboxes);
    w.ctx.sandboxes.create = async (opts) => {
      const id = await create(opts);
      moveRun(w, "STOPPED", { resume_state: "TRIAGE" }); // a Stop lands during the creation
      return id;
    };

    await expect(AgentSandbox.use(w.ctx, w.run, step, async () => 1)).rejects.toBeInstanceOf(Superseded);
    expect(w.sb.created).toHaveLength(1);
    expect(w.sb.deleted).toEqual(["sb-1"]);
    expect(w.mem.steps.get(step.id)!.sandbox_id).toBe("sb-1");
  });
});

describe("AgentSandbox's provider credentials", () => {
  test("the agent receives the subscription token the context names, not the one in the environment", async () => {
    const w = await world();
    w.ctx.credentials = { claudeOauthToken: () => "sk-ant-oat01-injected", agyAuthFile: () => "/nonexistent/agy-token" };
    let receivedEnv: Record<string, string> | null = null;
    w.sb.agent = (call) => {
      receivedEnv = call.envs;
      writeIn(call.root, "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
      return 0;
    };

    await doTriage(w.ctx, w.run, stepFor(w));

    expect(receivedEnv).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-injected" });
  });

  test("a context with no subscription token fails the step, even though the environment has one", async () => {
    const w = await world();
    w.ctx.credentials = { claudeOauthToken: () => undefined, agyAuthFile: () => "/nonexistent/agy-token" };

    await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow("CLAUDE_CODE_OAUTH_TOKEN is not set");
    expect(w.sb.commands.filter((c) => c.command.startsWith("unset ANTHROPIC_API_KEY;"))).toEqual([]);
  });
});
