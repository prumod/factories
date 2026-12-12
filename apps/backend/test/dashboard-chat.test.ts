/**
 * The dashboard's chat backend over HTTP (src/dashboard.ts, src/chat-routes.ts): the operator actions
 * the chat's approval cards call, the chat history behind assistant-ui's ThreadHistoryAdapter, and
 * the AG-UI agent endpoint, all behind sign-in. The engine, the stores and the agent are fakes; no
 * model runs.
 */
import type { Server } from "node:http";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import type { ChatHistoryItem, RunActionResult } from "@factory/api";
import { RUN_THREAD_FACTORY_HEADER } from "@factory/api/chat";
import { Observable } from "rxjs";

import { load } from "../src/config.js";
import { snapshotDefinition } from "../src/dashboard-definition.js";
import type { ChatHistoryStore } from "../src/chat-store.js";
import { createDashboardApp } from "../src/dashboard.js";
import type { DashboardSettings } from "../src/dashboard.js";
import type { Run } from "../src/db.js";
import { RunActionError } from "../src/engine.js";
import type { RunActions } from "../src/engine.js";
import { Redactor } from "../src/redact.js";
import { startGitHubFake } from "./e2e/github-fake.js";
import { MemDb } from "./fakes.js";
import { listenFirst, REDACTION, tmpPath } from "./helpers.js";
import type { HttpFake } from "./httpfake.js";
import { ENGINE_DEF } from "./engine-definition.js";

const APP = { clientId: "Iv23client", clientSecret: "client-secret-value" };
const SESSION_SECRET = "session-secret-0123456789abcdef0123456789";

let github: HttpFake;
let base: string;
/** The calls the fake engine received, in order. */
let calls: Array<[string, ...Array<unknown>]>;
/** What the fake engine does with the next action: return this run, or throw this error. */
let engineReply: Run | Error;
/** Whether the fake engine's next answer or retry recorded the operator's words on the issue (undefined: nothing to record). */
let engineRecorded: boolean | undefined;

function run(fields: Partial<Run> = {}): Run {
  const at = new Date("2026-11-19T10:00:00Z");
  return {
    id: "run-1",
    factory: "f",
    issue_ref: "acme/app#12",
    ticket: { repo: "acme/app", number: 12, title: "Export CSV", url: "https://github.com/acme/app/issues/12" },
    state: "triage",
    state_seq: 3,
    state_entered_at: at,
    arrival_at: at,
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
    created_at: at,
    updated_at: at,
    ...fields,
  };
}

/**
 * An AG-UI agent that answers every run with one text message, and records the inputs it ran.
 * Stands in for the Claude agent: no model runs.
 */
class EchoAgent extends AbstractAgent {
  static runs: Array<RunAgentInput> = [];
  run(input: RunAgentInput): Observable<BaseEvent> {
    EchoAgent.runs.push(input);
    return new Observable<BaseEvent>((sub) => {
      const ids = { threadId: input.threadId, runId: input.runId };
      sub.next({ type: EventType.RUN_STARTED, ...ids });
      sub.next({ type: EventType.TEXT_MESSAGE_START, messageId: "a1", role: "assistant" });
      sub.next({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: "a1", delta: "Two runs need you." });
      sub.next({ type: EventType.TEXT_MESSAGE_END, messageId: "a1" });
      sub.next({ type: EventType.RUN_FINISHED, ...ids });
      sub.complete();
    });
  }
}

/** History kept in memory, by the key the dashboard stores it under. */
function memoryHistory(): ChatHistoryStore & { keys(): Array<string> } {
  const threads = new Map<string, Array<ChatHistoryItem>>();
  return {
    keys: () => [...threads.keys()],
    async load(threadId) {
      const messages = threads.get(threadId) ?? [];
      return { headId: messages.at(-1)?.message.id ?? null, messages };
    },
    async append(threadId, item) {
      const messages = threads.get(threadId) ?? [];
      const at = messages.findIndex((m) => m.message.id === item.message.id);
      if (at >= 0) messages[at] = item;
      else messages.push(item);
      threads.set(threadId, messages);
      return true;
    },
  };
}

interface Dashboard {
  base: string;
  server: Server;
}
const started: Array<Dashboard> = [];

