/**
 * The chat model's read tools (src/chat.ts readTools), called the way the model calls them: an MCP
 * client on the in-process server. They read the same run data as the dashboard API (runViews over
 * a fake database), redacted the same way: every factory's runs, each through its own factory's policy.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { READ_TOOL_CALL_NAMES, readTools } from "../src/chat.js";
import type { DashboardDb } from "../src/dashboard.js";
import { runViews } from "../src/run-views.js";
import type { Run, RunState, Step } from "../src/db.js";
import { TRANSCRIPT_END_CHARS } from "../src/transcript.js";
import { tmpPath } from "./helpers.js";

const SECRET = "ghs_secret-token-value";
const redactor = { text: (s: string) => s.replaceAll(SECRET, "[REDACTED]") };
/** A second factory, whose policy redacts its own secret only. */
const OTHER_SECRET = "other-factory-secret";
const otherRedactor = { text: (s: string) => s.replaceAll(OTHER_SECRET, "[OTHER]") };

/** The largest transcript the dashboard reads whole, in these tests. */
const TRANSCRIPT_LIMIT = 4096;

const at = (minute: number) => new Date(Date.UTC(2026, 10, 19, 10, minute));

function run(id: string, issue: number, state: string, minute: number, fields: Partial<Run> = {}): Run {
  return {
    id,
    factory: "app",
    issue_ref: `acme/app#${issue}`,
    ticket: {
      repo: "acme/app",
      number: issue,
      title: `Issue ${issue}`,
      url: `https://github.com/acme/app/issues/${issue}`,
    },
    state,
    state_seq: 1,
    state_entered_at: at(minute),
    arrival_at: at(minute),
    factory_version: "1",
    fix_attempts: 0,
    plan: null,
    verdict: null,
    verdict_history: null,
    feedback: null,
    branch: null,
    head_sha: null,
    pr: null,
    automation: "issue-assigned",
    waiting_since: null,
    resume_state: null,
    created_at: at(minute),
    updated_at: at(minute),
    ...fields,
  };
}

function step(fields: Partial<Step> & Pick<Step, "id" | "run_id" | "state">): Step {
  return {
    state_seq: 1,
    try: 1,
    role: null,
    model: "claude-sonnet-5-5",
    provider: "claude",
    status: "succeeded",
    created_at: at(1),
    started_at: at(1),
    finished_at: at(2),
    outcome: null,
    error: null,
    sandbox_id: null,
    models_used: null,
    transcripts: null,
    evidence: null,
    reattaches: [],
    agent_commands: [],
    ...fields,
  };
}

let runs: Array<Run>;
let steps: Array<Step>;
let states: Map<string, Array<RunState>>;
let dataDir: string;
let client: Client;

beforeEach(async () => {
  runs = [];
  steps = [];
  states = new Map();
  dataDir = tmpPath();
  const db: DashboardDb = {
    // Newest first, as the database lists them.
    listRuns: async () => [...runs].sort((a, b) => b.created_at.getTime() - a.created_at.getTime()),
    getRun: async (id) => runs.find((r) => r.id === id) ?? null,
    states: async (id) => states.get(id) ?? [],
    stepsForRun: async (id) => steps.filter((s) => s.run_id === id),
    eventsForRun: async () => [],
    recentSteps: async () => [],
    attachmentsForRun: async () => [],
    stakeSchedules: async () => [],
    stakeGradeHistory: async () => [],
    followUps: async () => [],
    runThreads: async () => [],
    runThread: async () => null,
    runThreadById: async () => null,
    runThreadOfRun: async () => null,
    getOrCreateRunThread: async () => null,
  };
  const factories = [
    {
      name: "app",
      redactor,
      definition: { workerForRole: (role: string) => (role === "verifier" ? ({ name: "reviewer" } as any) : null) },
    },
    { name: "web", redactor: otherRedactor, definition: { workerForRole: () => null } },
  ];
  const views = runViews({ factories, dataDir, transcriptLimitBytes: TRANSCRIPT_LIMIT }, db);
  const server = readTools(views);
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(theirs);
  client = new Client({ name: "test", version: "1" });
  await client.connect(ours);
});

afterEach(async () => {
  await client.close();
});

/** Call a tool; its JSON result, or the error text when the tool refused. */
async function call(name: string, args: Record<string, unknown> = {}): Promise<{ error: string } | any> {
  const r = (await client.callTool({ name, arguments: args })) as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  const text = r.content.map((c) => c.text).join("");
  return r.isError ? { error: text } : JSON.parse(text);
}

