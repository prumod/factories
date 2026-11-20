/**
 * The chat's connection to the backend (apps/backend/src/chat-routes.ts): the AG-UI agent that
 * streams the model's turns, with a Stop that reaches the server, and the history assistant-ui
 * keeps of the conversation.
 */
import { HttpAgent } from "@ag-ui/client";
import type { ThreadHistoryAdapter, ThreadMessage, ToolCallMessagePart } from "@assistant-ui/react";
import type { ChatHistory, ChatHistoryItem } from "@factory/api";
import { ACTION_TOOLS, CHAT_AGENT } from "@factory/api/chat";
import { createContext } from "react";

import { DASHBOARD_API, SignedOut } from "@/lib/api";

const CHAT_API = `${DASHBOARD_API}/chat`;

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

type HistoryItem = Parameters<ThreadHistoryAdapter["append"]>[0];

/**
 * Where a reply stands on its action calls (run-actions.tsx), as one comparable value: "decided"
 * once every call has its result, else "paused", with the ids of the calls that have one. Null for
 * a message without action calls.
 */
export function actionCallsState(message: Pick<ThreadMessage, "role" | "content">): string | null {
  if (message.role !== "assistant") return null;
  const calls = message.content.filter((p): p is ToolCallMessagePart => p.type === "tool-call" && Object.hasOwn(ACTION_TOOLS, p.toolName));
  if (calls.length === 0) return null;
  const answered = calls.filter((c) => c.result !== undefined).map((c) => c.toolCallId);
  return `${answered.length === calls.length ? "decided" : "paused"}:${answered.join(",")}`;
}

/** The conversation's history, with what the action cards need to keep their reply in it. */
export interface ChatHistoryAdapter extends ThreadHistoryAdapter {
  /**
   * Stores a reply with action calls when where it stands on them (actionCallsState) changed since
   * the backend last got it. The AG-UI runtime (react-ag-ui 0.1.11) stores a reply paused on an
   * interrupt or an approval gate, but never one paused on a frontend tool call, nor that reply once
   * its calls have their results. Paused, the reply is stored as it is, so a reload shows its cards
   * still waiting and the run resumes once they are decided; decided (every call has its result), it
   * is stored complete, so a reload shows the outcomes and does not resume. Resolves at once when
   * nothing changed; rejects when the backend did not store it.
   */
  keepReply(parentId: string | null, message: ThreadMessage): Promise<void>;
}

/**
 * The conversation as the backend stores it. `update` is `append` again: the backend replaces a
 * message it holds by its id, so a turn paused on an approval is stored, then stored again once
 * the operator decides.
 */
export function chatHistory(threadId: string): ChatHistoryAdapter {
  /** What the backend holds of each reply with action calls (actionCallsState), by message id: loaded, or sent. */
  const held = new Map<string, string>();
  const save = async (item: HistoryItem) => {
    const { id } = item.message;
    const before = held.get(id);
    const state = actionCallsState(item.message);
    if (state !== null) held.set(id, state);
    try {
      await send(threadId, item as unknown as ChatHistoryItem);
    } catch (e) {
      if (state !== null && held.get(id) === state) {
        if (before === undefined) held.delete(id);
        else held.set(id, before);
      }
      throw e;
    }
  };
  return {
    async load() {
      const r = await fetch(`${CHAT_API}/history/${encodeURIComponent(threadId)}`, { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (r.status === 401) throw new SignedOut();
      if (!r.ok) throw new Error(`loading the chat failed: ${r.status}`);
      const history = (await r.json()) as ChatHistory;
      // JSON has no dates: assistant-ui needs createdAt as one.
      const messages = history.messages.map(({ parentId, message }) => ({ parentId, message: { ...message, createdAt: new Date(message.createdAt as string) } as unknown as ThreadMessage }));
      for (const { message } of messages) {
        const state = actionCallsState(message);
        if (state !== null) held.set(message.id, state);
      }
      return { headId: history.headId, messages };
    },
    append: save,
    update: save,
    keepReply(parentId, message) {
      const state = actionCallsState(message);
      if (state === null || held.get(message.id) === state) return Promise.resolve();
      const { id, createdAt, role, content, metadata } = message;
      const status = state.startsWith("decided") ? ({ type: "complete", reason: "unknown" } as const) : message.status;
      return save({ parentId, message: { id, createdAt, role, content, metadata, status } as ThreadMessage });
    },
  };
}

/** The conversation's history, for the replies that hold action calls (kept-reply.tsx KeptReply). */
export const ChatHistoryContext = createContext<ChatHistoryAdapter | null>(null);

const THREAD_KEY = "factory.chat.thread";

/**
 * The conversation's thread id. v1 has one conversation per browser: the id is made once and kept
 * in localStorage, so another browser, or this one with its site data cleared, starts an empty one
 * (docs/running.md, "Dashboard (optional)"). Without storage (private window, blocked site data)
 * each visit starts a new conversation.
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