/** A dashboard that lets `allowedLogin` sign in; `history` lets two dashboards share one store. */
async function startDashboard({
  allowedLogin = "Ada",
  history = memoryHistory(),
  threadsById = new Map<string, Run>(),
}: { allowedLogin?: string; history?: ChatHistoryStore; threadsById?: Map<string, Run> } = {}): Promise<Dashboard> {
  // The public URL must be known before the app is built: listen first, then build it.
  const { server, base, handle } = await listenFirst();
  const staticDir = tmpPath();
  writeFileSync(join(staticDir, "_shell.html"), "<!doctype html><title>shell</title>");
  const settings: DashboardSettings = {
    factories: [
      {
        name: "f",
        redactor: new Redactor(REDACTION),
        definition: Object.assign(load(ENGINE_DEF), {
          workers: new Map(),
          automations: new Map(),
          skills: [],
          sandboxSecrets: [],
        }),
        definitionFiles: snapshotDefinition(load(ENGINE_DEF), (t) => t),
      },
    ],
    publicUrl: base,
    allowedLogin,
    clientId: APP.clientId,
    clientSecret: APP.clientSecret,
    sessionSecret: SESSION_SECRET,
    githubWebUrl: github.url,
    githubApiUrl: github.url,
    staticDir,
    githubAppId: null,
    notifierConfigured: false,
    dataDir: tmpPath(),
  };
  const reply = async (name: string, ...args: Array<unknown>) => {
    calls.push([name, ...args]);
    if (engineReply instanceof Error) throw engineReply;
    return { run: engineReply, ...(engineRecorded === undefined ? {} : { recorded: engineRecorded }) };
  };
  const actions: RunActions = {
    createOperatorRun: () => reply("new-run"),
    sendFollowUp: (id, author, text) => reply("follow-up", id, author, text),
    decideFollowUp: (id, followUp, approve) => reply("decide-follow-up", id, followUp, approve),
    answerRun: (id, answer, stateSeq) => reply("answer", id, answer, stateSeq),
    approveRun: (id, stateSeq) => reply("approve", id, stateSeq),
    declineRun: (id, stateSeq, note) => reply("decline", id, stateSeq, note),
    requestChangesRun: (id, stateSeq, feedback) => reply("request-changes", id, stateSeq, feedback),
    routeRun: (id, stateSeq, route) => reply("route", id, stateSeq, route),
    replyRun: (id, stateSeq, text) => reply("reply", id, stateSeq, text),
    retryRun: (id, note) => reply("retry", id, note),
    stopRun: (id, stateSeq) => reply("stop", id, stateSeq),
    continueRun: (id, stateSeq) => reply("continue", id, stateSeq),
    cancelRun: (id, stateSeq) => reply("cancel", id, stateSeq),
    restartRun: (id, stateSeq) => reply("restart", id, stateSeq),
    rewindRun: (id, step, stateSeq) => reply("rewind", id, step, stateSeq),
    rerunRun: (id, step, stateSeq) => reply("rerun", id, step, stateSeq),
  };
  const access = new MemDb();
  const db = {
    listRuns: async () => [],
    getRun: async () => null,
    states: async () => [],
    stepsForRun: async () => [],
    eventsForRun: async () => [],
    recentSteps: async () => [],
    attachmentsForRun: async () => [],
    stakeSchedules: async () => [],
    stakeGradeHistory: async () => [],
    runThreads: async () => [],
    followUps: async () => [],
    runThread: async () => null,
    runThreadById: async (id: string) => {
      const bound = threadsById.get(id);
      return bound ? { id, created_at: bound.created_at, run: bound } : null;
    },
    runThreadOfRun: async () => null,
    getOrCreateRunThread: async () => null,
    accessRequests: () => access.accessRequests(),
    accessRequest: (login: string) => access.accessRequest(login),
    recordAccessRequest: (user: { login: string; name: string; avatar_url: string }) =>
      access.recordAccessRequest(user),
    decideAccessRequest: (login: string, decision: "approved" | "denied") =>
      access.decideAccessRequest(login, decision),
  };
  handle(createDashboardApp(settings, { db, actions, chat: { history, agent: new EchoAgent() } }));
  const dashboard = { base, server };
  started.push(dashboard);
  return dashboard;
}

beforeEach(async () => {
  github = await startGitHubFake(APP, [
    { login: "ada", name: "Ada" },
    { login: "bob", name: "Bob" },
  ]);
  calls = [];
  EchoAgent.runs = [];
  engineReply = run();
  engineRecorded = undefined;
  base = (await startDashboard()).base;
});

