/** What a Run Thread shows of the gate a run waits at, or of why it escalated: derived on every read, redacted. */
import { describe, expect, test } from "vitest";

import type { Run, RunState, RunThread, Step } from "../src/db.js";
import { runThreads } from "../src/run-threads.js";

const at = (iso: string) => new Date(iso);
const SECRET = "tok-secret";

function setup(
  run: Partial<Run>,
  states: Array<RunState>,
  steps: Array<Partial<Step>> = [],
  definition: Record<string, unknown> = {},
) {
  const full = {
    id: "r1",
    factory: "f",
    issue_ref: "o/r#1",
    ticket: { repo: "o/r", number: 1, title: "t", url: "u" },
    state: "triage",
    state_seq: 3,
    plan: null,
    pr: null,
    fix_attempts: 0,
    created_at: at("2026-03-04T09:00:00Z"),
    updated_at: at("2026-03-04T09:00:00Z"),
    state_entered_at: at("2026-03-04T09:00:00Z"),
    ...run,
  } as unknown as Run;
  const thread: RunThread = { id: "t1", created_at: at("2026-03-04T09:30:00Z"), run: full };
  const db = {
    getRun: async () => full,
    followUps: async () => [],
    runThreads: async () => [thread],
    runThread: async () => thread,
    runThreadOfRun: async () => thread,
    getOrCreateRunThread: async () => thread,
    states: async () => states,
    eventsForRun: async () => [],
    stepsForRun: async () => steps as Array<Step>,
  };
  const settings = {
    factories: [
      {
        name: "f",
        redactor: { text: (s: string) => s.replaceAll(SECRET, "[REDACTED]") },
        definition: { workerForRole: () => undefined, ...definition },
      },
    ],
  };
  return runThreads(settings as never, db);
}

const move = (state: string, time: string, reason: string | null = null): RunState => ({
  state,
  at: at(time),
  reason,
  attempt: null,
});
const triage = (state_seq: number, outcome: Record<string, unknown>): Partial<Step> => ({
  state: "triage",
  role: "triage",
  state_seq,
  status: "succeeded",
  outcome,
});

describe("the prompt of a Run Thread", () => {
  test("a run waiting for answers shows the questions TRIAGE asked, redacted", async () => {
    const threads = setup(
      { state: "NEEDS_INFO", state_seq: 3 },
      [move("triage", "2026-03-04T09:01:00Z"), move("NEEDS_INFO", "2026-03-04T09:02:00Z", "unclear")],
      [
        triage(2, {
          decision: "needs_info",
          summary: "unclear",
          questions: ["Which endpoint?", `Is ${SECRET} the key?`],
        }),
      ],
    );
    const thread = await threads.read("f", "t1");
    expect(thread?.prompt).toEqual({ kind: "needs_info", questions: ["Which endpoint?", "Is [REDACTED] the key?"] });
  });

  test("the questions are the latest TRIAGE step's, not an earlier round's", async () => {
    const threads = setup(
      { state: "NEEDS_INFO", state_seq: 7 },
      [move("triage", "2026-03-04T09:01:00Z"), move("NEEDS_INFO", "2026-03-04T09:02:00Z")],
      [
        triage(2, { decision: "needs_info", questions: ["first round"] }),
        triage(6, { decision: "needs_info", questions: ["second round"] }),
      ],
    );
    expect((await threads.read("f", "t1"))?.prompt).toEqual({ kind: "needs_info", questions: ["second round"] });
  });

  test("a gate whose TRIAGE step is missing shows the redacted reason it was entered with", async () => {
    const threads = setup({ state: "NEEDS_INFO" }, [
      move("triage", "2026-03-04T09:01:00Z"),
      move("NEEDS_INFO", "2026-03-04T09:02:00Z", `unclear, see ${SECRET}`),
    ]);
    expect((await threads.read("f", "t1"))?.prompt).toEqual({
      kind: "needs_info",
      questions: ["unclear, see [REDACTED]"],
    });
  });

  test("a gate whose TRIAGE step asked nothing shows the reason, not an empty list", async () => {
    const threads = setup(
      { state: "NEEDS_INFO", state_seq: 3 },
      [move("triage", "2026-03-04T09:01:00Z"), move("NEEDS_INFO", "2026-03-04T09:02:00Z", "the ticket is vague")],
      [triage(2, { decision: "needs_info", summary: "the ticket is vague", questions: [] })],
    );
    expect((await threads.read("f", "t1"))?.prompt).toEqual({ kind: "needs_info", questions: ["the ticket is vague"] });
  });

  test("a run waiting for plan approval shows the plan, redacted", async () => {
    const plan = {
      skill: "plan",
      summary: `Add the route, key ${SECRET}`,
      steps: ["write it", "test it"],
      files: ["a.ts"],
      tests: ["a.test.ts"],
      risk: "high",
      risk_reason: "touches auth",
    };
    const threads = setup({ state: "AWAIT_PLAN_APPROVAL", plan }, [
      move("AWAIT_PLAN_APPROVAL", "2026-03-04T09:02:00Z", "high risk plan"),
    ]);
    expect((await threads.read("f", "t1"))?.prompt).toEqual({
      kind: "plan_approval",
      plan: {
        summary: "Add the route, key [REDACTED]",
        steps: ["write it", "test it"],
        files: ["a.ts"],
        tests: ["a.test.ts"],
        risk: "high",
        riskReason: "touches auth",
      },
    });
  });

  test("an escalated run shows why it escalated, redacted", async () => {
    const threads = setup({ state: "ESCALATED" }, [
      move("triage", "2026-03-04T09:01:00Z"),
      move("ESCALATED", "2026-03-04T09:02:00Z", `VERIFY step failed: ${SECRET}`),
    ]);
    expect((await threads.read("f", "t1"))?.prompt).toEqual({
      kind: "escalation",
      reason: "VERIFY step failed: [REDACTED]",
    });
  });

  test("a run that needs no one has no prompt", async () => {
    const threads = setup(
      { state: "implement" },
      [move("implement", "2026-03-04T09:02:00Z")],
      [triage(2, { decision: "needs_info", questions: ["old"] })],
    );
    expect((await threads.read("f", "t1"))?.prompt).toBeNull();
  });
});

