/**
 * The chat's Claude agent (src/chat.ts chatAgent): ClaudeAgentAdapter with the factory's settings,
 * driven without a model. The Agent SDK's `query` is faked: a scripted Claude Code that calls the
 * adapter's PreToolUse hooks and its frontend-tool MCP endpoint the way the CLI does, and keeps its
 * session transcripts in `transcripts` (the real one keeps them in CLAUDE_CONFIG_DIR, which outlives
 * a backend restart). vitest.config.ts inlines @ag-ui/claude-agent-sdk so this mock reaches it.
 *
 * The restart test needs Postgres (FACTORY_TEST_DATABASE_URL, test/with-postgres.sh); without it,
 * it is skipped.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import type { SessionBinding } from "@ag-ui/claude-agent-sdk";
import type * as ClaudeAgentSdk from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import pg from "pg";
import { lastValueFrom, toArray } from "rxjs";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { ChatHistoryItem, CurrentUser } from "@factory/api";
import { chatAgent, chatDefinition, chatFromDeployment, chatServices, READ_TOOL_CALL_NAMES } from "../src/chat.js";
import type { ChatAgentSettings } from "../src/chat.js";
import { chatRoutes } from "../src/chat-routes.js";
import type { ChatAccess, ChatServices } from "../src/chat-routes.js";
import { sessionBindings } from "../src/chat-store.js";
import type { ChatHistoryStore, ChatSessionBindings } from "../src/chat-store.js";
import { viewsOfRun } from "../src/run-threads.js";
import type { RunViews } from "../src/run-views.js";
import { load, loadAll } from "../src/config.js";
import { PgDb } from "../src/db.js";
import type { Db } from "../src/db.js";
import { edit, tmpPath } from "./helpers.js";
import { ENGINE_DEF, copyEngineDefinition } from "./engine-definition.js";

type Options = Record<string, any>;
type Message = Record<string, any>;

/** One `query()` call: what the adapter passed, and the fake's handle on it. */
interface QueryCall {
  options: Options;
  interrupted: boolean;
  /** Settles when the adapter interrupts this query. */
  whenInterrupted: Promise<void>;
}

const sdk = vi.hoisted(() => ({
  /** What the fake Claude Code does in each query, in order of the calls. */
  scripts: [] as Array<(call: QueryCall) => AsyncGenerator<Message>>,
  calls: [] as Array<QueryCall>,
  /** Session transcripts by session id: the fake's CLAUDE_CONFIG_DIR. */
  transcripts: new Map<string, Array<Message>>(),
  /** What interrupting a query throws, if anything. */
  interruptError: null as Error | null,
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const real = await importOriginal<typeof ClaudeAgentSdk>();
  return {
    ...real,
    query: ({ options }: { options: Options }) => {
      let stop!: () => void;
      const whenInterrupted = new Promise<void>((resolve) => {
        stop = resolve;
      });
      const call: QueryCall = { options, interrupted: false, whenInterrupted };
      sdk.calls.push(call);
      const script = sdk.scripts.shift();
      if (!script) throw new Error("the fake Claude Code has no script for this query");
      const messages = script(call);
      return Object.assign(messages, {
        interrupt: async () => {
          call.interrupted = true;
          stop();
          if (sdk.interruptError) throw sdk.interruptError;
        },
        close: () => undefined,
      });
    },
    getSessionInfo: async (id: string) =>
      sdk.transcripts.has(id) ? { sessionId: id, summary: "", lastModified: Date.now() } : undefined,
    getSessionMessages: async (id: string) => sdk.transcripts.get(id) ?? [],
  };
});

/** Run the adapter's PreToolUse hooks for a tool call, as the CLI does before it runs the tool; the decision. */
async function preToolUse(
  call: QueryCall,
  sessionId: string,
  toolUse: { id: string; name: string; input: Record<string, unknown> },
): Promise<string | undefined> {
  let decision: string | undefined;
  for (const matcher of call.options.hooks?.PreToolUse ?? []) {
    for (const hook of matcher.hooks) {
      const out = await hook(
        {
          hook_event_name: "PreToolUse",
          session_id: sessionId,
          transcript_path: "",
          cwd: call.options.cwd,
          tool_name: toolUse.name,
          tool_input: toolUse.input,
          tool_use_id: toolUse.id,
        },
        toolUse.id,
        { signal: new AbortController().signal },
      );
      decision = out?.hookSpecificOutput?.permissionDecision ?? decision;
    }
  }
  return decision;
}

/** Call a frontend tool through the adapter's ag_ui MCP endpoint, as the CLI's MCP client does; its text. */
async function callFrontendTool(call: QueryCall, name: string, args: Record<string, unknown>): Promise<string> {
  const server = call.options.mcpServers.ag_ui as { type: string; url: string; headers: Record<string, string> };
  const client = new Client({ name: "fake-claude-code", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }),
  );
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> };
    return r.content.map((c) => c.text).join("");
  } finally {
    await client.close();
  }
}