afterEach(async () => {
  for (const { server } of started.splice(0)) {
    server.closeAllConnections();
    await new Promise((r) => {
      server.close(r);
    });
  }
  await github.stop();
});

/** A session cookie for `login`, through the real sign-in flow against the GitHub fake. */
async function signIn(login = "ada", at = base): Promise<string> {
  const start = await fetch(`${at}/auth/signin?next=/`, { redirect: "manual" });
  const signinCookie = start.headers.getSetCookie()[0]!.split(";")[0]!;
  const authorize = new URL(start.headers.get("location")!);
  const grant = new URL(`${github.url}/login/oauth/authorize/grant`);
  for (const k of ["client_id", "redirect_uri", "state"]) grant.searchParams.set(k, authorize.searchParams.get(k)!);
  grant.searchParams.set("login", login);
  const callbackUrl = (await fetch(grant, { redirect: "manual" })).headers.get("location")!;
  const callback = await fetch(callbackUrl, { redirect: "manual", headers: { Cookie: signinCookie } });
  return callback.headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-factory_session="))!
    .split(";")[0]!;
}

const post = (path: string, body: unknown, cookie = "", at = base) =>
  fetch(at + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });

describe("operator actions", () => {
  test("approving a run's plan needs a session and leaves the run alone without one", async () => {
    const r = await post("/api/dashboard/runs/run-1/approve", { stateSeq: 3 });
    expect(r.status).toBe(401);
    expect(calls).toEqual([]);
  });

  test("approving moves the run through the engine and returns the run as it is now", async () => {
    engineReply = run({ state: "implement" });
    const r = await post("/api/dashboard/runs/run-1/approve", { stateSeq: 3 }, await signIn());
    expect(r.status).toBe(200);
    expect(calls).toEqual([["approve", "run-1", 3]]);
    const body = (await r.json()) as RunActionResult;
    expect(body.run).toMatchObject({ id: "run-1", state: "implement", issue: { ref: "acme/app#12", number: 12 } });
  });

  test.each([
    ["not_found", 404],
    ["wrong_state", 409],
    ["invalid", 400],
  ] as const)("an engine refusal of kind %s answers %i with the engine's reason", async (kind, status) => {
    engineReply = new RunActionError(kind, `refused: ${kind}`);
    const r = await post("/api/dashboard/runs/run-1/approve", { stateSeq: 3 }, await signIn());
    expect(r.status).toBe(status);
    expect(await r.json()).toEqual({ error: `refused: ${kind}` });
  });

  test("answering passes the operator's answer to the engine", async () => {
    const r = await post(
      "/api/dashboard/runs/run-1/answer",
      { answer: "Include hidden columns.", stateSeq: 3 },
      await signIn(),
    );
    expect(r.status).toBe(200);
    expect(calls).toEqual([["answer", "run-1", "Include hidden columns.", 3]]);
  });

  test("approving and requesting changes must name the plan's gate: a body without a whole-number stateSeq is refused before the engine sees it", async () => {
    const cookie = await signIn();
    for (const stateSeq of [undefined, "3", 3.5, -1, null]) {
      expect((await post("/api/dashboard/runs/run-1/approve", { stateSeq }, cookie)).status).toBe(400);
      expect(
        (await post("/api/dashboard/runs/run-1/request-changes", { stateSeq, feedback: "x" }, cookie)).status,
      ).toBe(400);
    }
    expect((await post("/api/dashboard/runs/run-1/approve", {}, cookie)).status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("an answer must name the stateSeq of the questions it answers: a body without a whole-number stateSeq is refused before the engine sees it", async () => {
    const cookie = await signIn();
    for (const stateSeq of [undefined, "3", 3.5, -1, null]) {
      expect((await post("/api/dashboard/runs/run-1/answer", { answer: "x", stateSeq }, cookie)).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  test("an answer that is not a string is refused before the engine sees it", async () => {
    const cookie = await signIn();
    for (const body of [{}, { answer: 42 }, "Include hidden columns."]) {
      const r = await post("/api/dashboard/runs/run-1/answer", body, cookie);
      expect(r.status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  test("requesting changes passes the operator's feedback to the engine, and refuses a body without it", async () => {
    engineReply = run({ state: "plan" });
    const cookie = await signIn();
    const r = await post(
      "/api/dashboard/runs/run-1/request-changes",
      { stateSeq: 3, feedback: "Split the migration." },
      cookie,
    );
    expect(r.status).toBe(200);
    expect(((await r.json()) as RunActionResult).run).toMatchObject({ id: "run-1", state: "plan" });
    for (const body of [{ stateSeq: 3 }, { stateSeq: 3, feedback: 42 }, "Split the migration."])
      expect((await post("/api/dashboard/runs/run-1/request-changes", body, cookie)).status).toBe(400);
    expect((await post("/api/dashboard/runs/run-1/request-changes", { stateSeq: 3, feedback: "x" })).status).toBe(401);
    expect(calls).toEqual([["request-changes", "run-1", 3, "Split the migration."]]);
  });

  test("retrying passes the optional note to the engine and returns the new run", async () => {
    engineReply = run({ id: "run-2", state: "RECEIVED" });
    const cookie = await signIn();
    const withNote = await post("/api/dashboard/runs/run-1/retry", { note: "Use the v2 client." }, cookie);
    expect(withNote.status).toBe(200);
    expect(((await withNote.json()) as RunActionResult).run).toMatchObject({ id: "run-2", state: "RECEIVED" });
    expect((await post("/api/dashboard/runs/run-1/retry", {}, cookie)).status).toBe(200);
    expect((await post("/api/dashboard/runs/run-1/retry", { note: 7 }, cookie)).status).toBe(400);
    expect(calls).toEqual([
      ["retry", "run-1", "Use the v2 client."],
      ["retry", "run-1", undefined],
    ]);
  });

  test("retrying without a body, or with an empty one, is a retry without a note", async () => {
    const cookie = await signIn();
    const bare = (headers: Record<string, string> = {}) =>
      fetch(`${base}/api/dashboard/runs/run-1/retry`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: base, ...headers },
      });
    expect((await bare()).status).toBe(200);
    expect((await bare({ "Content-Type": "application/json" })).status).toBe(200);
    // A body that is there but is not an object is still refused.
    const malformed = await fetch(`${base}/api/dashboard/runs/run-1/retry`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: base, "Content-Type": "application/json" },
      body: "[",
    });
    expect(malformed.status).toBe(400);
    expect(calls).toEqual([
      ["retry", "run-1", undefined],
      ["retry", "run-1", undefined],
    ]);
  });

  test("the result says whether the operator's words were recorded on the issue, so the approval card can show a failed post", async () => {
    const cookie = await signIn();
    const recorded = async (path: string, body: unknown) =>
      ((await (await post(path, body, cookie)).json()) as RunActionResult).recorded;
    engineRecorded = false;
    expect(await recorded("/api/dashboard/runs/run-1/answer", { answer: "x", stateSeq: 3 })).toBe(false);
    expect(await recorded("/api/dashboard/runs/run-1/retry", { note: "x" })).toBe(false);
    engineRecorded = true;
    expect(await recorded("/api/dashboard/runs/run-1/answer", { answer: "x", stateSeq: 3 })).toBe(true);
    // Nothing to record (approve, retry without a note): the field is absent.
    engineRecorded = undefined;
    expect(await recorded("/api/dashboard/runs/run-1/approve", { stateSeq: 3 })).toBeUndefined();
  });

  test("answering and retrying need a session too", async () => {
    expect((await post("/api/dashboard/runs/run-1/answer", { answer: "x" })).status).toBe(401);
    expect((await post("/api/dashboard/runs/run-1/retry", {})).status).toBe(401);
    expect(calls).toEqual([]);
  });
});

describe("cross-site requests", () => {
  /** What a hostile page's form can send: a simple cross-site POST, with the operator's cookie attached. */
  const forged = (path: string, origin: string | null, cookie: string, type = "text/plain") =>
    fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": type, ...(origin ? { Origin: origin } : {}), Cookie: cookie },
      body: JSON.stringify({ answer: "x", note: "x" }),
    });

  test.each([
    "/api/dashboard/runs/run-1/approve",
    "/api/dashboard/runs/run-1/answer",
    "/api/dashboard/runs/run-1/retry",
    "/api/dashboard/runs/run-1/request-changes",
    "/api/dashboard/chat/history/thread-1",
    "/api/dashboard/chat/agent/factory/run",
  ])("a cross-origin form POST to %s is refused and nothing runs", async (path) => {
    const cookie = await signIn();
    for (const type of ["text/plain", "application/x-www-form-urlencoded"]) {
      expect((await forged(path, "https://evil.example", cookie, type)).status).toBe(403);
    }
    expect((await forged(path, null, cookie)).status).toBe(403);
    expect(calls).toEqual([]);
    expect(EchoAgent.runs).toEqual([]);
  });

  test("the dashboard's own origin is accepted", async () => {
    const r = await fetch(`${base}/api/dashboard/runs/run-1/answer`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", Origin: base, Cookie: await signIn() },
      body: JSON.stringify({ answer: "Include hidden columns.", stateSeq: 3 }),
    });
    expect(r.status).toBe(200);
    expect(calls).toEqual([["answer", "run-1", "Include hidden columns.", 3]]);
  });
});

describe("chat history", () => {
  const item = (id: string, text: string, parentId: string | null = null): ChatHistoryItem => ({
    message: { id, role: "user", content: [{ type: "text", text }], createdAt: "2026-11-20T09:00:00.000Z" },
    parentId,
  });
  const get = (path: string, cookie = "", at = base) => fetch(at + path, { headers: cookie ? { Cookie: cookie } : {} });

  test("a save the store refuses answers 409, so the tab loads what is stored", async () => {
    const refusing = (await startDashboard({ history: { ...memoryHistory(), append: async () => false } })).base;
    const r = await post(
      "/api/dashboard/chat/history/thread-1",
      item("m1", "hi"),
      await signIn("ada", refusing),
      refusing,
    );
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toContain("different action result");
  });

  test("what the client appends to a thread loads back in order, with its head", async () => {
    const cookie = await signIn();
    expect((await post("/api/dashboard/chat/history/thread-1", item("m1", "What needs me?"), cookie)).status).toBe(204);
    expect((await post("/api/dashboard/chat/history/thread-1", item("m2", "Retry run-1", "m1"), cookie)).status).toBe(
      204,
    );
    const r = await get("/api/dashboard/chat/history/thread-1", cookie);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      headId: "m2",
      messages: [item("m1", "What needs me?"), item("m2", "Retry run-1", "m1")],
    });
  });

  test("a message whose parent was never stored is refused, so a thread holds no orphan", async () => {
    const cookie = await signIn();
    const reply = {
      ...item("a1", "an answer", "u-lost"),
      message: {
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "an answer" }],
        createdAt: "2026-11-20T09:00:01.000Z",
      },
    };
    const r = await post("/api/dashboard/chat/history/thread-1", reply, cookie);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toContain("parent");
    expect(await (await get("/api/dashboard/chat/history/thread-1", cookie)).json()).toEqual({
      headId: null,
      messages: [],
    });
    // Its parent stored, the same reply is kept.
    expect((await post("/api/dashboard/chat/history/thread-1", item("u-lost", "a question"), cookie)).status).toBe(204);
    expect((await post("/api/dashboard/chat/history/thread-1", reply, cookie)).status).toBe(204);
  });

  test("a thread nothing was appended to loads empty", async () => {
    expect(await (await get("/api/dashboard/chat/history/never-used", await signIn())).json()).toEqual({
      headId: null,
      messages: [],
    });
  });

  test("reading and appending need a session", async () => {
    expect((await get("/api/dashboard/chat/history/thread-1")).status).toBe(401);
    expect((await post("/api/dashboard/chat/history/thread-1", item("m1", "hi"))).status).toBe(401);
  });

  test("an item without a message id, or a malformed thread id, is refused", async () => {
    const cookie = await signIn();
    expect(
      (await post("/api/dashboard/chat/history/thread-1", { message: { role: "user" }, parentId: null }, cookie))
        .status,
    ).toBe(400);
    expect(
      (await post("/api/dashboard/chat/history/thread-1", { message: { id: "m1" }, parentId: 3 }, cookie)).status,
    ).toBe(400);
    expect((await get(`/api/dashboard/chat/history/${"x".repeat(200)}`, cookie)).status).toBe(400);
    expect((await get("/api/dashboard/chat/history/a%2Fb", cookie)).status).toBe(400);
  });

  test("a thread belongs to the login that wrote it: another allowed login's same thread id reads nothing", async () => {
    // The operator changes FACTORY_DASHBOARD_LOGIN; the new login guesses the old thread id.
    const history = memoryHistory();
    const ada = await startDashboard({ allowedLogin: "ada", history });
    await post("/api/dashboard/chat/history/thread-1", item("m1", "secret plans"), await signIn("ada", ada.base)).then(
      (r) => expect(r.status).toBe(204),
    );
    const bob = await startDashboard({ allowedLogin: "bob", history });
    const r = await get("/api/dashboard/chat/history/thread-1", await signIn("bob", bob.base), bob.base);
    expect(await r.json()).toEqual({ headId: null, messages: [] });
  });
});

