/**
 * The dashboard chat's HTTP routes, mounted by the dashboard (dashboard.ts) behind its sign-in: the
 * history behind assistant-ui's ThreadHistoryAdapter (load, append), and the chat's AG-UI agent
 * endpoint (the CopilotKit runtime). The agent itself is chat.ts.
 */
import type { AbstractAgent } from "@ag-ui/client";
import { CopilotRuntime } from "@copilotkit/runtime/v2";
import { createCopilotHonoHandler } from "@copilotkit/runtime/v2/hono";
import type { ChatHistory, ChatHistoryItem, CurrentUser } from "@factory/api";
import { CHAT_AGENT } from "@factory/api/chat";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";

import type { ChatHistoryStore } from "./chat-store.js";
import { badRequest, isObject, jsonBody } from "./json.js";

export interface ChatServices {
  history: ChatHistoryStore;
  /** The chat's AG-UI agent (chat.ts FactoryChatAgent), served at <base>/agent/CHAT_AGENT/... */
  agent: AbstractAgent;
}

/** What the routes need from the dashboard's sign-in. */
export interface ChatAccess {
  /** The signed-in user of a request, or null. */
  user(c: Context): Promise<CurrentUser | null>;
  /** The dashboard's public origin: the one origin the agent endpoint accepts credentials from. */
  origin: string;
}

/** A thread id the client chose: what assistant-ui and AG-UI generate (UUIDs, nanoids). */
const THREAD_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The key a thread's history is stored under. The client chooses thread ids, so a thread belongs to
 * the login that wrote it: a login reads only its own threads, even with another login's thread id
 * (FACTORY_DASHBOARD_LOGIN changed). THREAD_ID has no ":", so keys of different logins cannot meet.
 */
const historyKey = (login: string, threadId: string) => `${login.toLowerCase()}:${threadId}`;

/** What assistant-ui appends: a message with an id, its parent's id, and optionally its run config. */
function isHistoryItem(v: unknown): v is ChatHistoryItem {
  return isObject(v) && isObject(v.message) && typeof v.message.id === "string" && (v.parentId === null || typeof v.parentId === "string") && (v.runConfig === undefined || isObject(v.runConfig));
}

/** The chat's routes under `base`, every one behind sign-in. */
export function chatRoutes(base: string, chat: ChatServices, access: ChatAccess): Hono<{ Variables: { user: CurrentUser } }> {
  const app = new Hono<{ Variables: { user: CurrentUser } }>({ strict: true });
  /** The signed-in user of each request the runtime handles: it hands identifyUser the request itself. */
  const users = new WeakMap<Request, CurrentUser>();

  app.use(`${base}/*`, async (c, next) => {
    const user = await access.user(c);
    if (!user) return c.json({ error: "sign in required" }, 401);
    c.set("user", user);
    users.set(c.req.raw, user);
    await next();
  });

  const thread = (c: Context) => {
    const id = c.req.param("threadId") ?? "";
    return THREAD_ID.test(id) ? id : null;
  };

  app.get(`${base}/history/:threadId`, async (c) => {
    const id = thread(c);
    if (!id) return badRequest(c, "malformed thread id");
    return c.json((await chat.history.load(historyKey(c.var.user.login, id))) satisfies ChatHistory);
  });
  app.post(`${base}/history/:threadId`, async (c) => {
    const id = thread(c);
    if (!id) return badRequest(c, "malformed thread id");
    const item = await jsonBody(c);
    if (!isHistoryItem(item)) return badRequest(c, "the body must be {message: {id: string, ...}, parentId: string | null}");
    const { message, parentId, runConfig } = item;
    const kept = await chat.history.append(historyKey(c.var.user.login, id), { message, parentId, ...(runConfig ? { runConfig } : {}) });
    if (!kept) return c.json({ error: "this message already has a different action result; load the conversation again" }, 409);
    return c.body(null, 204);
  });

  // The runtime keeps each thread for the user identifyUser names, so a thread id works only for the
  // login that started it.
  const runtime = new CopilotRuntime({
    agents: { [CHAT_AGENT]: chat.agent },
    identifyUser: async (request) => {
      const user = users.get(request);
      if (!user) throw new HTTPException(401, { message: "sign in required" });
      return { id: user.login.toLowerCase(), name: user.name };
    },
  });
  app.route("/", createCopilotHonoHandler({ runtime, basePath: base, cors: { origin: access.origin, credentials: true } }));
  return app;
}
