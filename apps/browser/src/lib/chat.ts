/**
 * The chat's connection to the backend (apps/backend/src/chat-routes.ts): the AG-UI agent that
 * streams the model's turns, with a Stop that reaches the server, and the history assistant-ui
 * keeps of the conversation.
 */
import { HttpAgent } from "@ag-ui/client";
import type { ThreadHistoryAdapter } from "@assistant-ui/react";
import type { ChatHistory, ChatHistoryItem } from "@factory/api";
import { createContext } from "react";

import { DASHBOARD_API, SignedOut } from "@/lib/api";

const CHAT_API = `${DASHBOARD_API}/chat`;
/** The agent's id in the AG-UI routes: chat-routes.ts CHAT_AGENT. */
const CHAT_AGENT = "factory";

/**
 * An HttpAgent whose Stop also stops the server's run. The AG-UI client only aborts its own request:
 * without the stop route the model's turn went on, and the next message failed with "Thread
 * already running" (issue #48, Scope).
 */
class StoppableAgent extends HttpAgent {
  override abortRun(): void {
    void fetch(`${CHAT_API}/agent/${CHAT_AGENT}/stop/${encodeURIComponent(this.threadId)}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).catch(() => undefined);
    super.abortRun();
  }
}

export function chatAgent(threadId: string): HttpAgent {
  return new StoppableAgent({ url: `${CHAT_API}/agent/${CHAT_AGENT}/run`, threadId, headers: { Accept: "text/event-stream" } });
}

async function send(threadId: string, item: ChatHistoryItem): Promise<void> {
  const r = await fetch(`${CHAT_API}/history/${encodeURIComponent(threadId)}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(item),
  });
  if (r.status === 401) throw new SignedOut();
  if (!r.ok) throw new Error(`saving the chat failed: ${r.status}`);
}

/**
 * The conversation as the backend stores it. `update` is `append` again: the backend replaces a
 * message it holds by its id, so a turn paused on an approval is stored, then stored again once
 * the operator decides.
 */
export function chatHistory(threadId: string): ThreadHistoryAdapter {
  const save = (item: Parameters<ThreadHistoryAdapter["append"]>[0]) => send(threadId, item as unknown as ChatHistoryItem);
  return {
    async load() {
      const r = await fetch(`${CHAT_API}/history/${encodeURIComponent(threadId)}`, { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (r.status === 401) throw new SignedOut();
      if (!r.ok) throw new Error(`loading the chat failed: ${r.status}`);
      const history = (await r.json()) as ChatHistory;
      // JSON has no dates: assistant-ui needs createdAt as one.
      const messages = history.messages.map(({ parentId, message }) => ({ parentId, message: { ...message, createdAt: new Date(message.createdAt as string) } }));
      return { headId: history.headId, messages } as unknown as Awaited<ReturnType<ThreadHistoryAdapter["load"]>>;
    },
    append: save,
    update: save,
  };
}

/** The conversation's history, for the approval cards (run-actions.tsx useKeptInHistory). */
export const ChatHistoryContext = createContext<ThreadHistoryAdapter | null>(null);

const THREAD_KEY = "factory.chat.thread";

/**
 * The conversation's thread id. v1 has one conversation per browser: the id is made once and kept.
 * Without storage (private window, blocked site data) each visit starts a new conversation.
 */
export function chatThreadId(): string {
  try {
    const kept = localStorage.getItem(THREAD_KEY);
    if (kept) return kept;
    const id = crypto.randomUUID();
    localStorage.setItem(THREAD_KEY, id);
    return id;
  } catch {
    return crypto.randomUUID();
  }
}
