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
