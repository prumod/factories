/**
 * The dashboard chat's two stores, on the backend database. Each is a small interface the chat
 * libraries define; the HTTP routes (history) and the agent adapter (bindings) use them. Both
 * redact what they store (CODING_STANDARDS.md, Secrets): messages carry tool args and results.
 */
import type { SessionBinding, SessionBindingStore } from "@ag-ui/claude-agent-sdk";

import type { ChatHistory, ChatHistoryItem } from "@factory/api";

import type { TextRedactor } from "./ctx.js";
import type { Db } from "./db.js";
import { redactJson } from "./redact.js";

export interface ChatHistoryStore {
  /** Messages of a thread, oldest first; headId is the last one. */
  load(threadId: string): Promise<ChatHistory>;
  /** Store a message. Appending an id again replaces its content and keeps its position. */
  append(threadId: string, item: ChatHistoryItem): Promise<void>;
}

/** `value` with every string in it redacted. */
function redacted<T>(value: T, redactor: TextRedactor): T {
  return redactJson(value, (t) => redactor.text(t)) as T;
}

export function chatHistory(db: Db, redactor: TextRedactor): ChatHistoryStore {
  return {
    async load(threadId) {
      const messages = await db.chatMessages(threadId);
      return { headId: messages.at(-1)?.message.id ?? null, messages };
    },
    async append(threadId, item) {
      await db.appendChatMessage(threadId, redacted(item, redactor));
    },
  };
}

/**
 * The `store` of ClaudeAgentAdapter's `sessionRecovery`: thread id to session and pending approval.
 * `delete` is the chat's own: a thread whose resume failed starts over (chat.ts FactoryChatAgent).
 */
export interface ChatSessionBindings extends SessionBindingStore {
  delete(threadId: string): Promise<void>;
}

export function sessionBindings(db: Db, redactor: TextRedactor): ChatSessionBindings {
  return {
    async load(threadId) {
      return ((await db.loadChatSessionBinding(threadId)) as SessionBinding | null) ?? undefined;
    },
    async save(threadId, binding) {
      await db.saveChatSessionBinding(threadId, redacted(binding, redactor));
    },
    async delete(threadId) {
      await db.deleteChatSessionBinding(threadId);
    },
  };
}
