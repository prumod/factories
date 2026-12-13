/** PLAN (doPlan in src/steps.ts). The world they run in is in step-harness.ts. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { loadAll } from "../src/config.js";
import type { Run } from "../src/db.js";
import { assignmentFor } from "../src/blueprint.js";
import { doPlan } from "../src/steps.js";
import type { StageContext } from "../src/templates.js";
import { SHIPPED_DEF } from "./helpers.js";
import { CFG, PLAN_OK, stepFor, world } from "./step-harness.js";
import type { Dict } from "./step-harness.js";

describe("PLAN", () => {
  test("gets the latest accepted TRIAGE outcome as deliverable.json", async () => {
    const w = await world("plan", { state_seq: 5 });
    const old = { ...w.run, state: "triage", state_seq: 2 };
    w.mem.addStep(old, {
      id: "run-1-s2-t1",
      state: "triage",
      role: "triage",
      status: "succeeded",
      outcome: { decision: "accept", deliverable: "old", verification: "v1" },
    });
    w.mem.addStep(
      { ...old, state_seq: 4 },
      {
        id: "run-1-s4-t1",
        state: "triage",
        role: "triage",
        status: "succeeded",
        outcome: { decision: "accept", deliverable: "new", verification: "v2" },
      },
    );
    w.mem.addStep(
      { ...old, state_seq: 4 },
      {
        id: "run-1-s4-t2",
        state: "triage",
        role: "triage",
        try: 2,
        status: "failed",
        outcome: { decision: "accept", deliverable: "failed" },
      },
    );
    let seen: Dict = {};
    w.results.plan = (call) => {
      seen = JSON.parse(readFileSync(join(call.root, "workspace/.factory/deliverable.json"), "utf8"));
      expect(readFileSync(join(call.root, "workspace/.factory/deliverable.json"), "utf8")).toBe(
        '{\n  "deliverable": "new",\n  "verification": "v2"\n}',
      );
      return PLAN_OK;
    };
    const out = await doPlan(w.ctx, w.run, stepFor(w));
    expect(out).toEqual(PLAN_OK);
    expect(seen).toEqual({ deliverable: "new", verification: "v2" });
    expect(w.agentCalls[0]!.command).toContain(`--model ${assignmentFor(CFG, "plan").model}`);
  });
});

// Every definition owns its plan prompt and skill: each must tell the planner what the operator's feedback is.
describe.each(loadAll(SHIPPED_DEF).map((cfg) => [cfg.name, cfg] as const))(
  "the plan prompt and skill of %s",
  (name, cfg) => {
    const planStage = {
      id: "plan",
      kind: "plan",
      label: "Plan",
      workerPrompt: "AGENT PROMPT",
      instructions: "",
      verification: null,
      enforced: [],
      skills: [],
      goalRounds: false,
    } satisfies StageContext;
    const asPlanned = (plan: unknown) =>
      cfg.emit("stage-prompt", { id: "run-1", plan } as unknown as Run, { stage: planStage });

    test("the first plan's prompt is the agent's own: it does not say the operator sent a plan back", () => {
      const first = asPlanned(null);
      expect(first).toContain("AGENT PROMPT");
      expect(first).not.toMatch(/asked for changes|sent it back/);
    });

    test("the plan Gate reply prompt carries the revision request and tells the Worker to apply it", () => {
      const revised = cfg.emit("wait-reply-prompt", { id: "run-1", plan: PLAN_OK } as unknown as Run, {
        stage: planStage,
        gate: "review-plan",
        request: "Review the plan",
        reply: "Include a rehearsal in the plan.",
      });
      expect(revised).toContain("Gate review-plan");
      expect(revised).toContain("Include a rehearsal in the plan.");
      expect(revised).toContain("Apply in-scope changes and write the Stage result again.");
    });

    test("the skill tells the planner to address the operator's feedback", () => {
      const skill = readFileSync(join(cfg.definitionDir, "skills/plan/SKILL.md"), "utf8");
      expect(skill).toMatch(
        /operator's: when you already wrote a plan for this run, it is their feedback on that plan, and your new plan must address it/,
      );
    });
  },
);
