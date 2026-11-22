/** PLAN (doPlan in src/steps.ts). The world they run in is in step-harness.ts. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import type { Run } from "../src/db.js";
import { doPlan } from "../src/steps.js";
import { CFG, PLAN_OK, stepFor, world, type Dict } from "./step-harness.js";

describe("PLAN", () => {
  test("gets the latest accepted TRIAGE outcome as deliverable.json", async () => {
    const w = await world("PLAN", { state_seq: 5 });
    const old = { ...w.run, state: "TRIAGE", state_seq: 2 } as Run;
    w.mem.addStep(old, { id: "run-1-s2-t1", state: "TRIAGE", status: "succeeded", outcome: { decision: "accept", deliverable: "old", verification: "v1" } });
    w.mem.addStep({ ...old, state_seq: 4 } as Run, { id: "run-1-s4-t1", state: "TRIAGE", status: "succeeded", outcome: { decision: "accept", deliverable: "new", verification: "v2" } });
    w.mem.addStep({ ...old, state_seq: 4 } as Run, { id: "run-1-s4-t2", state: "TRIAGE", try: 2, status: "failed", outcome: { decision: "accept", deliverable: "failed" } });
    let seen: Dict = {};
    w.results.plan = (call) => {
      seen = JSON.parse(readFileSync(join(call.root, "workspace/.factory/deliverable.json"), "utf-8"));
      expect(readFileSync(join(call.root, "workspace/.factory/deliverable.json"), "utf-8")).toBe('{\n  "deliverable": "new",\n  "verification": "v2"\n}');
      return PLAN_OK;
    };
    const out = await doPlan(w.ctx, w.run, stepFor(w));
    expect(out).toEqual(PLAN_OK);
    expect(seen).toEqual({ deliverable: "new", verification: "v2" });
    expect(w.agentCalls[0]!.command).toContain(`--model ${CFG.agentForState("PLAN").model}`);
  });
});

describe("PLAN after the operator asked for changes", () => {
  const feedback = "split the migration into its own step";
  const asked = { id: "run-1:request-changes:5:abc", author: "operator", body: feedback, created_at: "2026-11-22T10:00:00.000Z", from_factory: false };

  test("the planner's input ticket.json carries the operator's feedback, and what the planner is given says to act on it", async () => {
    const w = await world("PLAN", { state_seq: 6 });
    w.run.ticket = { ...w.run.ticket, comments: [asked] };
    w.run.plan = PLAN_OK;
    let ticketJson: Dict = {};
    w.results.plan = (call) => {
      ticketJson = JSON.parse(readFileSync(join(call.root, "workspace/.factory/ticket.json"), "utf-8"));
      return PLAN_OK;
    };

    await doPlan(w.ctx, w.run, stepFor(w));

    expect(ticketJson.comments).toEqual([expect.objectContaining({ author: "operator", from_factory: false, body: feedback })]);
    // The prompt (the message the planner starts from) names the comments as feedback on the earlier plan.
    expect(w.agentCalls[0]!.command).toContain("The operator asked for changes");
    expect(w.agentCalls[0]!.command).toContain("/workspace/.factory/ticket.json");
    // And so does the skill it follows.
    const skill = readFileSync(join(w.agentCalls[0]!.root, "home/agent/.claude/skills/plan/SKILL.md"), "utf-8");
    expect(skill).toMatch(/operator's: when you already wrote a plan/);
  });
});