const textMessage = (text: string): Array<Message> => [
  { type: "stream_event", event: { type: "message_start", message: { id: `msg_${randomUUID()}` } } },
  { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
  { type: "stream_event", event: { type: "message_stop" } },
];

const APPROVE_TOOL = {
  name: "approve_run",
  description: "Approve the plan of a run that waits in AWAIT_PLAN_APPROVAL.",
  parameters: { type: "object", properties: { run_id: { type: "string" } }, required: ["run_id"] },
};
const TOOL_USE = { id: "toolu_approve_1", name: "mcp__ag_ui__approve_run", input: { run_id: "run-7" } };
const RESULT = "Approved: run-7 is in IMPLEMENT.";

/** The fake model's first turn: it asks to approve run-7's plan (`toolUse`); the adapter defers the call to the operator. */
function asksToApprove(
  seen: { sessionId?: string; decision?: string },
  toolUse: { id: string; name: string; input: Record<string, unknown> } = TOOL_USE,
) {
  return async function* (call: QueryCall): AsyncGenerator<Message> {
    const sessionId = randomUUID();
    seen.sessionId = sessionId;
    yield { type: "system", subtype: "init", session_id: sessionId };
    const assistant = {
      type: "assistant",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: { id: "msg_1", role: "assistant", content: [{ type: "tool_use", ...toolUse }] },
    };
    yield assistant;
    seen.decision = await preToolUse(call, sessionId, toolUse);
    sdk.transcripts.set(sessionId, [
      { type: "user", message: { role: "user", content: [{ type: "text", text: "Approve run-7's plan" }] } },
      assistant,
    ]);
    yield {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "",
      session_id: sessionId,
      stop_reason: "tool_deferred",
      deferred_tool_use: toolUse,
    };
  };
}

/** The fake model's next turn, resumed: the CLI replays the deferred call, the tool returns the operator's result, the model answers. */
function resumesApproval(seen: { resumed?: string; decision?: string; toolResult?: string }) {
  return async function* (call: QueryCall): AsyncGenerator<Message> {
    const sessionId = call.options.resume as string;
    seen.resumed = sessionId;
    yield { type: "system", subtype: "init", session_id: sessionId };
    seen.decision = await preToolUse(call, sessionId, TOOL_USE);
    seen.toolResult = await callFrontendTool(call, "approve_run", TOOL_USE.input);
    yield {
      type: "user",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: TOOL_USE.id, content: [{ type: "text", text: seen.toolResult }] },
        ],
      },
    };
    yield* textMessage("Done: run-7 is implementing.");
    yield {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Done",
      session_id: sessionId,
      stop_reason: "end_turn",
    };
  };
}

