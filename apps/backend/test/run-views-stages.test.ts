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
    definition_format: "0.1",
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

async function detailOf(dir: string, states: Array<string>, stored: Run) {
  const definition = load(dir);
  const moves: Array<RunState> = states.map((state, i) => ({ state, at: at(i), reason: null, attempt: null }));
  const views = runViews(
    { factories: [{ name: "factory-test", redactor: { text: (t: string) => t }, definition }], dataDir: tmpPath() },
    {
      listRunPage: async () => ({ runs: [], nextCursor: null, hasAnyRuns: false }),
      getRun: async () => stored,
      states: async () => moves,
      stepsForRun: async () => [],
      eventsForRun: async () => [],
      attachmentsForRun: async () => [],
    },
  );
  return (await views.run("run-1"))!;
}

async function phasesOf(dir: string, states: Array<string>, current = states.at(-1)!) {
  const definition = load(dir);
  const moves: Array<RunState> = states.map((state, i) => ({ state, at: at(i), reason: null, attempt: null }));
  const views = runViews(
    { factories: [{ name: "factory-test", redactor: { text: (t: string) => t }, definition }], dataDir: tmpPath() },
    {
      listRunPage: async () => ({ runs: [], nextCursor: null, hasAnyRuns: false }),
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

  test("a Stage's `displayName` in factory.yaml is the phase's label", async () => {
    const dir = variant((factory) => {
      nested(factory);
      factory.blueprint.stages.work.stages.implement.displayName = "Write the change";
    });

    const phases = await phasesOf(dir, ["RECEIVED", "triage", "plan", "implement"]);

    expect(phases.at(-1)).toMatchObject({ state: "implement", label: "Write the change", group: "Build and verify" });
  });
});

describe("the run's links to its repository", () => {
  test("a GitHub run links its branch under its repository", async () => {
    const detail = await detailOf(variant(), ["RECEIVED", "triage"], { ...run("triage"), branch: "factory/1-t" });

    expect(detail.branch).toEqual({ name: "factory/1-t", url: "https://example.test/acme/api/tree/factory/1-t" });
  });

  test("a question run, whose ticket URL is not http(s), links nothing", async () => {
    const stored = run("DONE");
    stored.ticket = { ...stored.ticket, source: "question", repo: "", url: "urn:factory:question:run-1" };
    stored.branch = "factory/q";

    const detail = await detailOf(variant(), ["RECEIVED", "DONE"], stored);

    expect(detail.branch).toBeNull();
  });
});