test("the model gets three read tools, and the chat pre-approves exactly them", async () => {
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual(["get_run", "list_runs", "why_escalated"]);
  expect([...READ_TOOL_CALL_NAMES].sort()).toEqual([
    "mcp__factory__get_run",
    "mcp__factory__list_runs",
    "mcp__factory__why_escalated",
  ]);
});

describe("list_runs", () => {
  beforeEach(() => {
    runs = [
      run("r-question", 1, "NEEDS_INFO", 1),
      run("r-plan", 2, "AWAIT_PLAN_APPROVAL", 2),
      run("r-stuck", 3, "ESCALATED", 3),
      run("r-old-stuck", 4, "ESCALATED", 4),
      run("r-retried", 4, "implement", 5),
      run("r-busy", 5, "verify", 6),
    ];
  });

  test("lists every run, newest first, each with its factory and dashboard page", async () => {
    const { runs: listed } = await call("list_runs");
    expect(listed.map((r: any) => r.id)).toEqual([
      "r-busy",
      "r-retried",
      "r-old-stuck",
      "r-stuck",
      "r-plan",
      "r-question",
    ]);
    expect(listed[0]).toMatchObject({
      id: "r-busy",
      factory: "app",
      state: "verify",
      page: "/runs/r-busy",
      issue: { number: 5, url: "https://github.com/acme/app/issues/5" },
    });
  });

  test("an issue title or PR link with a secret reaches the model redacted, by its own factory's policy", async () => {
    runs.push(
      run("r-leak", 6, "OPEN_PR", 7, {
        ticket: {
          repo: "acme/app",
          number: 6,
          title: `Fix ${SECRET}`,
          url: `https://github.com/acme/app/issues/6?t=${SECRET}`,
        },
        pr: { url: `https://github.com/acme/app/pull/9?t=${SECRET}`, number: 9, done: false },
      }),
      run("r-leak-web", 7, "OPEN_PR", 8, {
        factory: "web",
        ticket: {
          repo: "acme/web",
          number: 7,
          title: `Fix ${OTHER_SECRET}`,
          url: "https://github.com/acme/web/issues/7",
        },
      }),
    );
    const { runs: listed } = await call("list_runs");
    expect(JSON.stringify(listed)).not.toContain(SECRET);
    expect(JSON.stringify(listed)).not.toContain(OTHER_SECRET);
    expect(listed.find((r: any) => r.id === "r-leak").issue.title).toBe("Fix [REDACTED]");
    expect(listed.find((r: any) => r.id === "r-leak-web").issue.title).toBe("Fix [OTHER]");
  });

  test("lists the runs of every factory; with factory, only that factory's", async () => {
    runs.push(
      run("r-web", 1, "NEEDS_INFO", 7, {
        factory: "web",
        issue_ref: "acme/web#1",
        ticket: { repo: "acme/web", number: 1, title: "Issue 1", url: "https://github.com/acme/web/issues/1" },
      }),
    );
    expect((await call("list_runs")).runs[0]).toMatchObject({ id: "r-web", factory: "web" });
    expect((await call("list_runs", { factory: "web" })).runs.map((r: any) => r.id)).toEqual(["r-web"]);
    // Issue #1 of each repository is its own issue: both wait for the operator.
    expect((await call("list_runs", { needs_me: true })).runs.map((r: any) => r.id)).toEqual([
      "r-web",
      "r-stuck",
      "r-plan",
      "r-question",
    ]);
  });

  test("what needs me: questions to answer, plans to approve, and escalations no newer run of the issue replaced", async () => {
    const { runs: listed } = await call("list_runs", { needs_me: true });
    expect(listed.map((r: any) => [r.id, r.needs])).toEqual([
      ["r-stuck", ["retry"]],
      ["r-plan", ["approve", "request-changes"]],
      ["r-question", ["answer"]],
    ]);
    expect(listed.every((r: any) => r.page === `/runs/${r.id}`)).toBe(true);
  });

  test("what needs me includes runs waiting at a blueprint gate (gate:*) unless replaced by a newer run", async () => {
    // result verification
    runs.push(
      run("r-gate-old", 10, "gate:approve-plan", 7),
      run("r-gate-replaced", 10, "implement", 8),
      run("r-gate", 11, "gate:approve-plan", 9),
    );
    const { runs: listed } = await call("list_runs", { needs_me: true });
    expect(listed.map((r: any) => [r.id, r.needs])).toEqual([
      ["r-gate", ["route", "reply"]],
      ["r-stuck", ["retry"]],
      ["r-plan", ["approve", "request-changes"]],
      ["r-question", ["answer"]],
    ]);
  });
});

