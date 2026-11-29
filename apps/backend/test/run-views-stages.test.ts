/**
 * The run read model of a blueprint run (issue #154): each timeline phase says which Stage it is (ID, label, parent group) and
 * what the run does there (kind), so the dashboard can draw nested Stages in one flat timeline.
 */
import { describe, expect, test } from "vitest";

import { load } from "../src/config.js";
import type { Run, RunState } from "../src/db.js";
import { runViews } from "../src/run-views.js";
import { nested, variant } from "./engine-definition.js";
import { tmpPath } from "./helpers.js";

const T0 = new Date("2026-01-01T10:00:00Z").getTime();
const at = (min: number) => new Date(T0 + min * 60_000);

function run(state: string): Run {
  return {
    id: "run-1",
    factory: "factory-test",
    issue_ref: "acme/api#1",
    ticket: {
      source: "github",
      ref: "acme/api#1",
      repo: "acme/api",
      number: 1,
      title: "t",
      body: "",
      url: "https://example.test/acme/api/issues/1",
      author: "a",
      labels: [],
      state: "open",
      created_at: at(0).toISOString(),
      comments: [],
    },
    state,
    state_seq: 1,
    state_entered_at: at(0),
    arrival_at: at(0),
    factory_version: "v",
    fix_attempts: 0,
    plan: null,
    verdict: null,
    verdict_history: null,
    feedback: null,
    branch: null,
    head_sha: null,
    pr: null,
    automation: null,
    waiting_since: null,
    resume_state: null,
    created_at: at(0),
    updated_at: at(0),
  };
}

async function phasesOf(dir: string, states: Array<string>, current = states.at(-1)!) {
  const definition = load(dir);
  const moves: Array<RunState> = states.map((state, i) => ({ state, at: at(i), reason: null, attempt: null }));
  const views = runViews(
    { factories: [{ name: "factory-test", redactor: { text: (t: string) => t }, definition }], dataDir: tmpPath() },
    {
      listRuns: async () => [],
      getRun: async () => run(current),
      states: async () => moves,
      stepsForRun: async () => [],
      eventsForRun: async () => [],
      attachmentsForRun: async () => [],
    },
  );
  return (await views.run("run-1"))!.phases;
}

describe("the timeline's Stages", () => {
  test("a flat Stage has its ID, its label and no group", async () => {
    const phases = await phasesOf(variant(), ["RECEIVED", "triage", "plan"]);

    expect(phases.find((p) => p.state === "plan")).toMatchObject({
      state: "plan",
      label: "Plan",
      group: null,
      kind: "work",
      step: true,
    });
  });

  test("a nested Stage keeps its dot-path ID, its own label and its parent as the group", async () => {
    const phases = await phasesOf(variant(nested), ["RECEIVED", "triage", "plan", "work.implement", "work.verify"]);

    expect(phases.map((p) => [p.state, p.label, p.group, p.kind])).toEqual([
      ["RECEIVED", null, null, "queued"],
      ["triage", "Triage", null, "work"],
      ["plan", "Plan", null, "work"],
      ["work.implement", "Implement", "work", "work"],
      ["work.verify", "Verify", "work", "work"],
    ]);
  });

  test("a Stage's `label` in factory.yaml is the phase's label", async () => {
    const dir = variant((factory, d) => {
      nested(factory, d);
      const work = (factory.blueprint.stages as Array<Record<string, any>>).find((s) => s.id === "work")!;
      work.stages[0].label = "Write the change";
    });

    const phases = await phasesOf(dir, ["RECEIVED", "triage", "plan", "work.implement"]);

    expect(phases.at(-1)).toMatchObject({ state: "work.implement", label: "Write the change", group: "work" });
  });

  test("a gate's row names its gate Stage: the label, and step true so Rewind, Rerun and Revert show on it", async () => {
    const phases = await phasesOf(variant(), ["RECEIVED", "triage", "plan", "gate:approve-plan"]);

    expect(phases.find((p) => p.state === "gate:approve-plan")).toMatchObject({
      state: "gate:approve-plan",
      label: "Plan approval",
      group: null,
      kind: "wait",
      step: true,
    });
  });

  test("a gate nested in a group keeps the group as its parent, so its row is badged with it", async () => {
    const dir = variant((factory, d) => {
      nested(factory, d);
      const stages = factory.blueprint.stages as Array<Record<string, any>>;
      const gate = stages.find((s) => s.id === "approve-plan")!;
      stages.splice(stages.indexOf(gate), 1);
      stages.find((s) => s.id === "work")!.stages.unshift(gate);
    });

    const phases = await phasesOf(dir, ["RECEIVED", "triage", "plan", "gate:work.approve-plan"]);

    expect(phases.at(-1)).toMatchObject({
      state: "gate:work.approve-plan",
      label: "Plan approval",
      group: "work",
      kind: "wait",
      step: true,
    });
  });

  test("after a reply, the gate's routing row is a gate row too, so both rows of the gate are marked and no other row is", async () => {
    const phases = await phasesOf(variant(), ["RECEIVED", "triage", "plan", "gate:approve-plan", "approve-plan"]);

    expect(phases.filter((p) => p.label === "Plan approval")).toMatchObject([
      { state: "gate:approve-plan", kind: "wait", gate: true },
      { state: "approve-plan", kind: "work", gate: true },
    ]);
    expect(phases.find((p) => p.state === "triage")!.gate).toBeUndefined();
    expect(phases.find((p) => p.state === "plan")!.gate).toBeUndefined();
  });

  test("waits, the core phases and a stopped run carry no Stage", async () => {
    const phases = await phasesOf(variant(nested), [
      "RECEIVED",
      "triage",
      "NEEDS_INFO",
      "work.implement",
      "OPEN_PR",
      "STOPPED",
    ]);

    const byState = new Map(phases.map((p) => [p.state, p]));
    for (const state of ["NEEDS_INFO", "OPEN_PR", "STOPPED"])
      expect(byState.get(state), state).toMatchObject({ label: null, group: null });
    expect(byState.get("NEEDS_INFO")!.kind).toBe("wait");
    expect(byState.get("OPEN_PR")!.step).toBe(true);
  });

  test("the phases stand in the order the run entered its Stages, nested ones included", async () => {
    const phases = await phasesOf(variant(nested), [
      "RECEIVED",
      "triage",
      "plan",
      "work.implement",
      "work.verify",
      "work.implement",
      "work.verify",
    ]);

    expect(phases.map((p) => p.state)).toEqual(["RECEIVED", "triage", "plan", "work.implement", "work.verify"]);
    expect(phases.find((p) => p.state === "work.implement")!.stays).toHaveLength(2);
  });
});
