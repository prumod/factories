/**
 * The dashboard chat's two stores, on the backend database. Each is a small interface the chat
 * libraries define; the HTTP routes (history) and the agent adapter (bindings) use them.
 */
import type { SessionBinding, SessionBindingStore } from "@ag-ui/claude-agent-sdk";

import type { Db } from "./db.js";

type Dict = Record<string, any>;

/**
 * What assistant-ui's ThreadHistoryAdapter passes to `append` (ExportedMessageRepositoryItem) as
 * JSON. `message` is a ThreadMessage with `createdAt` as an ISO string: the client revives it as a
 * Date on load, the store keeps it as data.
 */
export interface ChatHistoryItem {
  message: Dict & { id: string };
  parentId: string | null;
  runConfig?: Dict;
}

/** What the adapter's `load` returns (ExportedMessageRepository) as JSON. */
export interface ChatHistory {
  headId: string | null;
  messages: ChatHistoryItem[];
}

export interface ChatHistoryStore {
  /** Messages of a thread, oldest first; headId is the last one. */
  load(threadId: string): Promise<ChatHistory>;
  /** Store a message. Appending an id again replaces its content and keeps its position. */
  append(threadId: string, item: ChatHistoryItem): Promise<void>;
}

export function chatHistory(db: Db): ChatHistoryStore {
  return {
    async load(threadId) {
      const rows = await db.chatMessages(threadId);
      const messages = rows.map((r): ChatHistoryItem => {
        const item: ChatHistoryItem = { parentId: r.parent_id, message: r.message as ChatHistoryItem["message"] };
        if (r.run_config) item.runConfig = r.run_config;
        return item;
      });
      return { headId: messages.at(-1)?.message.id ?? null, messages };
    },
    async append(threadId, item) {
      await db.appendChatMessage(threadId, item.message.id, item.parentId, item.message, item.runConfig ?? null);
    },
  };
}

/** The `store` of ClaudeAgentAdapter's `sessionRecovery`: thread id to session and pending approval. */
export function sessionBindings(db: Db): SessionBindingStore {
  return {
    async load(threadId) {
      return ((await db.chatSessionBinding(threadId)) as SessionBinding | null) ?? undefined;
    },
    async save(threadId, binding) {
      await db.saveChatSessionBinding(threadId, binding);
    },
  };
}