describe("get_run", () => {
  beforeEach(() => {
    runs = [
      run("r-first", 7, "ESCALATED", 1),
      run("r-second", 7, "OPEN_PR", 2, { pr: { url: "https://github.com/acme/app/pull/40", number: 40 } }),
      run("r-other", 8, "triage", 3),
    ];
    states.set("r-second", [
      { state: "RECEIVED", at: at(2), reason: "assigned", attempt: null },
      { state: "triage", at: at(3), reason: `token ${SECRET} in the issue`, attempt: 1 },
    ]);
  });

  test("by run id: the run's details as the run page shows them, redacted", async () => {
    const r = await call("get_run", { run_id: "r-second" });
    expect(r).toMatchObject({ id: "r-second", state: "OPEN_PR", page: "/runs/r-second", pr: { number: 40 } });
    expect(r.phases.map((p: any) => p.state)).toEqual(["RECEIVED", "triage"]);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(JSON.stringify(r)).toContain("[REDACTED]");
  });

  test("by issue number: the issue's latest run", async () => {
    expect(await call("get_run", { issue: 7 })).toMatchObject({ id: "r-second" });
  });

  test("by pull request number: the run that opened it", async () => {
    expect(await call("get_run", { pr: 40 })).toMatchObject({ id: "r-second" });
  });

  test("each run's text goes through its own factory's policy", async () => {
    runs.push(
      run("r-web", 3, "triage", 4, {
        factory: "web",
        issue_ref: "acme/web#3",
        ticket: { repo: "acme/web", number: 3, title: "Issue 3", url: "https://github.com/acme/web/issues/3" },
      }),
    );
    states.set("r-web", [{ state: "triage", at: at(4), reason: `${OTHER_SECRET} and ${SECRET}`, attempt: 1 }]);
    const r = await call("get_run", { run_id: "r-web" });
    expect(r).toMatchObject({ id: "r-web", factory: "web" });
    expect(r.phases[0].stays[0].reason).toBe(`[OTHER] and ${SECRET}`);
  });

  test("an issue number two factories share needs the factory; with it, that factory's run", async () => {
    runs.push(
      run("r-web-7", 7, "triage", 4, {
        factory: "web",
        issue_ref: "acme/web#7",
        ticket: { repo: "acme/web", number: 7, title: "Issue 7", url: "https://github.com/acme/web/issues/7" },
      }),
    );
    expect(await call("get_run", { issue: 7 })).toEqual({ error: expect.stringContaining("give the factory too") });
    expect(await call("get_run", { issue: 7, factory: "web" })).toMatchObject({ id: "r-web-7", factory: "web" });
    expect(await call("get_run", { issue: 7, factory: "app" })).toMatchObject({ id: "r-second", factory: "app" });
    expect(await call("get_run", { run_id: "r-web-7", factory: "app" })).toEqual({
      error: expect.stringContaining("belongs to the factory web"),
    });
  });

  test("no such run, or not exactly one way to find it, is an error the model reads", async () => {
    expect(await call("get_run", { run_id: "nope" })).toEqual({ error: expect.stringContaining("no run") });
    expect(await call("get_run", { issue: 99 })).toEqual({ error: expect.stringContaining("no run") });
    expect(await call("get_run", {})).toEqual({ error: expect.stringContaining("exactly one") });
    expect(await call("get_run", { run_id: "r-first", issue: 7 })).toEqual({
      error: expect.stringContaining("exactly one"),
    });
  });
});

