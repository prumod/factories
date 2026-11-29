import { describe, expect, test } from "vitest";
import { load } from "../src/config.js";
import { isAgentState, TERMINAL, WAIT_STATES } from "../src/engine.js";
import { ENGINE_DEF } from "./engine-definition.js";
import { build } from "../src/records.js";
import type { EventPayloadRow, RecordStore, RunRow, StepRow } from "../src/records.js";

const T = new Date("2026-01-02T03:04:05.000Z");

function run(over: Partial<RunRow> = {}): RunRow {
  return {
    id: "run-1",
    factory: "f",
    issue_ref: "o/r#1",
    ticket: { ref: "o/r#1" },
    factory_version: "v",
    state: "triage",
    plan: null,
    verdict: null,
    verdict_history: null,
    fix_attempts: 0,
    pr: null,
    created_at: T,
    updated_at: "2026-01-02T03:04:06Z",
    ...over,
  };
}

function step(over: Partial<StepRow> = {}): StepRow {
  return {
    id: "s1",
    role: "triage",
    model: "m",
    models_used: null,
    state: "triage",
    status: "done",
    try: 1,
    error: null,
    transcripts: null,
    evidence: null,
    started_at: T,
    finished_at: null,
    ...over,
  };
}

function store(steps: Array<StepRow>, notifications: Array<EventPayloadRow> = []): RecordStore {
  return {
    stepsForRun: async () => steps,
    states: async () => [
      { state: "RECEIVED", at: T, reason: null, attempt: null },
      { state: "triage", at: T, reason: "go", attempt: 1 },
    ],
    eventsForRun: async (_id, kind) => (kind === "notification" ? notifications : []),
    attachmentsForRun: async () => [],
  };
}

describe("run record", () => {
  test("a fresh run has the schema's fields, nulls for missing values and no undefined", async () => {
    const rec = await build(run(), store([]));
    expect(Object.keys(rec)).toEqual([
      "run_id",
      "factory",
      "issue",
      "ticket",
      "factory_version",
      "status",
      "states",
      "agents",
      "plan",
      "verdicts",
      "fix_attempts",
      "attachments",
      "pr",
      "steps",
      "transcripts",
      "evidence",
      "notifications",
      "created_at",
      "updated_at",
    ]);
    expect(rec.pr).toEqual({ url: null, number: null, branch: null, head_sha: null, merged_at: null, ci: null });
    expect(rec.verdicts).toEqual({ verifier: null, history: [] });
    expect(rec.created_at).toBe("2026-01-02T03:04:05.000Z");
    expect(rec.updated_at).toBe("2026-01-02T03:04:06Z");
    expect(JSON.parse(JSON.stringify(rec))).toEqual(rec);
  });

  test.each([
    ["RECEIVED", null, "queued"],
    ["triage", null, "active"],
    ["plan", null, "active"],
    ["implement", null, "active"],
    ["verify", null, "active"],
    ["NEEDS_INFO", null, "waiting"],
    ["AWAIT_PLAN_APPROVAL", null, "waiting"],
    ["DONE", null, "done"],
    ["REJECTED", null, "done"],
    ["ESCALATED", null, "done"],
    ["CANCELLED", null, "done"],
    ["OPEN_PR", { done: false }, "active"],
    ["OPEN_PR", null, "active"],
    ["OPEN_PR", { done: true }, "active"],
    ["SOMETHING_ELSE", null, "waiting"],
  ])("state %s with pr %j has status %s", async (state, pr, status) => {
    expect((await build(run({ state, pr }), store([]))).status).toBe(status);
  });

  test("the status follows the engine's state sets", async () => {
    const cfg = load(ENGINE_DEF);
    const agentStates = [...cfg.blueprint!.order, "GRADE"].filter((state) => isAgentState(cfg, state));
    for (const [states, status] of [
      [agentStates, "active"],
      [WAIT_STATES, "waiting"],
      [TERMINAL, "done"],
    ] as const) {
      for (const state of states) expect((await build(run({ state }), store([]))).status).toBe(status);
    }
  });

  test("steps contribute agents, transcripts, evidence and the agent name from the config", async () => {
    const steps = [
      step({ id: "s1", models_used: ["a", "b"], transcripts: ["t1"], evidence: ["e1"] }),
      step({
        id: "s2",
        role: null,
        state: "OPEN_PR",
        transcripts: ["t2"],
        evidence: ["e2", "e3"],
        finished_at: "2026-01-03T00:00:00Z",
        error: "x",
      }),
    ];
    const rec = await build(run(), store(steps), {
      workerForRole: (r) => (r === "triage" ? { name: "foreman" } : null),
    });
    expect(rec.agents).toEqual([
      {
        role: "triage",
        model: "m",
        models_used: ["a", "b"],
        state: "triage",
        step_id: "s1",
        status: "done",
        agent: "foreman",
      },
    ]);
    expect(rec.transcripts).toEqual(["t1", "t2"]);
    expect(rec.evidence).toEqual(["e1", "e2", "e3"]);
    expect(rec.steps).toEqual([
      {
        id: "s1",
        state: "triage",
        try: 1,
        status: "done",
        error: null,
        started_at: "2026-01-02T03:04:05.000Z",
        finished_at: null,
      },
      {
        id: "s2",
        state: "OPEN_PR",
        try: 1,
        status: "done",
        error: "x",
        started_at: "2026-01-02T03:04:05.000Z",
        finished_at: "2026-01-03T00:00:00Z",
      },
    ]);
  });

  test("without a config, or when it knows no agent for the role, the agent entry has no agent key", async () => {
    const steps = [step()];
    expect(((await build(run(), store(steps))).agents as Array<any>)[0]).not.toHaveProperty("agent");
    expect(
      ((await build(run(), store(steps), { workerForRole: () => null })).agents as Array<any>)[0],
    ).not.toHaveProperty("agent");
  });

  test("states, pr, verdicts and notifications are copied", async () => {
    const pr = { url: "u", number: 3, branch: "b", head_sha: "h", merged_at: "m", ci: { state: "ok" }, done: true };
    const rec = await build(
      run({ state: "OPEN_PR", pr, plan: { p: 1 }, verdict: { v: 1 }, verdict_history: [{ v: 0 }], fix_attempts: 2 }),
      store([], [{ payload: { event: "ESCALATED" } }, { payload: "n2" }]),
    );
    expect(rec.states).toEqual([
      { state: "RECEIVED", at: "2026-01-02T03:04:05.000Z", reason: null, attempt: null },
      { state: "triage", at: "2026-01-02T03:04:05.000Z", reason: "go", attempt: 1 },
    ]);
    expect(rec.pr).toEqual({ url: "u", number: 3, branch: "b", head_sha: "h", merged_at: "m", ci: { state: "ok" } });
    expect(rec.plan).toEqual({ p: 1 });
    expect(rec.verdicts).toEqual({ verifier: { v: 1 }, history: [{ v: 0 }] });
    expect(rec.fix_attempts).toBe(2);
    expect(rec.notifications).toEqual([{ event: "ESCALATED" }, "n2"]);
  });
});
