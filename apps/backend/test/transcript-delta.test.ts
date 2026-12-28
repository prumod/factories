/**
 * Live incremental transcript updates over real HTTP: proves all 7 requirements
 * (randomized chunking parity with printed seed, cross-poll tool pairing/subagents/
 * half-written lines/split UTF-8, split-secret redaction, truncation/replacement/cross-try
 * full reload, overlapping requests/5 tabs/lost replies/stateless server, backward-compatible
 * reply without cursor & flag off, and size limits/permission checks).
 */
import { appendFileSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import type { TranscriptProvider, TryTranscript, TryTranscriptResponse } from "@factory/api";
import { createTranscriptClient } from "@factory/api/transcript";
import type { TranscriptFetcher, TranscriptFetchReply } from "@factory/api/transcript";

import { load } from "../src/config.js";
import { snapshotDefinition } from "../src/dashboard-definition.js";
import { createDashboardApp, dashboardFromDeployment } from "../src/dashboard.js";
import type { DashboardSettings } from "../src/dashboard.js";
import type { Run, Step } from "../src/db.js";
import { Redactor } from "../src/redact.js";
import { CURSOR_HEADER, PROVIDER_HEADER } from "../src/transcript-delta.js";
import { ENGINE_DEF } from "./engine-definition.js";
import { startGitHubFake } from "./e2e/github-fake.js";
import { MemDb } from "./fakes.js";
import { listenFirst, REDACTION, tmpPath } from "./helpers.js";
import type { HttpFake } from "./httpfake.js";

const APP = { clientId: "Iv23delta", clientSecret: "delta-client-secret-value" };
const SESSION_SECRET = "delta-session-secret-0123456789abcdef0123";
const DEFAULT_LIMIT = 256 * 1024;
const TIMESTAMP_BASE = new Date(Date.UTC(2026, 10, 19, 10, 0, 0));

interface HarnessEnv {
  server: Server;
  base: string;
  cookie: string;
  dataDir: string;
  db: MemDb;
  close(): Promise<void>;
}

let activeHarnesses: Array<HarnessEnv> = [];
let github: HttpFake;

beforeEach(async () => {
  activeHarnesses = [];
  github = await startGitHubFake(APP, [{ login: "ada", name: "Ada" }]);
});

afterEach(async () => {
  for (const harness of activeHarnesses) await harness.close();
  await github.stop();
});

function createRunRecord(runId: string): Run {
  return {
    id: runId,
    factory: "delta-factory",
    issue_ref: "acme/app#42",
    ticket: {
      source: "github",
      ref: "acme/app#42",
      repo: "acme/app",
      number: 42,
      title: "Stream transcript deltas",
      body: "",
      url: "https://github.com/acme/app/issues/42",
      author: "ada",
      labels: [],
      created_at: TIMESTAMP_BASE.toISOString(),
      comments: [],
    },
    factory_version: "v1",
    definition_format: "0.1",
    automation: "test",
    state: "implement",
    state_seq: 1,
    state_entered_at: TIMESTAMP_BASE,
    arrival_at: TIMESTAMP_BASE,
    fix_attempts: 0,
    branch: null,
    base_sha: null,
    head_sha: null,
    pr: {},
    plan: null,
    verdict: null,
    verdict_history: [],
    waiting_since: null,
    feedback: null,
    resume_state: null,
    wait_snapshot_id: null,
    created_at: TIMESTAMP_BASE,
    updated_at: TIMESTAMP_BASE,
  };
}

function createStepRecord(
  runId: string,
  stepId: string,
  transcripts: Array<string>,
  provider: Step["provider"] = "claude",
): Step {
  return {
    id: stepId,
    run_id: runId,
    state: "implement",
    state_seq: 1,
    try: 1,
    role: "implementer",
    model: "claude-test",
    provider,
    status: "running",
    created_at: TIMESTAMP_BASE,
    started_at: TIMESTAMP_BASE,
    finished_at: null,
    outcome: null,
    evidence: [],
    error: null,
    sandbox_id: null,
    agent_commands: [],
    transcripts,
    models_used: [],
    reattaches: [],
    comment_undelivered: null,
  };
}

async function startHarness(
  options: {
    dataDir?: string;
    db?: MemDb;
    limit?: number;
    transcriptDelta?: boolean;
    redactor?: Redactor;
  } = {},
): Promise<HarnessEnv> {
  const listening = await listenFirst();
  const staticDir = tmpPath();
  writeFileSync(join(staticDir, "_shell.html"), "<!doctype html><title>shell</title>");
  const dataDir = options.dataDir ?? tmpPath();
  const db = options.db ?? new MemDb();
  const definition = load(ENGINE_DEF);
  const redactor = options.redactor ?? new Redactor(REDACTION);
  const settings: DashboardSettings = {
    factories: [
      {
        name: "delta-factory",
        redactor,
        definition,
        definitionFiles: snapshotDefinition(definition, (value) => value),
      },
    ],
    publicUrl: listening.base,
    allowedLogin: "ada",
    clientId: APP.clientId,
    clientSecret: APP.clientSecret,
    sessionSecret: SESSION_SECRET,
    githubWebUrl: github.url,
    githubApiUrl: github.url,
    staticDir,
    githubAppId: null,
    notifierConfigured: false,
    dataDir,
    transcriptLimitBytes: options.limit ?? DEFAULT_LIMIT,
    transcriptDelta: options.transcriptDelta ?? true,
  };

  const dashboardDb = {
    listRuns: async () => [...db.runs.values()],
    getRun: async (id: string) => db.runs.get(id) ?? null,
    states: async () => [],
    stepsForRun: async (id: string) => [...db.steps.values()].filter((step) => step.run_id === id),
    eventsForRun: async () => [],
    recentSteps: async () => [],
    attachmentsForRun: async () => [],
    stakeSchedules: async () => [],
    stakeGradeHistory: async () => [],
    followUps: async () => [],
    runThreads: async () => [],
    runThread: async () => null,
    runThreadOfRun: async () => null,
    getOrCreateRunThread: async () => null,
    accessRequests: () => db.accessRequests(),
    accessRequest: (login: string) => db.accessRequest(login),
    recordAccessRequest: (user: { login: string; name: string; avatar_url: string }) => db.recordAccessRequest(user),
    decideAccessRequest: (login: string, decision: "approved" | "denied") => db.decideAccessRequest(login, decision),
  };

  const refuse = async (): Promise<never> => {
    throw new Error("no operator actions in transcript-delta tests");
  };
  listening.handle(
    createDashboardApp(settings, {
      db: dashboardDb,
      actions: {
        createOperatorRun: refuse,
        answerRun: refuse,
        replyRun: refuse,
        retryRun: refuse,
        stopRun: refuse,
        continueRun: refuse,
        cancelRun: refuse,
        restartRun: refuse,
        rewindRun: refuse,
        rerunRun: refuse,
        sendFollowUp: refuse,
        decideFollowUp: refuse,
      },
    }),
  );

  // Sign in via GitHub fake to obtain a real signed session cookie.
  const start = await fetch(`${listening.base}/auth/signin?next=/runs`, { redirect: "manual" });
  const signInCookie = start.headers.getSetCookie()[0]!.split(";")[0]!;
  const authorizeUrl = new URL(start.headers.get("location")!);
  const grantUrl = new URL(`${github.url}/login/oauth/authorize/grant`);
  for (const key of ["client_id", "redirect_uri", "state"]) {
    grantUrl.searchParams.set(key, authorizeUrl.searchParams.get(key)!);
  }
  grantUrl.searchParams.set("login", "ada");
  const authorized = await fetch(grantUrl, { redirect: "manual" });
  const callback = await fetch(authorized.headers.get("location")!, {
    redirect: "manual",
    headers: { Cookie: signInCookie },
  });
  const cookie = callback.headers
    .getSetCookie()
    .map((entry) => entry.split(";", 1)[0]!)
    .find((entry) => entry.startsWith("__Host-factory_session="))!;

  const env: HarnessEnv = {
    server: listening.server,
    base: listening.base,
    cookie,
    dataDir,
    db,
    close: () => {
      listening.server.closeAllConnections();
      return new Promise<void>((resolve) => {
        listening.server.close(() => {
          resolve();
        });
      });
    },
  };
  activeHarnesses.push(env);
  return env;
}

function seedTryRecord(
  harness: HarnessEnv,
  runId: string,
  stepId: string,
  provider: Step["provider"] = "claude",
  withStderr = false,
): { transcriptPath: string; stderrPath: string } {
  const dir = join(harness.dataDir, "runs", runId, "transcripts");
  mkdirSync(dir, { recursive: true });
  const transcriptPath = join(dir, `${stepId}-implementer.jsonl`);
  const stderrPath = join(dir, `${stepId}-implementer.stderr.txt`);
  if (!harness.db.runs.has(runId)) harness.db.runs.set(runId, createRunRecord(runId));
  const files = withStderr ? [transcriptPath, stderrPath] : [transcriptPath];
  harness.db.steps.set(stepId, createStepRecord(runId, stepId, files, provider));
  return { transcriptPath, stderrPath };
}

function httpFetcher(
  harness: HarnessEnv,
  onReply?: (info: { url: string; status: number; bytes: number; body: TryTranscriptResponse }) => void,
): TranscriptFetcher {
  return async (runId, tryId, cursor, signal): Promise<TranscriptFetchReply> => {
    const basePath = `/api/dashboard/runs/${encodeURIComponent(runId)}/tries/${encodeURIComponent(tryId)}/transcript`;
    const url =
      cursor === null
        ? `${harness.base}${basePath}`
        : `${harness.base}${basePath}?cursor=${encodeURIComponent(cursor)}`;
    const response = await fetch(url, {
      headers: { Cookie: harness.cookie, Accept: "application/json" },
      signal,
    });
    const rawText = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${rawText}`);
    const body: TryTranscriptResponse = JSON.parse(rawText);
    onReply?.({ url, status: response.status, bytes: Buffer.byteLength(rawText, "utf8"), body });
    const providerHeader = response.headers.get(PROVIDER_HEADER);
    const provider: TranscriptProvider | null =
      providerHeader === "agy" ? "agy" : providerHeader === "claude" ? "claude" : null;
    return {
      body,
      cursor: response.headers.get(CURSOR_HEADER),
      provider,
    };
  };
}

async function fetchFullUnparamed(harness: HarnessEnv, runId: string, tryId: string): Promise<TryTranscript> {
  const response = await fetch(
    `${harness.base}/api/dashboard/runs/${encodeURIComponent(runId)}/tries/${encodeURIComponent(tryId)}/transcript`,
    { headers: { Cookie: harness.cookie, Accept: "application/json" } },
  );
  expect(response.status).toBe(200);
  const parsed: TryTranscript = await response.json();
  return parsed;
}

const jsonl = (lines: Array<unknown>): string =>
  `${lines.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).join("\n")}\n`;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function buildRichClaudeTranscript(): string {
  return jsonl([
    { type: "system", subtype: "init", model: "claude-alpha" },
    {
      type: "assistant",
      timestamp: "2026-11-19T10:00:01.000Z",
      message: { id: "turn-1", model: "claude-alpha", content: [{ type: "text", text: "First part café 🚀." }] },
    },
    {
      type: "assistant",
      timestamp: "2026-11-19T10:00:02.000Z",
      message: { id: "turn-1", content: [{ type: "text", text: "Second part in same turn € 日本語." }] },
    },
    {
      type: "assistant",
      timestamp: "2026-11-19T10:00:03.000Z",
      message: {
        id: "turn-2",
        content: [
          { type: "tool_use", id: "call-1", name: "Bash", input: { command: "echo hi" } },
          {
            type: "tool_use",
            id: "call-custom-sub",
            name: "Delegate",
            input: { description: "Run helper", subagent_type: "Research" },
          },
        ],
      },
    },
    {
      type: "assistant",
      parent_tool_use_id: "call-custom-sub",
      timestamp: "2026-11-19T10:00:04.000Z",
      message: {
        id: "sub-turn-1",
        content: [
          { type: "text", text: "Subagent message one." },
          { type: "tool_use", id: "sub-call-1", name: "Read", input: { file_path: "/workspace/repo/src/a.ts" } },
        ],
      },
    },
    "not json: raw warning line with unicode € 🚀",
    {
      type: "user",
      parent_tool_use_id: "call-custom-sub",
      timestamp: "2026-11-19T10:00:05.500Z",
      message: { content: [{ type: "tool_result", tool_use_id: "sub-call-1", content: "before\u2028after" }] },
    },
    {
      type: "user",
      timestamp: "2026-11-19T10:00:08.000Z",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "call-1", content: [{ type: "text", text: "hi" }] },
          { type: "tool_result", tool_use_id: "call-custom-sub", content: "subagent done" },
        ],
      },
      tool_use_result: { durationMs: 2500 },
    },
    {
      type: "result",
      subtype: "success",
      result: "session 1 done",
      num_turns: 2,
      duration_ms: 8000,
      total_cost_usd: 0.05,
      modelUsage: { "claude-beta": { inputTokens: 10 } },
    },
    "",
    {
      type: "assistant",
      message: { id: "turn-3", content: [{ type: "text", text: "Resumed session message." }] },
    },
    { type: "result", subtype: "success", result: "session 2 done", num_turns: 1, duration_ms: 1200 },
  ]);
}

function buildRichAgyTranscript(): string {
  const stepUpdate = (
    stepIndex: number,
    state: string,
    stepType: string,
    fields: Record<string, unknown>,
    conversationId = "main",
  ) => ({
    event: "step_update",
    conversation_id: conversationId,
    step_update: { conversation_id: conversationId, step_index: stepIndex, state, step_type: stepType, ...fields },
  });
  const subagentInfo = {
    subagents: [
      {
        type_name: "researcher",
        initial_prompt: "Inspect routes € 🚀\nand summarize",
        conversation_id: "child-1",
      },
    ],
  };
  return jsonl([
    { event: "init", conversation_id: "main", init: { model: "agy-model-1" } },
    stepUpdate(0, "ACTIVE", "agent_response", { text_delta: "Hello " }),
    stepUpdate(0, "ACTIVE", "agent_response", { text_delta: "world 🌍" }),
    stepUpdate(1, "ACTIVE", "tool", {
      tool_name: "run_command",
      tool_info: { name: "run_command", parameters: { command: "npm test" } },
    }),
    stepUpdate(2, "ACTIVE", "subagent", { subagent_info: subagentInfo }),
    { event: "init", conversation_id: "child-1", init: { model: "agy-model-child" } },
    stepUpdate(0, "ACTIVE", "agent_response", { text_delta: "Checking files..." }, "child-1"),
    stepUpdate(
      1,
      "DONE",
      "tool",
      { tool_name: "grep", tool_info: { name: "grep", parameters: { pattern: "foo" }, output: "src/x.ts" } },
      "child-1",
    ),
    { event: "result", conversation_id: "child-1", result: { status: "SUCCESS", response: "found" } },
    stepUpdate(1, "ERROR", "tool", {
      tool_name: "run_command",
      duration_seconds: 1.5,
      tool_info: {
        name: "run_command",
        parameters: { command: "npm test" },
        output: "1 failing",
        error: { message: "exit 1" },
      },
    }),
    stepUpdate(2, "DONE", "subagent", { duration_seconds: 3.2, subagent_info: subagentInfo }),
    { event: "result", conversation_id: "main", result: { status: "SUCCESS", response: "first done", num_turns: 2 } },
    { event: "init", conversation_id: "main", init: { model: "agy-model-2" } },
    stepUpdate(0, "ACTIVE", "agent_response", { text_delta: "Resumed turn." }),
    { event: "result", conversation_id: "main", result: { status: "SUCCESS", response: "second done" } },
  ]);
}

describe("Requirement 1: delta parity under randomized byte chunking", () => {
  test.each([
    ["claude", buildRichClaudeTranscript()],
    ["agy", buildRichAgyTranscript()],
  ] as const)(
    "grows a %s transcript and stderr in random byte pieces and matches full load at every step",
    async (provider, fullText) => {
      const seed = process.env.TRANSCRIPT_DELTA_SEED
        ? Number(process.env.TRANSCRIPT_DELTA_SEED)
        : Math.floor(Math.random() * 0x7f_ff_ff_ff);
      console.info(`[transcript-delta] provider=${provider} random-chunk-seed=${seed}`);
      const nextRandom = mulberry32(seed);

      const harness = await startHarness();
      const { transcriptPath, stderrPath } = seedTryRecord(harness, "run-rand", "step-rand", provider, true);
      const fullBytes = Buffer.from(fullText, "utf8");
      const stderrBytes = Buffer.from("warn line 1 café\nwarn line 2 🚀\ntrailing stderr without newline", "utf8");

      const client = createTranscriptClient();
      const modes: Array<string> = [];
      const replyBytes: Array<number> = [];
      const fetcher = httpFetcher(harness, ({ body, bytes }) => {
        modes.push("mode" in body ? body.mode : "initial");
        replyBytes.push(bytes);
      });

      writeFileSync(transcriptPath, Buffer.alloc(0));
      writeFileSync(stderrPath, Buffer.alloc(0));

      let transcriptPos = 0;
      let stderrPos = 0;
      const mismatches: Array<string> = [];

      while (transcriptPos < fullBytes.length || stderrPos < stderrBytes.length) {
        // Mix tiny cuts (1-7 bytes to split multi-byte UTF-8 and JSON tokens) with medium cuts (8-180 bytes).
        const transcriptStep =
          nextRandom() < 0.45 ? 1 + Math.floor(nextRandom() * 7) : 8 + Math.floor(nextRandom() * 173);
        if (transcriptPos < fullBytes.length) {
          const nextPos = Math.min(fullBytes.length, transcriptPos + transcriptStep);
          appendFileSync(transcriptPath, fullBytes.subarray(transcriptPos, nextPos));
          transcriptPos = nextPos;
        }
        if (stderrPos < stderrBytes.length && nextRandom() < 0.5) {
          const stderrStep = 1 + Math.floor(nextRandom() * 9);
          const nextStderr = Math.min(stderrBytes.length, stderrPos + stderrStep);
          appendFileSync(stderrPath, stderrBytes.subarray(stderrPos, nextStderr));
          stderrPos = nextStderr;
        }

        const merged = await client.fetch("run-rand", "step-rand", fetcher);
        const expected = await fetchFullUnparamed(harness, "run-rand", "step-rand");
        if (JSON.stringify(merged) !== JSON.stringify(expected)) {
          mismatches.push(`at bytes ${transcriptPos}/${stderrPos}`);
          break;
        }
      }

      const finalMerged = await client.fetch("run-rand", "step-rand", fetcher);
      const finalExpected = await fetchFullUnparamed(harness, "run-rand", "step-rand");
      const deltaPolls = modes.slice(1);
      const fullSize = Buffer.byteLength(JSON.stringify(finalExpected), "utf8");

      expect(mismatches).toEqual([]);
      expect(finalMerged).toEqual(finalExpected);
      expect(modes[0]).toBe("initial");
      expect(deltaPolls.length).toBeGreaterThan(5);
      expect(deltaPolls.every((mode) => mode === "delta")).toBe(true);
      expect(replyBytes.at(-1)!).toBeLessThan(fullSize);
    },
  );
});

describe("Requirement 2: cross-poll parser state, half-written lines, split UTF-8", () => {
  test("pairs Claude tool_result, durationMs, same-turn text merge, and subagent activity across polls", async () => {
    const harness = await startHarness();
    const { transcriptPath } = seedTryRecord(harness, "run-2", "step-2", "claude");
    const client = createTranscriptClient();
    const modes: Array<string> = [];
    const fetcher = httpFetcher(harness, ({ body }) => modes.push("mode" in body ? body.mode : "initial"));

    // Poll 1: message turn-1 first chunk + tool call + custom parent tool call.
    writeFileSync(
      transcriptPath,
      jsonl([
        {
          type: "assistant",
          timestamp: "2026-11-19T10:00:00.000Z",
          message: { id: "turn-1", content: [{ type: "text", text: "Part A" }] },
        },
        {
          type: "assistant",
          timestamp: "2026-11-19T10:00:05.000Z",
          message: {
            id: "turn-2",
            content: [
              { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "npm test" } },
              { type: "tool_use", id: "parent-1", name: "CustomWorker", input: { description: "Investigate" } },
            ],
          },
        },
      ]),
    );
    const first = await client.fetch("run-2", "step-2", fetcher);

    // Poll 2: tool result arriving later + child activity turning CustomWorker into a subagent + same-turn text in subagent.
    appendFileSync(
      transcriptPath,
      jsonl([
        {
          type: "user",
          timestamp: "2026-11-19T10:00:17.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "all green" }] },
        },
        {
          type: "assistant",
          parent_tool_use_id: "parent-1",
          message: { id: "sub-t1", content: [{ type: "text", text: "Sub A" }] },
        },
      ]),
    );
    const second = await client.fetch("run-2", "step-2", fetcher);

    // Poll 3: another text block in the same subagent turn merges with `\n\n`.
    appendFileSync(
      transcriptPath,
      jsonl([
        {
          type: "assistant",
          parent_tool_use_id: "parent-1",
          message: { id: "sub-t1", content: [{ type: "text", text: "Sub B" }] },
        },
      ]),
    );
    const third = await client.fetch("run-2", "step-2", fetcher);
    const full = await fetchFullUnparamed(harness, "run-2", "step-2");

    expect(first.events[1]).toMatchObject({ kind: "tool", id: "tool-1", result: null, durationMs: null });
    expect(second.events[1]).toMatchObject({
      kind: "tool",
      id: "tool-1",
      result: { text: "all green", isError: false, line: 2 },
      durationMs: 12_000,
    });
    expect(third.events[2]).toMatchObject({
      kind: "tool",
      id: "parent-1",
      subagent: { type: "subagent", description: "Investigate" },
      activity: [{ kind: "message", text: "Sub A\n\nSub B" }],
    });
    expect(third).toEqual(full);
    expect(modes).toEqual(["initial", "delta", "delta"]);
  });

  test("handles half-written last line, complete line without trailing newline, and multi-byte UTF-8 split byte-by-byte", async () => {
    const harness = await startHarness();
    const { transcriptPath } = seedTryRecord(harness, "run-utf8", "step-utf8", "claude");
    const client = createTranscriptClient();
    const fetcher = httpFetcher(harness);

    const line1 = `${JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "line 1" }] } })}\n`;
    const line2Json = JSON.stringify({
      type: "assistant",
      message: { id: "m2", content: [{ type: "text", text: "café € 🚀" }] },
    });
    const line2Bytes = Buffer.from(`${line2Json}\n`, "utf8");
    const rocketStart = line2Bytes.indexOf(Buffer.from("🚀", "utf8"));

    // Write line1 + partial line2 split inside the 4-byte 🚀 emoji (first 2 bytes only).
    writeFileSync(transcriptPath, Buffer.concat([Buffer.from(line1, "utf8"), line2Bytes.subarray(0, rocketStart + 2)]));
    const poll1 = await client.fetch("run-utf8", "step-utf8", fetcher);
    const full1 = await fetchFullUnparamed(harness, "run-utf8", "step-utf8");

    // Append remaining bytes of 🚀 and rest of JSON, still WITHOUT trailing \n.
    appendFileSync(transcriptPath, line2Bytes.subarray(rocketStart + 2, line2Bytes.length - 1));
    const poll2 = await client.fetch("run-utf8", "step-utf8", fetcher);
    const full2 = await fetchFullUnparamed(harness, "run-utf8", "step-utf8");

    // Append the final \n.
    appendFileSync(transcriptPath, line2Bytes.subarray(line2Bytes.length - 1));
    const poll3 = await client.fetch("run-utf8", "step-utf8", fetcher);
    const full3 = await fetchFullUnparamed(harness, "run-utf8", "step-utf8");

    expect(poll1).toEqual(full1);
    expect(poll1.lineCount).toBe(2);
    expect(poll2).toEqual(full2);
    expect(poll2.events).toHaveLength(2);
    expect(poll2.events[1]).toMatchObject({ kind: "message", text: "café € 🚀" });
    expect(poll3).toEqual(full3);
    expect(poll3.lineCount).toBe(2);
    expect(poll3.events).toHaveLength(2);
  });
});

describe("Requirement 3: redaction across reads", () => {
  test("redacts a secret split mid-line across two reads without leaking it", async () => {
    const harness = await startHarness();
    const { transcriptPath } = seedTryRecord(harness, "run-redact-1", "step-redact-1", "claude");
    const client = createTranscriptClient();
    const secret = ["ghp", "_", "1234567890", "abcdefghij", "123456"].join("");
    const line = `${JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: `token=${secret}` }] } })}\n`;
    const splitAt = line.indexOf("ghp_") + 8;

    writeFileSync(transcriptPath, line.slice(0, splitAt));
    const poll1 = await client.fetch("run-redact-1", "step-redact-1", httpFetcher(harness));

    appendFileSync(transcriptPath, line.slice(splitAt));
    const poll2 = await client.fetch("run-redact-1", "step-redact-1", httpFetcher(harness));
    const full2 = await fetchFullUnparamed(harness, "run-redact-1", "step-redact-1");

    expect(poll1.transcript).not.toContain(secret);
    expect(poll2.transcript).not.toContain(secret);
    expect(poll2.transcript).toContain("token=[REDACTED]");
    expect(poll2).toEqual(full2);
  });

  test("redacts a multi-line secret split across a newline between two reads via full reload", async () => {
    const pemKey = "-----BEGIN TEST KEY-----\nSUPERSECRETKEYLINE123456\n-----END TEST KEY-----";
    const redactor = new Redactor(REDACTION, [pemKey]);
    const harness = await startHarness({ redactor });
    const { transcriptPath, stderrPath } = seedTryRecord(harness, "run-redact-2", "step-redact-2", "claude", true);
    const client = createTranscriptClient();
    const modes: Array<string> = [];
    const fetcher = httpFetcher(harness, ({ body }) => modes.push("mode" in body ? body.mode : "initial"));

    // Poll 1 ends with first line of Authorization header and first half of PEM key in stderr.
    writeFileSync(transcriptPath, "Authorization:\n");
    writeFileSync(stderrPath, "-----BEGIN TEST KEY-----\n");
    await client.fetch("run-redact-2", "step-redact-2", fetcher);

    // Poll 2 completes both multi-line secrets across the newline boundary.
    appendFileSync(transcriptPath, "Bearer my-super-secret-token-999\n");
    appendFileSync(stderrPath, "SUPERSECRETKEYLINE123456\n-----END TEST KEY-----\n");
    const poll2 = await client.fetch("run-redact-2", "step-redact-2", fetcher);
    const full2 = await fetchFullUnparamed(harness, "run-redact-2", "step-redact-2");

    expect(modes).toEqual(["initial", "full"]);
    expect(poll2.transcript).toBe("[REDACTED]\n");
    expect(poll2.stderr).toBe("[REDACTED]\n");
    expect(poll2.transcript).not.toContain("my-super-secret-token-999");
    expect(poll2.stderr).not.toContain("SUPERSECRETKEYLINE123456");
    expect(poll2).toEqual(full2);
  });

  test("falls back safely to full reload when the redaction policy has a dotAll (?s) pattern", async () => {
    const policyPath = join(tmpPath(), "policy.yaml");
    writeFileSync(policyPath, 'kind: redaction\nenv_values: []\npatterns:\n  - "(?s)BEGIN_SECRET.*?END_SECRET"\n');
    const harness = await startHarness({ redactor: new Redactor(policyPath) });
    const { transcriptPath } = seedTryRecord(harness, "run-dotall", "step-dotall", "claude");
    const client = createTranscriptClient();
    const modes: Array<string> = [];
    const fetcher = httpFetcher(harness, ({ body }) => modes.push("mode" in body ? body.mode : "initial"));

    writeFileSync(transcriptPath, "line 1 BEGIN_SECRET\n");
    await client.fetch("run-dotall", "step-dotall", fetcher);

    appendFileSync(transcriptPath, "middle\nEND_SECRET tail\n");
    const poll2 = await client.fetch("run-dotall", "step-dotall", fetcher);
    const full2 = await fetchFullUnparamed(harness, "run-dotall", "step-dotall");

    expect(modes).toEqual(["initial", "full"]);
    expect(poll2.transcript).toBe("line 1 [REDACTED] tail\n");
    expect(poll2).toEqual(full2);
  });
});

describe("Requirement 3: a redaction pattern that reaches far back", () => {
  const cases = [
    { name: "look-behind", pattern: String.raw`(?<=A{5000}\\n)SECRET`, first: `${"A".repeat(5000)}\n` },
    { name: "span over many lines", pattern: "BEGIN[^#]*SECRET", first: `BEGIN\n${"filler line\n".repeat(1000)}` },
  ];
  test.each(cases)("$name: a delta never shows what a full load hides", async ({ pattern, first }) => {
    const policyPath = join(tmpPath(), "policy.yaml");
    writeFileSync(policyPath, `kind: redaction\nenv_values: []\npatterns:\n  - "${pattern}"\n`);
    const harness = await startHarness({ redactor: new Redactor(policyPath) });
    const { transcriptPath } = seedTryRecord(harness, "run-far", "step-far", "claude");
    const client = createTranscriptClient();

    writeFileSync(transcriptPath, first);
    await client.fetch("run-far", "step-far", httpFetcher(harness));
    appendFileSync(transcriptPath, "SECRET\n");
    const polled = await client.fetch("run-far", "step-far", httpFetcher(harness));

    expect(polled.transcript).not.toContain("SECRET");
    expect(polled).toEqual(await fetchFullUnparamed(harness, "run-far", "step-far"));
  });
});

describe("Requirement 4: truncation, replacement, deletion, and cross-try cursors force full reload", () => {
  test("truncated file triggers full reload and never mixes old and new lines", async () => {
    const harness = await startHarness();
    const { transcriptPath } = seedTryRecord(harness, "run-trunc", "step-trunc", "claude");
    const client = createTranscriptClient();
    const modes: Array<string> = [];
    const fetcher = httpFetcher(harness, ({ body }) => modes.push("mode" in body ? body.mode : "initial"));

    writeFileSync(
      transcriptPath,
      jsonl([
        { type: "assistant", message: { id: "old-1", content: [{ type: "text", text: "old line one" }] } },
        { type: "assistant", message: { id: "old-2", content: [{ type: "text", text: "old line two" }] } },
      ]),
    );
    await client.fetch("run-trunc", "step-trunc", fetcher);

    writeFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "new-1", content: [{ type: "text", text: "fresh" }] } }]),
    );
    const reloaded = await client.fetch("run-trunc", "step-trunc", fetcher);
    const full = await fetchFullUnparamed(harness, "run-trunc", "step-trunc");

    expect(modes).toEqual(["initial", "full"]);
    expect(reloaded).toEqual(full);
    expect(reloaded.events).toHaveLength(1);
    expect(reloaded.events[0]).toMatchObject({ kind: "message", text: "fresh" });
  });

  test("replaced file via rename with larger content triggers full reload", async () => {
    const harness = await startHarness();
    const { transcriptPath } = seedTryRecord(harness, "run-rep", "step-rep", "claude");
    const client = createTranscriptClient();
    const modes: Array<string> = [];
    const fetcher = httpFetcher(harness, ({ body }) => modes.push("mode" in body ? body.mode : "initial"));

    writeFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "old", content: [{ type: "text", text: "original" }] } }]),
    );
    await client.fetch("run-rep", "step-rep", fetcher);

    const replacementPath = `${transcriptPath}.replacement`;
    writeFileSync(
      replacementPath,
      jsonl([
        { type: "assistant", message: { id: "r1", content: [{ type: "text", text: "replaced content 1" }] } },
        { type: "assistant", message: { id: "r2", content: [{ type: "text", text: "replaced content 2" }] } },
      ]),
    );
    renameSync(replacementPath, transcriptPath);

    const reloaded = await client.fetch("run-rep", "step-rep", fetcher);
    const full = await fetchFullUnparamed(harness, "run-rep", "step-rep");

    expect(modes).toEqual(["initial", "full"]);
    expect(reloaded).toEqual(full);
    expect(reloaded.transcript).not.toContain("original");
  });

  test("in-place overwrite with same inode and larger content triggers full reload via hash check", async () => {
    const harness = await startHarness();
    const { transcriptPath } = seedTryRecord(harness, "run-inplace", "step-inplace", "claude");
    const client = createTranscriptClient();
    const modes: Array<string> = [];
    const fetcher = httpFetcher(harness, ({ body }) => modes.push("mode" in body ? body.mode : "initial"));

    writeFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "a", content: [{ type: "text", text: "first version" }] } }]),
    );
    await client.fetch("run-inplace", "step-inplace", fetcher);

    // Overwrite same path in-place with strictly larger content (same inode!).
    writeFileSync(
      transcriptPath,
      jsonl([
        { type: "assistant", message: { id: "b1", content: [{ type: "text", text: "completely different 1" }] } },
        { type: "assistant", message: { id: "b2", content: [{ type: "text", text: "completely different 2" }] } },
      ]),
    );
    const reloaded = await client.fetch("run-inplace", "step-inplace", fetcher);
    const full = await fetchFullUnparamed(harness, "run-inplace", "step-inplace");

    expect(modes).toEqual(["initial", "full"]);
    expect(reloaded).toEqual(full);
    expect(reloaded.transcript).not.toContain("first version");
  });

  test("in-place rewrite of the same size that changes only the middle triggers full reload", async () => {
    const harness = await startHarness();
    const { transcriptPath } = seedTryRecord(harness, "run-middle", "step-middle", "claude");
    const client = createTranscriptClient();
    const withMiddle = (middle: string) =>
      jsonl(
        ["a".repeat(600), middle, "z".repeat(600)].map((text, index) => ({
          type: "assistant",
          message: { id: `m${index}`, content: [{ type: "text", text }] },
        })),
      );

    writeFileSync(transcriptPath, withMiddle("old"));
    await client.fetch("run-middle", "step-middle", httpFetcher(harness));
    writeFileSync(transcriptPath, withMiddle("new"));
    const reloaded = await client.fetch("run-middle", "step-middle", httpFetcher(harness));

    expect(reloaded.transcript).toBe(withMiddle("new"));
    expect(reloaded).toEqual(await fetchFullUnparamed(harness, "run-middle", "step-middle"));
  });

  test("deleted file triggers full reload with null transcript", async () => {
    const harness = await startHarness();
    const { transcriptPath } = seedTryRecord(harness, "run-del", "step-del", "claude");
    const client = createTranscriptClient();
    const modes: Array<string> = [];
    const fetcher = httpFetcher(harness, ({ body }) => modes.push("mode" in body ? body.mode : "initial"));

    writeFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "a", content: [{ type: "text", text: "here" }] } }]),
    );
    await client.fetch("run-del", "step-del", fetcher);

    unlinkSync(transcriptPath);
    const reloaded = await client.fetch("run-del", "step-del", fetcher);

    expect(modes).toEqual(["initial", "full"]);
    expect(reloaded).toEqual({ transcript: null, stderr: null, events: [], lineCount: 0 });
  });

  test("cursor belonging to another try or malformed cursor triggers full reload for the requested try", async () => {
    const harness = await startHarness();
    const try1 = seedTryRecord(harness, "run-tries", "step-try-1", "claude");
    const try2 = seedTryRecord(harness, "run-tries", "step-try-2", "claude");
    writeFileSync(
      try1.transcriptPath,
      jsonl([{ type: "assistant", message: { id: "t1", content: [{ type: "text", text: "try 1 text" }] } }]),
    );
    writeFileSync(
      try2.transcriptPath,
      jsonl([{ type: "assistant", message: { id: "t2", content: [{ type: "text", text: "try 2 text" }] } }]),
    );

    const firstReply = await httpFetcher(harness)("run-tries", "step-try-1", null);
    const crossTryReply = await httpFetcher(harness)("run-tries", "step-try-2", firstReply.cursor);
    const garbageReply = await httpFetcher(harness)("run-tries", "step-try-2", "not-a-valid-cursor!!!");

    expect(crossTryReply.body).toMatchObject({
      mode: "full",
      lineCount: 1,
      events: [{ kind: "message", text: "try 2 text" }],
    });
    expect(garbageReply.body).toMatchObject({
      mode: "full",
      lineCount: 1,
      events: [{ kind: "message", text: "try 2 text" }],
    });
  });
});

describe("Requirement 5: overlapping requests, 5 tabs, lost replies, stateless server", () => {
  test("5 independent tabs polling at staggered offsets concurrently all match full load", async () => {
    const harness = await startHarness();
    const { transcriptPath } = seedTryRecord(harness, "run-tabs", "step-tabs", "claude");
    const tabs = Array.from({ length: 5 }, () => createTranscriptClient());
    const fetcher = httpFetcher(harness);

    writeFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m0", content: [{ type: "text", text: "line 0" }] } }]),
    );
    // Tabs 0 and 1 load at line 0.
    await Promise.all([
      tabs[0]!.fetch("run-tabs", "step-tabs", fetcher),
      tabs[1]!.fetch("run-tabs", "step-tabs", fetcher),
    ]);

    for (let step = 1; step <= 6; step++) {
      appendFileSync(
        transcriptPath,
        jsonl([{ type: "assistant", message: { id: `m${step}`, content: [{ type: "text", text: `line ${step}` }] } }]),
      );
      // Stagger which tabs poll at each step, then poll all 5 concurrently.
      const subset = tabs.filter((_, index) => index <= step);
      await Promise.all(subset.map((tab) => tab.fetch("run-tabs", "step-tabs", fetcher)));
    }

    const finalResults = await Promise.all(tabs.map((tab) => tab.fetch("run-tabs", "step-tabs", fetcher)));
    const expected = await fetchFullUnparamed(harness, "run-tabs", "step-tabs");

    for (const result of finalResults) expect(result).toEqual(expected);
  });

  test("overlapping out-of-order requests in one client never duplicate or lose an entry", async () => {
    const harness = await startHarness();
    const { transcriptPath } = seedTryRecord(harness, "run-overlap", "step-overlap", "claude");
    const client = createTranscriptClient();
    const baseFetcher = httpFetcher(harness);

    writeFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m0", content: [{ type: "text", text: "zero" }] } }]),
    );
    await client.fetch("run-overlap", "step-overlap", baseFetcher);

    appendFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "one" }] } }]),
    );

    // Hold request 1 while request 2 sees line 2 and finishes first.
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstPromise = client.fetch("run-overlap", "step-overlap", async (runId, tryId, cursor, signal) => {
      const reply = await baseFetcher(runId, tryId, cursor, signal);
      await firstGate;
      return reply;
    });

    // Wait a tick so request 1 has captured its cursor and fetched, then append line 2 and complete request 2.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
    appendFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "two" }] } }]),
    );
    const secondResult = await client.fetch("run-overlap", "step-overlap", baseFetcher);

    releaseFirst();
    const firstResult = await firstPromise;
    const expected = await fetchFullUnparamed(harness, "run-overlap", "step-overlap");

    expect(secondResult).toEqual(expected);
    expect(firstResult).toEqual(expected);
    expect(firstResult.events.map((event) => (event.kind === "message" ? event.text : ""))).toEqual([
      "zero",
      "one",
      "two",
    ]);
  });

  test("lost reply mid-poll followed by retry loses and duplicates nothing", async () => {
    const harness = await startHarness();
    const { transcriptPath } = seedTryRecord(harness, "run-drop", "step-drop", "claude");
    const client = createTranscriptClient();
    const baseFetcher = httpFetcher(harness);

    writeFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m0", content: [{ type: "text", text: "zero" }] } }]),
    );
    await client.fetch("run-drop", "step-drop", baseFetcher);

    appendFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "one" }] } }]),
    );

    let failNext = true;
    const flakyFetcher: TranscriptFetcher = async (runId, tryId, cursor, signal) => {
      const reply = await baseFetcher(runId, tryId, cursor, signal);
      if (failNext) {
        failNext = false;
        throw new Error("simulated connection reset mid-reply");
      }
      return reply;
    };

    let caughtMessage = "";
    try {
      await client.fetch("run-drop", "step-drop", flakyFetcher);
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }

    appendFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "two" }] } }]),
    );
    const recovered = await client.fetch("run-drop", "step-drop", flakyFetcher);
    const expected = await fetchFullUnparamed(harness, "run-drop", "step-drop");

    expect(caughtMessage).toContain("simulated connection reset");
    expect(recovered).toEqual(expected);
  });

  test("server keeps no per-client state: a brand-new server instance accepts an earlier server's cursor", async () => {
    const sharedDir = tmpPath();
    const sharedDb = new MemDb();
    const server1 = await startHarness({ dataDir: sharedDir, db: sharedDb });
    const server2 = await startHarness({ dataDir: sharedDir, db: sharedDb });
    const { transcriptPath } = seedTryRecord(server1, "run-stateless", "step-stateless", "claude");

    writeFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m0", content: [{ type: "text", text: "from server 1" }] } }]),
    );
    const client = createTranscriptClient();
    await client.fetch("run-stateless", "step-stateless", httpFetcher(server1));

    appendFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "from server 2" }] } }]),
    );
    const modes: Array<string> = [];
    const merged = await client.fetch(
      "run-stateless",
      "step-stateless",
      httpFetcher(server2, ({ body }) => modes.push("mode" in body ? body.mode : "initial")),
    );
    const expected = await fetchFullUnparamed(server2, "run-stateless", "step-stateless");

    expect(modes).toEqual(["delta"]);
    expect(merged).toEqual(expected);
  });
});

describe("Requirement 6: backward compatibility and production feature flag", () => {
  test("a client without ?cursor gets today's exact JSON shape", async () => {
    const harness = await startHarness({ transcriptDelta: true });
    const { transcriptPath } = seedTryRecord(harness, "run-compat", "step-compat", "claude");
    writeFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "hello" }] } }]),
    );

    const response = await fetch(`${harness.base}/api/dashboard/runs/run-compat/tries/step-compat/transcript`, {
      headers: { Cookie: harness.cookie },
    });
    const body: Record<string, unknown> = await response.json();

    expect(response.status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(["events", "lineCount", "stderr", "transcript"]);
  });

  test("with transcriptDelta off, the stored file is served as it is, without a second redaction", async () => {
    const policyPath = join(tmpPath(), "policy.yaml");
    writeFileSync(policyPath, 'kind: redaction\nenv_values: []\npatterns:\n  - "REDACTED"\n');
    const harness = await startHarness({ transcriptDelta: false, redactor: new Redactor(policyPath) });
    const { transcriptPath } = seedTryRecord(harness, "run-as-is", "step-as-is", "claude");
    writeFileSync(transcriptPath, "[REDACTED]\n");

    expect((await fetchFullUnparamed(harness, "run-as-is", "step-as-is")).transcript).toBe("[REDACTED]\n");
  });

  test("with transcriptDelta off (production default), no cursor header is sent and ?cursor is ignored", async () => {
    const harness = await startHarness({ transcriptDelta: false });
    const { transcriptPath } = seedTryRecord(harness, "run-flag-off", "step-flag-off", "claude");
    writeFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "flag off" }] } }]),
    );

    const initial = await fetch(`${harness.base}/api/dashboard/runs/run-flag-off/tries/step-flag-off/transcript`, {
      headers: { Cookie: harness.cookie },
    });
    const withParam = await fetch(
      `${harness.base}/api/dashboard/runs/run-flag-off/tries/step-flag-off/transcript?cursor=anything`,
      { headers: { Cookie: harness.cookie } },
    );
    const withParamBody: Record<string, unknown> = await withParam.json();

    const appDir = tmpPath();
    const secretsDir = tmpPath();
    writeFileSync(join(appDir, "client-id"), "id\n");
    writeFileSync(join(appDir, "client-secret"), "secret\n");
    writeFileSync(join(secretsDir, "dashboard-session-secret"), `${SESSION_SECRET}\n`);
    const prodSettings = dashboardFromDeployment([load(ENGINE_DEF)], {
      appDir,
      env: {
        FACTORY_PUBLIC_URL: "https://factory.example.test",
        FACTORY_DASHBOARD_LOGIN: "ada",
        FACTORY_SECRETS_DIR: secretsDir,
      },
    });
    const stagingSettings = dashboardFromDeployment([load(ENGINE_DEF)], {
      appDir,
      env: {
        FACTORY_PUBLIC_URL: "https://factory.example.test",
        FACTORY_DASHBOARD_LOGIN: "ada",
        FACTORY_SECRETS_DIR: secretsDir,
        FACTORY_TRANSCRIPT_DELTA: "1",
      },
    });

    expect(initial.headers.get(CURSOR_HEADER)).toBeNull();
    expect(withParam.headers.get(CURSOR_HEADER)).toBeNull();
    expect(Object.keys(withParamBody).sort()).toEqual(["events", "lineCount", "stderr", "transcript"]);
    expect("transcriptDelta" in prodSettings && prodSettings.transcriptDelta).toBe(false);
    expect("transcriptDelta" in stagingSettings && stagingSettings.transcriptDelta).toBe(true);
  });
});

describe("Requirement 7: size limits and permission checks stay intact", () => {
  test("unauthenticated, wrong-run, symlink-escape, and over-limit delta requests are refused", async () => {
    const harness = await startHarness({ limit: 512 });
    const { transcriptPath } = seedTryRecord(harness, "run-sec", "step-sec", "claude");
    writeFileSync(
      transcriptPath,
      jsonl([{ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "ok" }] } }]),
    );

    const first = await httpFetcher(harness)("run-sec", "step-sec", null);
    const cursorQuery = `?cursor=${encodeURIComponent(first.cursor!)}`;

    const unauth = await fetch(`${harness.base}/api/dashboard/runs/run-sec/tries/step-sec/transcript${cursorQuery}`);
    const wrongRun = await fetch(
      `${harness.base}/api/dashboard/runs/run-other/tries/step-sec/transcript${cursorQuery}`,
      { headers: { Cookie: harness.cookie } },
    );

    // Grow file beyond the 512-byte limit.
    appendFileSync(transcriptPath, `${"x".repeat(600)}\n`);
    const tooLarge = await fetch(`${harness.base}/api/dashboard/runs/run-sec/tries/step-sec/transcript${cursorQuery}`, {
      headers: { Cookie: harness.cookie },
    });
    const tooLargeBody: { error: string } = await tooLarge.json();

    // Symlink outside run's transcripts directory is never served.
    const outside = join(harness.dataDir, "secret.jsonl");
    writeFileSync(outside, "top secret\n");
    const linkDir = join(harness.dataDir, "runs", "run-link", "transcripts");
    mkdirSync(linkDir, { recursive: true });
    const linkPath = join(linkDir, "step-link-implementer.jsonl");
    symlinkSync(outside, linkPath);
    harness.db.runs.set("run-link", createRunRecord("run-link"));
    harness.db.steps.set("step-link", createStepRecord("run-link", "step-link", [linkPath], "claude"));
    const symlinkReply = await fetch(
      `${harness.base}/api/dashboard/runs/run-link/tries/step-link/transcript${cursorQuery}`,
      { headers: { Cookie: harness.cookie } },
    );
    const symlinkBody: Record<string, unknown> = await symlinkReply.json();

    expect(unauth.status).toBe(401);
    expect(wrongRun.status).toBe(404);
    expect(tooLarge.status).toBe(413);
    expect(tooLargeBody.error).toMatch(/too large to show/);
    expect(symlinkBody).toMatchObject({ transcript: null, stderr: null, events: [], lineCount: 0 });
  });
});