describe("the prompt of a Run Thread at a blueprint gate", () => {
  const gateDefinition = {
    blueprint: {
      entry: "plan",
      order: ["plan", "approve-plan"],
      stages: new Map([
        [
          "plan",
          {
            id: "plan",
            leafId: "plan",
            label: "plan",
            parent: null,
            kind: "work",
            skills: [],
            goalRounds: false,
            routes: [{ to: "approve-plan", when: "ready" }],
          },
        ],
        [
          "approve-plan",
          {
            id: "approve-plan",
            leafId: "approve-plan",
            label: "Plan approval",
            parent: null,
            kind: "gate",
            skills: [],
            goalRounds: false,
            routes: [
              { to: "implement", when: "the operator approves the plan", label: "Approve" },
              { to: "plan", when: "the operator requests changes" },
            ],
          },
        ],
      ]),
    },
    stages: new Map([["approve-plan", { id: "approve-plan", body: `Approve the plan. Key ${SECRET}?`, skills: [] }]]),
  };
  const enteredGate = [
    move("plan", "2026-03-04T09:01:00Z"),
    move("gate:approve-plan", "2026-03-04T09:02:00Z", "the plan needs a person"),
  ];

  test("a run waiting at a gate shows the gate's instructions, redacted, and its routes with their button labels", async () => {
    const threads = setup({ state: "gate:approve-plan", state_seq: 4 }, enteredGate, [], gateDefinition);
    expect((await threads.read("f", "t1"))?.prompt).toEqual({
      kind: "gate",
      stage: "approve-plan",
      label: "Plan approval",
      text: "Approve the plan. Key [REDACTED]?",
      routes: [
        { to: "implement", when: "the operator approves the plan", label: "Approve" },
        { to: "plan", when: "the operator requests changes", label: null },
      ],
    });
  });

  test("a gate with no instructions of its own shows the redacted reason the run entered it", async () => {
    const bare = { ...gateDefinition, stages: new Map() };
    const threads = setup(
      { state: "gate:approve-plan", state_seq: 4 },
      [move("plan", "2026-03-04T09:01:00Z"), move("gate:approve-plan", "2026-03-04T09:02:00Z", `ready, see ${SECRET}`)],
      [],
      bare,
    );
    expect((await threads.read("f", "t1"))?.prompt).toMatchObject({ kind: "gate", text: "ready, see [REDACTED]" });
  });
});