describe("why_escalated", () => {
  beforeEach(() => {
    runs = [run("r-esc", 9, "ESCALATED", 1, { fix_attempts: 2 })];
    states.set("r-esc", [
      { state: "RECEIVED", at: at(1), reason: "assigned", attempt: null },
      { state: "implement", at: at(2), reason: "plan ready", attempt: 1 },
      { state: "verify", at: at(3), reason: "candidate ready", attempt: 1 },
      { state: "ESCALATED", at: at(4), reason: "fix attempts used up", attempt: null },
    ]);
    const dir = join(dataDir, "runs", "r-esc", "transcripts");
    mkdirSync(dir, { recursive: true });
    const transcript = join(dir, "verify-1.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] },
        }),
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "1 failing" }] },
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: `The export test fails: the CSV header is missing. ${SECRET}`,
        }),
      ].join("\n") + "\n",
    );
    steps = [
      step({ id: "s-impl", run_id: "r-esc", state: "implement", role: "implementer", started_at: at(2) }),
      step({
        id: "s-verify",
        run_id: "r-esc",
        state: "verify",
        role: "verifier",
        outcome: { verdict: "fail", summary: "header missing" },
        transcripts: [transcript],
        started_at: at(3),
      }),
      step({
        id: "s-crash",
        run_id: "r-esc",
        state: "implement",
        try: 2,
        role: "implementer",
        status: "failed",
        error: `sandbox died with ${SECRET}`,
        started_at: at(5),
      }),
    ];
  });

  test("explains the end from the state history, the verdicts, the step errors and the transcripts, redacted", async () => {
    const r = await call("why_escalated", { run_id: "r-esc" });
    expect(r.run).toMatchObject({ id: "r-esc", state: "ESCALATED", page: "/runs/r-esc" });
    expect(r.end).toMatchObject({ state: "ESCALATED", reason: "fix attempts used up" });
    expect(r.history.map((h: any) => [h.state, h.reason])).toEqual([
      ["RECEIVED", "assigned"],
      ["implement", "plan ready"],
      ["verify", "candidate ready"],
      ["ESCALATED", "fix attempts used up"],
    ]);
    // Only the tries that did not succeed: the verifier's rejection and the crashed implement try.
    expect(r.problems).toEqual([
      expect.objectContaining({
        state: "verify",
        worker: "reviewer",
        try: 1,
        result: "rejected",
        outcome: { verdict: "fail", summary: "header missing" },
        failedToolCalls: ["Bash: npm test"],
        transcriptEnd: { finished: true, text: "The export test fails: the CSV header is missing. [REDACTED]" },
      }),
      expect.objectContaining({
        state: "implement",
        worker: "implementer",
        try: 2,
        result: "failed",
        error: "sandbox died with [REDACTED]",
        failedToolCalls: [],
        transcriptEnd: null,
      }),
    ]);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  test("finds the run by issue number too", async () => {
    expect((await call("why_escalated", { issue: 9 })).run.id).toBe("r-esc");
  });

  /** Give the crashed implement try a transcript with these lines; the problem why_escalated reports for it. */
  async function crashedTry(lines: Array<unknown>) {
    const transcript = join(dataDir, "runs", "r-esc", "transcripts", "implement-2.jsonl");
    writeFileSync(transcript, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
    steps[2] = { ...steps[2]!, transcripts: [transcript] };
    const r = await call("why_escalated", { run_id: "r-esc" });
    return r.problems.find((p: any) => p.try === 2 && p.state === "implement");
  }
  const said = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
  const calls = (id: string, command: string) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
  });
  const failed = (id: string, output: string) => ({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: output }] },
  });

  test("a try killed before it finished: what the agent said and did last, redacted", async () => {
    const problem = await crashedTry([
      said("Reading the exporter."),
      calls("t1", "npm test"),
      failed("t1", `1 failing: header missing (token ${SECRET})`),
      said("The header row is never written. Running the migration before I fix it."),
      calls("t2", "npm run migrate"),
    ]);
    expect(problem.transcriptEnd.finished).toBe(false);
    const text: string = problem.transcriptEnd.text;
    expect(text).toContain("The header row is never written.");
    expect(text).toContain("Bash: npm run migrate");
    expect(text).toContain("1 failing: header missing (token [REDACTED])");
    // In the order it happened: the failed test before the last words.
    expect(text.indexOf("1 failing")).toBeLessThan(text.indexOf("The header row"));
    expect(text).not.toContain(SECRET);
  });

  test("a transcript too large to read whole still gives its end", async () => {
    const filler = Array.from({ length: 200 }, (_, i) => said(`Step ${i}: ${"x".repeat(100)}`));
    const problem = await crashedTry([...filler, said("Out of time: the export still fails.")]);
    expect(problem.transcriptEnd).toEqual({
      finished: false,
      text: expect.stringContaining("Out of time: the export still fails."),
    });
  });

  test("the end is bounded: a long last message is cut, keeping its end", async () => {
    const problem = await crashedTry([said(`${"y".repeat(50_000)} the last words`)]);
    expect(problem.transcriptEnd.text.length).toBeLessThanOrEqual(TRANSCRIPT_END_CHARS);
    expect(problem.transcriptEnd.text).toMatch(/the last words$/);
  });

  test("each text block of a turn is bounded on its own, so a long block does not crowd out the one before it", async () => {
    const [first, second] = ["A".repeat(900), "B".repeat(900)];
    const problem = await crashedTry([
      {
        type: "assistant",
        message: {
          id: "turn-1",
          content: [
            { type: "text", text: first },
            { type: "text", text: second },
          ],
        },
      },
    ]);
    expect(problem.transcriptEnd).toEqual({ finished: false, text: `${first}\n${second}` });
  });

  test("a transcript with nothing the agent said or did has no end to show", async () => {
    expect((await crashedTry(["not json", { type: "system", subtype: "init" }])).transcriptEnd).toBeNull();
  });
});
