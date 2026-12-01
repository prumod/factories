/** TRIAGE (doTriage in src/steps.ts). The world they run in is in step-harness.ts. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "vitest";

import * as claude from "../src/claude.js";
import { SANDBOX_HOME } from "../src/opensandbox.js";
import { assignmentFor } from "../src/blueprint.js";
import { doTriage, stageContext } from "../src/steps.js";
import { writeIn } from "./fakes.js";
import { CFG, expectNoGitHubToken, GH_TOKEN, OAUTH, stepFor, TRIAGE_OK, world } from "./step-harness.js";
import type { World } from "./step-harness.js";

describe("TRIAGE", () => {
  let w: World;
  beforeEach(async () => {
    w = await world("triage");
  });

  test("runs the foreman in a fresh sandbox with the runner's spec and the base checkout, then deletes it", async () => {
    const step = stepFor(w, { role: "triage" });
    const out = await doTriage(w.ctx, w.run, step);
    expect(out).toEqual(TRIAGE_OK);

    const assignment = assignmentFor(CFG, "triage");
    const spec = CFG.runner(assignment.runner);
    expect(w.sb.created).toEqual([
      {
        image: spec.image,
        env: {},
        uid: CFG.sandboxUser[0],
        gid: CFG.sandboxUser[1],
        home: SANDBOX_HOME,
        metadata: { factory: CFG.name, "factory-run": "run-1", "factory-step": step.id },
        egressAllow: spec.egress,
        cpu: spec.cpu,
        memory: spec.memory,
        timeoutS: CFG.timeoutS("triage") + 600,
      },
    ]);
    // The egress allowlist is the core policy plus the runner's own hosts, nothing else.
    expect(spec.egress).toEqual([
      ...new Set([...CFG.egressAllow, ...(CFG.runners.get(assignment.runner)!.egress ?? [])]),
    ]);
    expect(w.sb.deleted).toEqual(["sb-1"]);
    expect(w.mem.steps.get(step.id)!.sandbox_id).toBe("sb-1");

    // Inputs: the ticket, the schemas, the skills and the repo at the base commit.
    const files = w.sb.extracted[0]!;
    expect(files).toContain("workspace/.factory/ticket.json");
    expect(files).toContain("workspace/schemas/triage.result.schema.json");
    expect(files).toContain("home/agent/.claude/skills/triage/SKILL.md");
    expect(files).toContain("workspace/repo/src/index.js");
    expect(files.some((f) => f.startsWith("workspace/repo/.git/"))).toBe(true);
  });

  test("Claude runs on the OAuth token only, with the agent's model, prompt and the automation instruction", async () => {
    const step = stepFor(w);
    await doTriage(w.ctx, w.run, step);
    const call = w.agentCalls[0]!;
    expect(call.envs).toEqual(claude.env(OAUTH));
    expect(call.command.startsWith("unset ANTHROPIC_API_KEY;")).toBe(true);
    expect(call.command).not.toContain("--bare");
    expect(call.command).toContain(`--model ${assignmentFor(CFG, "triage").model}`);
    const instruction = CFG.issueTrigger(w.run.automation!).instruction;
    const prompt = CFG.emit("stage-prompt", w.run, { stage: stageContext(w.ctx, assignmentFor(CFG, "triage")) });
    expect(prompt).toContain(instruction);
    // The turn's session is quoted as a whole, so the prompt's own quotes are escaped once more inside the command.
    const quoted = claude.shellQuote(claude.prompt(prompt, "triage")).replaceAll("'", `'"'"'`);
    expect(call.command).toContain(quoted.slice(0, 200));
    expectNoGitHubToken(w);
  });

  test("the transcript is stored redacted; models used are recorded; the ticket is refreshed", async () => {
    const step = stepFor(w);
    w.gh.issues.get(7)!.body = "Updated body";
    await doTriage(w.ctx, w.run, step);
    const s = w.mem.steps.get(step.id)!;
    expect(s.transcripts).toEqual([join(w.ctx.dataDir!, "runs", "run-1", "transcripts", `${step.id}-triage.jsonl`)]);
    const text = readFileSync(s.transcripts![0]!, "utf8");
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain(GH_TOKEN);
    expect(s.models_used).toEqual(["model-a", "model-b"]);
    expect(w.mem.runs.get("run-1")!.ticket.body).toBe("Updated body");
  });

  test("claude stderr is kept beside the transcript, redacted", async () => {
    const step = stepFor(w);
    const prev = w.sb.agent;
    w.sb.agent = (call) => {
      writeIn(call.root, "workspace/.factory/claude-stderr.txt", `warn ${OAUTH}\n`);
      return prev(call);
    };
    await doTriage(w.ctx, w.run, step);
    const paths = w.mem.steps.get(step.id)!.transcripts!;
    expect(paths[1]).toMatch(/-triage\.stderr\.txt$/);
    expect(readFileSync(paths[1]!, "utf8")).toBe("warn [REDACTED]\n");
  });
});