const views: RunViews = { runs: async () => [], run: async () => null, transcriptEnd: async () => null };
const settings: ChatAgentSettings = {
  model: "claude-sonnet-5-5",
  systemPrompt: "You are the factory's assistant.",
  oauthToken: "sk-ant-oat01-test-token",
  claudeConfigDir: "/var/lib/factory/chat/claude",
};

/** Redacts the subscription token, as the definition's redaction policy does. */
const redactor = { text: (s: string) => s.replaceAll(settings.oauthToken, "[REDACTED]") };

const memoryStore = (): ChatSessionBindings & { all: Map<string, SessionBinding> } => {
  const all = new Map<string, SessionBinding>();
  return {
    all,
    load: async (id) => structuredClone(all.get(id)),
    save: async (id, b) => void all.set(id, structuredClone(b)),
    delete: async (id) => void all.delete(id),
  };
};

const input = (threadId: string, runId: string, messages: RunAgentInput["messages"]): RunAgentInput => ({
  threadId,
  runId,
  messages,
  tools: [APPROVE_TOOL],
  context: [],
  state: {},
  forwardedProps: {},
});
const ask = { id: "u1", role: "user" as const, content: "Approve run-7's plan" };
const approved: RunAgentInput["messages"] = [
  ask,
  {
    id: "msg_1",
    role: "assistant",
    toolCalls: [
      {
        id: TOOL_USE.id,
        type: "function",
        function: { name: "approve_run", arguments: JSON.stringify(TOOL_USE.input) },
      },
    ],
  },
  { id: "tool-1", role: "tool", toolCallId: TOOL_USE.id, content: RESULT },
];

/** Every event of one run, as the runtime would stream them. */
const runToEnd = (agent: ReturnType<typeof chatAgent>, i: RunAgentInput) =>
  lastValueFrom<Array<BaseEvent & Record<string, any>>>(agent.run(i).pipe(toArray()));
const ofType = (events: Array<BaseEvent & Record<string, any>>, type: string) => events.filter((e) => e.type === type);