describe("the chat agent endpoint", () => {
  const input = (threadId: string) => ({
    threadId,
    runId: `run-${threadId}`,
    messages: [{ id: "u1", role: "user", content: "What needs me?" }],
    tools: [],
    context: [],
    state: {},
    forwardedProps: {},
  });
  const runAgent = (threadId: string, cookie = "", at = base) =>
    fetch(`${at}/api/dashboard/chat/agent/factory/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(input(threadId)),
    });

  test("streams the agent's answer to the signed-in operator", async () => {
    const r = await runAgent("thread-a", await signIn());
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    expect(await r.text()).toContain("Two runs need you.");
    expect(EchoAgent.runs.map((i) => i.threadId)).toEqual(["thread-a"]);
  });

  test("without a session nothing runs, and no chat route answers", async () => {
    expect((await runAgent("thread-a")).status).toBe(401);
    expect((await fetch(`${base}/api/dashboard/chat/info`)).status).toBe(401);
    expect(EchoAgent.runs).toEqual([]);
  });

  test("the operator's login owns the thread: the runtime lists it for them", async () => {
    const cookie = await signIn();
    await (await runAgent("thread-owned", cookie)).text();
    const r = await fetch(`${base}/api/dashboard/chat/threads?agentId=factory`, { headers: { Cookie: cookie } });
    expect(r.status).toBe(200);
    expect(JSON.stringify(await r.json())).toContain("thread-owned");
  });

  test("an approved member can run operator actions and chat just like the owner", async () => {
    const ada = await signIn("ada");
    // Seed bob as approved via a pending sign-in then owner approval on the HTTP API.
    const start = await fetch(`${base}/auth/signin?next=/`, { redirect: "manual" });
    const signinCookie = start.headers.getSetCookie()[0]!.split(";")[0]!;
    const authorize = new URL(start.headers.get("location")!);
    const grant = new URL(`${github.url}/login/oauth/authorize/grant`);
    for (const k of ["client_id", "redirect_uri", "state"]) grant.searchParams.set(k, authorize.searchParams.get(k)!);
    grant.searchParams.set("login", "bob");
    const callbackUrl = (await fetch(grant, { redirect: "manual" })).headers.get("location")!;
    await fetch(callbackUrl, { redirect: "manual", headers: { Cookie: signinCookie } });
    expect((await post("/api/dashboard/access-requests/bob/approve", {}, ada)).status).toBe(200);

    const bob = await signIn("bob");
    expect((await post("/api/dashboard/runs/run-1/approve", { stateSeq: 3 }, bob)).status).toBe(200);
    const chat = await runAgent("thread-member", bob);
    expect(chat.status).toBe(200);
    expect(await chat.text()).toContain("Two runs need you.");
  });
});

describe("Stop and Continue HTTP routes", () => {
  test("owner and approved member can stop and continue a run; unauthenticated and pending users are rejected", async () => {
    const ada = await signIn("ada");

    // Unauthenticated -> 401
    expect((await post("/api/dashboard/runs/run-1/stop", {})).status).toBe(401);
    expect((await post("/api/dashboard/runs/run-1/continue", {})).status).toBe(401);

    // Pending access request user (carol) -> 401
    const startCarol = await fetch(`${base}/auth/signin?next=/`, { redirect: "manual" });
    const signinCarol = startCarol.headers.getSetCookie()[0]!.split(";")[0]!;
    const authCarol = new URL(startCarol.headers.get("location")!);
    const grantCarol = new URL(`${github.url}/login/oauth/authorize/grant`);
    for (const k of ["client_id", "redirect_uri", "state"])
      grantCarol.searchParams.set(k, authCarol.searchParams.get(k)!);
    grantCarol.searchParams.set("login", "carol");
    const cbCarol = (await fetch(grantCarol, { redirect: "manual" })).headers.get("location")!;
    const resCarol = await fetch(cbCarol, { redirect: "manual", headers: { Cookie: signinCarol } });
    const carolCookie = resCarol.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    expect((await post("/api/dashboard/runs/run-1/stop", {}, carolCookie)).status).toBe(401);
    expect((await post("/api/dashboard/runs/run-1/continue", {}, carolCookie)).status).toBe(401);

    // Owner stop & continue
    engineReply = run({ state: "STOPPED", resume_state: "implement" });
    const rStop = await post("/api/dashboard/runs/run-1/stop", { stateSeq: 2 }, ada);
    expect(rStop.status).toBe(200);
    expect(await rStop.json()).toMatchObject({ run: { id: "run-1", state: "STOPPED", stateClass: "stopped" } });
    expect(calls.at(-1)).toEqual(["stop", "run-1", 2]);

    // Approved member (bob) continue without body
    const startBob = await fetch(`${base}/auth/signin?next=/`, { redirect: "manual" });
    const signinBob = startBob.headers.getSetCookie()[0]!.split(";")[0]!;
    const authBob = new URL(startBob.headers.get("location")!);
    const grantBob = new URL(`${github.url}/login/oauth/authorize/grant`);
    for (const k of ["client_id", "redirect_uri", "state"]) grantBob.searchParams.set(k, authBob.searchParams.get(k)!);
    grantBob.searchParams.set("login", "bob");
    const cbBob = (await fetch(grantBob, { redirect: "manual" })).headers.get("location")!;
    await fetch(cbBob, { redirect: "manual", headers: { Cookie: signinBob } });
    expect((await post("/api/dashboard/access-requests/bob/approve", {}, ada)).status).toBe(200);
    const bob = await signIn("bob");

    engineReply = run({ state: "implement", resume_state: null });
    const rCont = await post("/api/dashboard/runs/run-1/continue", {}, bob);
    expect(rCont.status).toBe(200);
    expect(await rCont.json()).toMatchObject({ run: { id: "run-1", state: "implement", stateClass: "running" } });
    expect(calls.at(-1)).toEqual(["continue", "run-1", undefined]);
  });

  test("stop and continue map invalid body to 400, missing run to 404, and wrong state or state_seq conflict to 409", async () => {
    const ada = await signIn("ada");
    expect((await post("/api/dashboard/runs/run-1/stop", { stateSeq: "bad" }, ada)).status).toBe(400);
    expect((await post("/api/dashboard/runs/run-1/continue", { stateSeq: -1 }, ada)).status).toBe(400);

    engineReply = new RunActionError("not_found", "no run run-missing");
    expect((await post("/api/dashboard/runs/run-missing/stop", {}, ada)).status).toBe(404);
    expect((await post("/api/dashboard/runs/run-missing/continue", {}, ada)).status).toBe(404);

    engineReply = new RunActionError("wrong_state", "cannot stop run run-1: it changed state");
    expect((await post("/api/dashboard/runs/run-1/stop", { stateSeq: 1 }, ada)).status).toBe(409);
    expect((await post("/api/dashboard/runs/run-1/continue", { stateSeq: 1 }, ada)).status).toBe(409);
  });
});

describe("Cancel and Restart HTTP routes", () => {
  test("owner and approved member can cancel and restart a run; unauthenticated and pending users are rejected", async () => {
    // result verification
    const ada = await signIn("ada");

    // Unauthenticated -> 401
    expect((await post("/api/dashboard/runs/run-1/cancel", {})).status).toBe(401);
    expect((await post("/api/dashboard/runs/run-1/restart", {})).status).toBe(401);

    // Pending access request user (carol) -> 401
    const startCarol = await fetch(`${base}/auth/signin?next=/`, { redirect: "manual" });
    const signinCarol = startCarol.headers.getSetCookie()[0]!.split(";")[0]!;
    const authCarol = new URL(startCarol.headers.get("location")!);
    const grantCarol = new URL(`${github.url}/login/oauth/authorize/grant`);
    for (const k of ["client_id", "redirect_uri", "state"])
      grantCarol.searchParams.set(k, authCarol.searchParams.get(k)!);
    grantCarol.searchParams.set("login", "carol");
    const cbCarol = (await fetch(grantCarol, { redirect: "manual" })).headers.get("location")!;
    const resCarol = await fetch(cbCarol, { redirect: "manual", headers: { Cookie: signinCarol } });
    const carolCookie = resCarol.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    expect((await post("/api/dashboard/runs/run-1/cancel", {}, carolCookie)).status).toBe(401);
    expect((await post("/api/dashboard/runs/run-1/restart", {}, carolCookie)).status).toBe(401);

    // Owner cancel
    engineReply = run({ state: "CANCELLED" });
    const rCancel = await post("/api/dashboard/runs/run-1/cancel", { stateSeq: 2 }, ada);
    expect(rCancel.status).toBe(200);
    expect(await rCancel.json()).toMatchObject({ run: { id: "run-1", state: "CANCELLED", stateClass: "cancelled" } });
    expect(calls.at(-1)).toEqual(["cancel", "run-1", 2]);

    // Approved member (bob) restart
    const startBob = await fetch(`${base}/auth/signin?next=/`, { redirect: "manual" });
    const signinBob = startBob.headers.getSetCookie()[0]!.split(";")[0]!;
    const authBob = new URL(startBob.headers.get("location")!);
    const grantBob = new URL(`${github.url}/login/oauth/authorize/grant`);
    for (const k of ["client_id", "redirect_uri", "state"]) grantBob.searchParams.set(k, authBob.searchParams.get(k)!);
    grantBob.searchParams.set("login", "bob");
    const cbBob = (await fetch(grantBob, { redirect: "manual" })).headers.get("location")!;
    await fetch(cbBob, { redirect: "manual", headers: { Cookie: signinBob } });
    expect((await post("/api/dashboard/access-requests/bob/approve", {}, ada)).status).toBe(200);
    const bob = await signIn("bob");

    engineReply = run({ id: "run-2", state: "triage" });
    const rRestart = await post("/api/dashboard/runs/run-1/restart", {}, bob);
    expect(rRestart.status).toBe(200);
    expect(await rRestart.json()).toMatchObject({ run: { id: "run-2", state: "triage", stateClass: "running" } });
    expect(calls.at(-1)).toEqual(["restart", "run-1", undefined]);
  });

  test("cancel and restart map invalid body to 400, missing run to 404, and terminal run or state_seq conflict to 409", async () => {
    // result verification
    const ada = await signIn("ada");
    expect((await post("/api/dashboard/runs/run-1/cancel", { stateSeq: "bad" }, ada)).status).toBe(400);
    expect((await post("/api/dashboard/runs/run-1/restart", { stateSeq: -1 }, ada)).status).toBe(400);

    engineReply = new RunActionError("not_found", "no run run-missing");
    expect((await post("/api/dashboard/runs/run-missing/cancel", {}, ada)).status).toBe(404);
    expect((await post("/api/dashboard/runs/run-missing/restart", {}, ada)).status).toBe(404);

    engineReply = new RunActionError("wrong_state", "cannot cancel run run-1: it is already CANCELLED");
    expect((await post("/api/dashboard/runs/run-1/cancel", { stateSeq: 1 }, ada)).status).toBe(409);
    expect((await post("/api/dashboard/runs/run-1/restart", { stateSeq: 1 }, ada)).status).toBe(409);
  });
});

describe("Run Thread 423 chat lock at wait states", () => {
  test.each(["NEEDS_INFO", "AWAIT_PLAN_APPROVAL", "gate:approve-plan"])(
    "refuses user history append and agent turns with 423 when the bound run waits in %s",
    async (state) => {
      // result verification
      const threadsById = new Map<string, Run>([["thread-gate", run({ id: "run-gate", state })]]);
      const { base: gateBase } = await startDashboard({ threadsById });
      const cookie = await signIn("Ada", gateBase);
      const headers = { Cookie: cookie, "Content-Type": "application/json", [RUN_THREAD_FACTORY_HEADER]: "f" };

      const historyRes = await fetch(`${gateBase}/api/dashboard/chat/history/thread-gate`, {
        method: "POST",
        headers,
        body: JSON.stringify({ message: { id: "u1", role: "user", content: [] }, parentId: null }),
      });
      expect(historyRes.status).toBe(423);

      const agentRes = await fetch(`${gateBase}/api/dashboard/chat/agent/factory/run`, {
        method: "POST",
        headers: { ...headers, Accept: "text/event-stream" },
        body: JSON.stringify({
          threadId: "thread-gate",
          runId: "ag-1",
          messages: [{ id: "u1", role: "user", content: "hello" }],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        }),
      });
      expect(agentRes.status).toBe(423);
      expect(EchoAgent.runs).toEqual([]);
    },
  );
});