beforeEach(() => {
  sdk.scripts = [];
  sdk.calls = [];
  sdk.transcripts.clear();
  sdk.interruptError = null;
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("what the agent runs Claude Code with", () => {
  test("no built-in tools, the read tools pre-approved, the definition's model and prompt, and only the subscription token", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api-must-not-pass");
    try {
      sdk.scripts.push(async function* () {
        yield* textMessage("Nothing needs you.");
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "",
          session_id: randomUUID(),
          stop_reason: "end_turn",
        };
      });
      await runToEnd(chatAgent(settings, views, memoryStore(), redactor), input("t-config", "r1", [ask]));
      const { options } = sdk.calls[0]!;
      expect(options.tools).toEqual([]);
      expect(options.allowedTools).toEqual(expect.arrayContaining([...READ_TOOL_CALL_NAMES]));
      expect(Object.keys(options.mcpServers)).toContain("factory");
      expect(options.model).toBe("claude-sonnet-5-5");
      // The adapter appends its own note on the AG-UI state and context.
      expect(options.systemPrompt).toMatch(/^You are the factory's assistant\./);
      expect(options.settingSources).toEqual([]);
      expect(options.env).toMatchObject({
        CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test-token",
        CLAUDE_CONFIG_DIR: "/var/lib/factory/chat/claude",
      });
      expect(options.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("what the operator's decision carries to the model", () => {
  test("a secret in the operator's note is redacted before the model reads the action's result", async () => {
    const seen: { sessionId?: string; decision?: string; resumed?: string; toolResult?: string } = {};
    sdk.scripts.push(asksToApprove(seen), resumesApproval(seen));
    const agent = chatAgent(settings, views, memoryStore(), redactor);
    await runToEnd(agent.clone(), input("t-note", "r1", [ask]));
    const noted = JSON.stringify({
      status: "done",
      run: { id: "run-7", state: "IMPLEMENT" },
      text: `use ${settings.oauthToken} for the retry`,
    });
    await runToEnd(
      agent.clone(),
      input("t-note", "r2", [
        ask,
        approved[1]!,
        { id: "tool-1", role: "tool", toolCallId: TOOL_USE.id, content: noted },
      ]),
    );

    expect(seen.toolResult).toContain("use [REDACTED] for the retry");
    expect(seen.toolResult).not.toContain(settings.oauthToken);
  });
});

describe("in a Run Thread", () => {
  const summary = (id: string, number: number) => ({
    id,
    factory: "f",
    issue: { ref: `acme/app#${number}`, number, title: id, url: "" },
    state: "ESCALATED",
    stateClass: "escalated",
    startedAt: "2026-11-19T10:00:00Z",
    endedAt: null,
    fixAttempts: 0,
    pr: null,
  });
  const twoRuns = {
    ...views,
    runs: async () => [summary("other", 2), summary("mine", 1)],
    run: async (id: string) => ({ ...summary(id, 1), phases: [], end: null }),
  } as unknown as RunViews;

  async function callTool(
    server: { instance: { connect(t: unknown): Promise<void> } },
    name: string,
    args: Record<string, unknown>,
  ) {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    const r = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    await client.close();
    return { text: r.content.map((c) => c.text).join(""), isError: r.isError === true };
  }

  test("Claude Code gets read tools that see only the thread's run, and the thread's prompt", async () => {
    sdk.scripts.push(async function* () {
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "",
        session_id: randomUUID(),
        stop_reason: "end_turn",
      };
    });
    const scopes = async (id: string) =>
      id === "t-run" ? { views: viewsOfRun(twoRuns, "mine"), prompt: "Only run mine." } : null;
    await runToEnd(chatAgent(settings, twoRuns, memoryStore(), redactor, scopes), input("t-run", "r1", [ask]));

    const { options } = sdk.calls[0]!;
    expect(options.systemPrompt).toContain("Only run mine.");
    const listed = await callTool(options.mcpServers.factory, "list_runs", {});
    expect((JSON.parse(listed.text) as { runs: Array<{ id: string }> }).runs.map((r) => r.id)).toEqual(["mine"]);
  });

  test("a read tool refuses another run by id", async () => {
    sdk.scripts.push(async function* () {
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "",
        session_id: randomUUID(),
        stop_reason: "end_turn",
      };
    });
    await runToEnd(
      chatAgent(settings, twoRuns, memoryStore(), redactor, async () => ({
        views: viewsOfRun(twoRuns, "mine"),
        prompt: "p",
      })),
      input("t-run", "r1", [ask]),
    );

    const read = await callTool(sdk.calls[0]!.options.mcpServers.factory, "get_run", { run_id: "other" });
    expect(read.isError).toBe(true);
    expect(read.text).toContain("no run other");
  });

  test("a scope that cannot be read fails the turn: Claude Code never starts with every run", async () => {
    const scopes = async () => {
      throw new Error("the database is down");
    };
    await expect(
      runToEnd(chatAgent(settings, twoRuns, memoryStore(), redactor, scopes), input("t-run", "r1", [ask])),
    ).rejects.toThrow("the database is down");
    expect(sdk.calls).toHaveLength(0);
  });
});

describe("stop", () => {
  test("abortRun interrupts the thread's query, the run ends, and the thread takes the next message", async () => {
    sdk.scripts.push(
      async function* (call) {
        const sessionId = randomUUID();
        sdk.transcripts.set(sessionId, []);
        yield { type: "system", subtype: "init", session_id: sessionId };
        yield* textMessage("Let me look at every run");
        // A long answer: it goes on until Claude Code is interrupted.
        await call.whenInterrupted;
      },
      async function* (call) {
        // The same Claude session goes on with the next message.
        const sessionId = call.options.resume as string;
        yield { type: "system", subtype: "init", session_id: sessionId };
        yield* textMessage("Here is the short answer.");
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "",
          session_id: sessionId,
          stop_reason: "end_turn",
        };
      },
    );
    const agent = chatAgent(settings, views, memoryStore(), redactor);
    // The CopilotKit runtime runs and stops a per-request clone that carries the thread id.
    const running = agent.clone();
    running.threadId = "t-stop";
    const first = runToEnd(running, input("t-stop", "r1", [ask]));
    await vi.waitFor(() => expect(sdk.calls).toHaveLength(1));
    running.abortRun();
    await first;
    expect(sdk.calls[0]!.interrupted).toBe(true);

    const next = await runToEnd(agent.clone(), input("t-stop", "r2", [ask]));
    expect(ofType(next, "RUN_ERROR")).toEqual([]);
    expect(
      ofType(next, "TEXT_MESSAGE_CONTENT")
        .map((e) => e.delta)
        .join(""),
    ).toBe("Here is the short answer.");
    expect(sdk.calls[1]!.options.resume).toBeTruthy();
  });

  test("a failed interrupt is logged with its message redacted", async () => {
    sdk.interruptError = new Error(`could not reach Claude Code with ${settings.oauthToken}`);
    sdk.scripts.push(async function* (call) {
      yield { type: "system", subtype: "init", session_id: randomUUID() };
      await call.whenInterrupted;
    });
    const logged: Array<string> = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => (logged.push(String(chunk)), true));
    const running = chatAgent(settings, views, memoryStore(), redactor).clone();
    running.threadId = "t-stop-fails";
    const done = runToEnd(running, input("t-stop-fails", "r1", [ask]));
    await vi.waitFor(() => expect(sdk.calls).toHaveLength(1));
    running.abortRun();
    await done;
    await vi.waitFor(() => expect(logged.join("")).toContain("could not interrupt thread t-stop-fails"));
    expect(logged.join("")).toContain("could not reach Claude Code with [REDACTED]");
    expect(logged.join("")).not.toContain(settings.oauthToken);
  });

  test("abortRun on a thread with nothing running does nothing", () => {
    const agent = chatAgent(settings, views, memoryStore(), redactor).clone();
    agent.threadId = "t-idle";
    expect(() => agent.abortRun()).not.toThrow();
  });

  test("a stop through routes built on a new chat interrupts the run the earlier chat started", async () => {
    sdk.scripts.push(async function* (call) {
      yield { type: "system", subtype: "init", session_id: randomUUID() };
      yield* textMessage("Let me look at every run");
      // A long answer: it goes on until Claude Code is interrupted.
      await call.whenInterrupted;
    });
    const access: ChatAccess = {
      user: async () => ({ login: "ada", name: "Ada" }) as CurrentUser,
      runThread: async () => null,
      origin: "http://localhost",
    };
    const history = { load: async () => ({ messages: [] }), append: async () => true } as unknown as ChatHistoryStore;
    const routesFor = (agent: ReturnType<typeof chatAgent>) =>
      chatRoutes("/api/dashboard/chat", { history, agent: agent as unknown as ChatServices["agent"] }, access);
    const headers = { "Content-Type": "application/json", Accept: "text/event-stream" };
    const started = routesFor(chatAgent(settings, views, memoryStore(), redactor)).request(
      "/api/dashboard/chat/agent/factory/run",
      {
        method: "POST",
        headers,
        body: JSON.stringify(input("t-rebuilt", "r1", [ask])),
      },
    );
    await vi.waitFor(() => expect(sdk.calls).toHaveLength(1));

    // The dashboard builds a new chat each time a factory starts (cli.ts refreshDashboard).
    const stopped = await routesFor(chatAgent(settings, views, memoryStore(), redactor)).request(
      "/api/dashboard/chat/agent/factory/stop/t-rebuilt",
      {
        method: "POST",
        headers,
        body: "{}",
      },
    );
    expect(stopped.status).toBe(200);
    expect(sdk.calls[0]!.interrupted).toBe(true);
    await (await started).text();
  });
});

describe("a pending approval", () => {
  test("the model's action call pauses the run until the operator decides, and the resumed run delivers the operator's result", async () => {
    const first: { sessionId?: string; decision?: string } = {};
    const second: { resumed?: string; decision?: string; toolResult?: string } = {};
    sdk.scripts.push(asksToApprove(first), resumesApproval(second));
    const agent = chatAgent(settings, views, memoryStore(), redactor);

    const paused = await runToEnd(agent.clone(), input("t-mem", "r1", [ask]));
    expect(first.decision).toBe("defer");
    expect(ofType(paused, "TOOL_CALL_START")).toEqual([
      expect.objectContaining({ toolCallId: TOOL_USE.id, toolCallName: "approve_run" }),
    ]);
    expect(ofType(paused, "RUN_FINISHED")).toEqual([
      expect.objectContaining({ outcome: { type: "success", pendingToolCallIds: [TOOL_USE.id] } }),
    ]);

    const resumed = await runToEnd(agent.clone(), input("t-mem", "r2", approved));
    expect(ofType(resumed, "RUN_ERROR")).toEqual([]);
    expect(second).toEqual({ resumed: first.sessionId, decision: "allow", toolResult: RESULT });
  });

  test("a failed resume is shown as an error, and the next message on the thread starts over so the model can ask again", async () => {
    const first: { sessionId?: string } = {};
    sdk.scripts.push(
      asksToApprove(first),
      // The resumed Claude Code dies before it replays the approved call.
      async function* (call) {
        yield { type: "system", subtype: "init", session_id: call.options.resume as string };
        throw new Error("Claude Code process exited with code 1");
      },
      async function* () {
        const sessionId = randomUUID();
        yield { type: "system", subtype: "init", session_id: sessionId };
        yield* textMessage("Shall I approve run-7's plan again?");
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "",
          session_id: sessionId,
          stop_reason: "end_turn",
        };
      },
    );
    const agent = chatAgent(settings, views, memoryStore(), redactor);

    await runToEnd(agent.clone(), input("t-failed", "r1", [ask]));
    const failed = await runToEnd(agent.clone(), input("t-failed", "r2", approved));
    expect(ofType(failed, "RUN_ERROR")).toEqual([
      expect.objectContaining({ message: expect.stringContaining("exited with code 1") }),
    ]);

    // The client sends its whole thread again, now with the operator's next message.
    const next = await runToEnd(
      agent.clone(),
      input("t-failed", "r3", [...approved, { id: "u2", role: "user", content: "Did it work?" }]),
    );
    expect(ofType(next, "RUN_ERROR")).toEqual([]);
    expect(
      ofType(next, "TEXT_MESSAGE_CONTENT")
        .map((e) => e.delta)
        .join(""),
    ).toBe("Shall I approve run-7's plan again?");
    // A new Claude session: the failed one is not resumed again.
    expect(sdk.calls[2]!.options.resume).toBeUndefined();
  });
});

describe("the chat's own text, which belongs to no one factory", () => {
  /** Two factories, each with its own redaction policy, and each policy redacts only its own secret. */
  const factories = [
    {
      name: "alpha",
      redactor: { text: (s: string) => s.replaceAll("alpha-secret-1", "[ALPHA]") },
      definition: { workerForRole: () => null },
    },
    {
      name: "beta",
      redactor: { text: (s: string) => s.replaceAll("beta-secret-2", "[BETA]") },
      definition: { workerForRole: () => null },
    },
  ];
  const BOTH = "alpha-secret-1 and beta-secret-2";

  /** The chat's stores in memory: what chatServices writes to the database. */
  function chatDb() {
    const messages = new Map<string, Array<ChatHistoryItem>>();
    const bindings = new Map<string, Record<string, unknown>>();
    const db = {
      appendChatMessage: async (id: string, item: ChatHistoryItem) =>
        void messages.set(id, [...(messages.get(id) ?? []), structuredClone(item)]),
      chatMessages: async (id: string) => structuredClone(messages.get(id) ?? []),
      loadChatSessionBinding: async (id: string) => structuredClone(bindings.get(id) ?? null),
      saveChatSessionBinding: async (id: string, b: Record<string, unknown>) =>
        void bindings.set(id, structuredClone(b)),
      deleteChatSessionBinding: async (id: string) => void bindings.delete(id),
      runThreadById: async () => null,
    };
    return { db: db as unknown as Db, bindings };
  }

  test("every factory's policy redacts the chat's history and its paused approvals", async () => {
    const { db, bindings } = chatDb();
    const env: NodeJS.ProcessEnv = { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test-token" };
    const chat = chatServices(loadAll(ENGINE_DEF), { factories, dataDir: tmpPath() }, db, env);
    if ("missing" in chat) throw new Error(`chat off: missing ${chat.missing.join(", ")}`);

    await chat.history.append("t-both", {
      parentId: null,
      message: {
        id: "m1",
        role: "user",
        createdAt: "2026-11-20T10:00:00.000Z",
        content: [{ type: "text", text: BOTH }],
        attachments: [],
        metadata: { custom: {} },
      },
    });
    const history = JSON.stringify(await chat.history.load("t-both"));
    expect(history).toContain("[ALPHA] and [BETA]");
    expect(history).not.toMatch(/alpha-secret-1|beta-secret-2/);

    const toolUse = { ...TOOL_USE, input: { run_id: "run-7", note: BOTH } };
    sdk.scripts.push(asksToApprove({}, toolUse));
    const paused = await runToEnd(
      (chat.agent as unknown as ReturnType<typeof chatAgent>).clone(),
      input("t-both", "r1", [ask]),
    );
    expect(ofType(paused, "RUN_FINISHED")).toEqual([
      expect.objectContaining({ outcome: { type: "success", pendingToolCallIds: [TOOL_USE.id] } }),
    ]);
    const stored = JSON.stringify(bindings.get("t-both"));
    expect(stored).toContain("[ALPHA] and [BETA]");
    expect(stored).not.toMatch(/alpha-secret-1|beta-secret-2/);
  });

  test("chatDefinition picks the definition with chat: true, or the sole definition", () => {
    const first = copyEngineDefinition();
    edit(join(first, "factory.yaml"), "name: factory-test", "name: alpha");
    const second = copyEngineDefinition();
    edit(join(second, "factory.yaml"), "name: factory-test", "name: beta");
    edit(join(second, "factory.yaml"), "model: claude-sonnet-5-5", "model: claude-opus-5-5");
    edit(join(second, "factory.yaml"), "wait_for_ci_checks: true", "wait_for_ci_checks: true\nchat: true");

    const alpha = load(first);
    const beta = load(second);
    expect(chatDefinition([alpha])).toBe(alpha);
    expect(chatDefinition([alpha, beta])).toBe(beta);
    const settings = chatFromDeployment(
      [alpha, beta],
      { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test-token" },
      tmpPath(),
    );
    if ("missing" in settings) throw new Error("unexpected missing");
    expect(settings.model).toBe("claude-opus-5-5");
  });

  test("with several definitions and none setting chat: true, the chat is off rather than the start refused", () => {
    const first = copyEngineDefinition();
    edit(join(first, "factory.yaml"), "name: factory-test", "name: alpha");
    const second = copyEngineDefinition();
    edit(join(second, "factory.yaml"), "name: factory-test", "name: beta");

    expect(chatDefinition([load(first), load(second)])).toBeNull();
    expect(
      chatFromDeployment(
        [load(first), load(second)],
        { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test-token" },
        tmpPath(),
      ),
    ).toEqual({ missing: ["chat: true in one factory.yaml"] });
  });

  test("chatDefinition refuses two definitions that both set chat: true", () => {
    const first = copyEngineDefinition();
    edit(join(first, "factory.yaml"), "name: factory-test", "name: alpha");
    const second = copyEngineDefinition();
    edit(join(second, "factory.yaml"), "name: factory-test", "name: beta");

    edit(join(first, "factory.yaml"), "wait_for_ci_checks: true", "wait_for_ci_checks: true\nchat: true");
    edit(join(second, "factory.yaml"), "wait_for_ci_checks: true", "wait_for_ci_checks: true\nchat: true");
    expect(() => chatDefinition([load(first), load(second)])).toThrow(/at most one definition may set chat: true/);
  });
});

// ---- restart: the binding store on Postgres ----

const ADMIN_URL = process.env.FACTORY_TEST_DATABASE_URL;
const dbTest = ADMIN_URL ? test : test.skip;
const opened: Array<PgDb> = [];
const created: Array<string> = [];

async function freshDatabase(): Promise<{ connect: () => PgDb }> {
  const name = `factory_t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  created.push(name);
  const u = new URL(ADMIN_URL!);
  u.pathname = `/${name}`;
  const connect = () => {
    const db = new PgDb({ connectionString: u.toString() });
    opened.push(db);
    return db;
  };
  await connect().migrate();
  return { connect };
}

afterAll(async () => {
  for (const db of opened.splice(0)) await db.close();
  if (!ADMIN_URL || created.length === 0) return;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  for (const name of created) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
});

describe("a pending approval across a backend restart", () => {
  dbTest("a fresh adapter on a fresh database connection resumes the approval the old one paused", async () => {
    const { connect } = await freshDatabase();
    const first: { sessionId?: string; decision?: string } = {};
    const second: { resumed?: string; decision?: string; toolResult?: string } = {};
    sdk.scripts.push(asksToApprove(first), resumesApproval(second));

    const before = connect();
    const paused = await runToEnd(
      chatAgent(settings, views, sessionBindings(before, redactor), redactor).clone(),
      input("t-restart", "r1", [ask]),
    );
    expect(ofType(paused, "RUN_FINISHED")).toEqual([
      expect.objectContaining({ outcome: { type: "success", pendingToolCallIds: [TOOL_USE.id] } }),
    ]);
    // The backend stops: its adapter, its in-memory bindings and its connection are gone.
    opened.splice(opened.indexOf(before), 1);
    await before.close();

    const after = connect();
    const resumed = await runToEnd(
      chatAgent(settings, views, sessionBindings(after, redactor), redactor).clone(),
      input("t-restart", "r2", approved),
    );
    expect(ofType(resumed, "RUN_ERROR")).toEqual([]);
    expect(second).toEqual({ resumed: first.sessionId, decision: "allow", toolResult: RESULT });
    expect(
      ofType(resumed, "TEXT_MESSAGE_CONTENT")
        .map((e) => e.delta)
        .join(""),
    ).toBe("Done: run-7 is implementing.");
    // The approval is used up: the stored binding no longer holds it.
    expect(await sessionBindings(connect(), redactor).load("t-restart")).toMatchObject({ sessionId: first.sessionId });
    expect((await sessionBindings(connect(), redactor).load("t-restart"))?.pending).toBeUndefined();
  });

  test("without the stored binding the restarted adapter cannot resume: the run fails instead of guessing", async () => {
    const first: { sessionId?: string } = {};
    sdk.scripts.push(asksToApprove(first));
    await runToEnd(chatAgent(settings, views, memoryStore(), redactor).clone(), input("t-lost", "r1", [ask]));
    const resumed = await runToEnd(
      chatAgent(settings, views, memoryStore(), redactor).clone(),
      input("t-lost", "r2", approved),
    );
    expect(ofType(resumed, "RUN_ERROR")).toHaveLength(1);
    expect(sdk.calls).toHaveLength(1);
  });
});
