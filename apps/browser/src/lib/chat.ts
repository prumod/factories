/**
 * The chat's connection to the backend (apps/backend/src/chat-routes.ts): the AG-UI agent that
 * streams the model's turns, with a Stop that reaches the server, and the history assistant-ui
 * keeps of the conversation.
 */
import { HttpAgent } from "@ag-ui/client";
import type { ThreadHistoryAdapter, ThreadMessage, ToolCallMessagePart } from "@assistant-ui/react";
import type { ChatHistory, ChatHistoryItem } from "@factory/api";
import { ACTION_TOOLS, CHAT_AGENT, type ActionToolResult } from "@factory/api/chat";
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

/** Where a reply stands on its action calls (run-actions.tsx). */
export interface ActionCallsState {
  /** Every call has its result. */
  decided: boolean;
  /** The ids of the calls that have their result, in the reply's order. */
  answered: readonly string[];
}

/** Where a reply stands on its action calls; null for a message without action calls. */
export function actionCallsState(message: Pick<ThreadMessage, "role" | "content">): ActionCallsState | null {
  if (message.role !== "assistant") return null;
  const calls = message.content.filter((p): p is ToolCallMessagePart => p.type === "tool-call" && Object.hasOwn(ACTION_TOOLS, p.toolName));
  if (calls.length === 0) return null;
  const answered = calls.filter((c) => c.result !== undefined).map((c) => c.toolCallId);
  return { decided: answered.length === calls.length, answered };
}

const sameState = (a: ActionCallsState | undefined, b: ActionCallsState) =>
  a !== undefined && a.decided === b.decided && a.answered.length === b.answered.length && a.answered.every((id, i) => id === b.answered[i]);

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
  /**
   * Calls `listener` each time another tab of this browser stored a message of this conversation
   * (one conversation per browser: chatThreadId). Returns the unsubscribe.
   */
  onSavedElsewhere(listener: () => void): () => void;
  /** A save of this tab is on its way to the backend. */
  isSaving(): boolean;
  /** Stops telling other tabs about this tab's saves. */
  close(): void;
}

/** A reply whose run failed before it said anything. */
const isEmptyFailure = (m: Pick<ThreadMessage, "role" | "content" | "status">) => m.role === "assistant" && m.status?.type === "incomplete" && m.status.reason === "error" && m.content.length === 0;

/**
 * The conversation as the backend stores it. `update` is `append` again: the backend replaces a
 * message it holds by its id, so a turn paused on an approval is stored, then stored again once
 * the operator decides.
 */
export function chatHistory(threadId: string): ChatHistoryAdapter {
  /** What the backend holds of each reply with action calls (actionCallsState), by message id: loaded, or sent. */
  const held = new Map<string, ActionCallsState>();
  /** Records that the backend holds `message` (when it has action calls); returns what it held before, to undo. */
  const hold = (message: Pick<ThreadMessage, "id" | "role" | "content">): (() => void) => {
    const state = actionCallsState(message);
    if (state === null) return () => undefined;
    const before = held.get(message.id);
    held.set(message.id, state);
    return () => {
      // A later save of the same message with another state may have replaced it meanwhile: keep that one.
      if (!sameState(held.get(message.id), state)) return;
      if (before === undefined) held.delete(message.id);
      else held.set(message.id, before);
    };
  };
  // The tabs of one browser share the conversation: each tells the others what it stored. A channel
  // does not hear its own posts, so this tab's own saves never reach its listeners.
  const tabs = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(`factory.chat.${threadId}`);
  let saving = 0;
  /** Another tab stored a message since this tab last loaded the conversation. */
  let behind = false;
  tabs?.addEventListener("message", () => (behind = true));
  const save = async (item: HistoryItem) => {
    // The backend's head is the last message stored: a run that failed with nothing to show, in a tab
    // that is behind, would hide what the other tab stored since.
    if (behind && isEmptyFailure(item.message)) return;
    const undo = hold(item.message);
    saving++;
    try {
      await send(threadId, item as unknown as ChatHistoryItem);
    } catch (e) {
      undo();
      throw e;
    } finally {
      saving--;
    }
    try {
      tabs?.postMessage("saved");
    } catch {
      // Closed: this page left the chat.
    }
  };
  return {
    async load() {
      behind = false;
      const r = await fetch(`${CHAT_API}/history/${encodeURIComponent(threadId)}`, { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (r.status === 401) throw new SignedOut();
      if (!r.ok) throw new Error(`loading the chat failed: ${r.status}`);
      const history = (await r.json()) as ChatHistory;
      // JSON has no dates: assistant-ui needs createdAt as one.
      const messages = history.messages.map(({ parentId, message }) => ({ parentId, message: { ...message, createdAt: new Date(message.createdAt as string) } as unknown as ThreadMessage }));
      for (const { message } of messages) hold(message);
      return { headId: history.headId, messages };
    },
    append: save,
    update: save,
    keepReply(parentId, message) {
      const state = actionCallsState(message);
      if (state === null || sameState(held.get(message.id), state)) return Promise.resolve();
      const { id, createdAt, role, content, metadata } = message;
      const status = state.decided ? ({ type: "complete", reason: "unknown" } as const) : message.status;
      return save({ parentId, message: { id, createdAt, role, content, metadata, status } as ThreadMessage });
    },
    onSavedElsewhere(listener) {
      const heard = () => listener();
      tabs?.addEventListener("message", heard);
      return () => tabs?.removeEventListener("message", heard);
    },
    isSaving: () => saving > 0,
    close() {
      tabs?.close();
    },
  };
}

/** The conversation's history, for the replies that hold action calls (kept-reply.tsx KeptReply). */
export const ChatHistoryContext = createContext<ChatHistoryAdapter | null>(null);

/** What a waiting card keeps while the conversation loads again under it. */
export interface KeptCard {
  /** The operator's edit of the action's text. */
  edit?: string;
  /** The operator pressed a button in a tab that was behind: nothing ran, and the card asks again. */
  recheck?: boolean;
  /** The factory's response to a decision, for the card to give its call once it is back. */
  result?: ActionToolResult;
}

/** By tool call id. In memory: it outlives a reload of the conversation and a visit to another page, not a page load. */
export const keptCards = new Map<string, KeptCard>();

/** How a conversation follows the other tabs of this browser (chatTabs). */
export interface ChatTabs {
  /** Defers loading the conversation again until the returned function is called. */
  hold(kind: "edit" | "decision"): () => void;
  /** Another tab stored a message this tab has not loaded. */
  behind(): boolean;
  /** Loads the conversation again as soon as no decision or run is open, even over a held edit (keptCards keeps it). */
  catchUp(): void;
  setRunning(running: boolean): void;
  /** Starts listening to the other tabs. Returns the stop. */
  start(): () => void;
}

/** How often a pending reload checks that the run's stream closed and this tab's saves landed. */
const SETTLE_MS = 50;

/**
 * Loads the conversation again when another tab stored a message, once that destroys nothing: not
 * during this tab's run or a card's decision, and not over a card's edit unless the operator acts
 * on a card (catchUp). It waits for the agent's stream to close and for this tab's saves, because the
 * runtime stores the reply after it reports the run finished: a load before that would miss the reply.
 */
export function chatTabs(history: ChatHistoryAdapter, agent: Pick<HttpAgent, "isRunning">, reload: () => void): ChatTabs {
  let missed = false;
  let forced = false;
  let running = false;
  let edits = 0;
  let decisions = 0;
  let waiting = false;
  let stopped = false;
  const due = () => missed && !running && decisions === 0 && (edits === 0 || forced);
  const pause = () => new Promise((r) => setTimeout(r, SETTLE_MS));
  /** `idle`: nothing of this tab just ended, so a save it is about to start cannot be missed. */
  const check = async (idle = false) => {
    if (waiting || stopped || !due()) return;
    waiting = true;
    if (!idle) await pause();
    while (!stopped && (agent.isRunning || history.isSaving())) await pause();
    waiting = false;
    if (!stopped && due()) reload();
  };
  return {
    hold(kind) {
      if (kind === "edit") edits++;
      else decisions++;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        if (kind === "edit") edits--;
        else decisions--;
        void check();
      };
    },
    behind: () => missed,
    catchUp() {
      missed = true;
      forced = true;
      void check();
    },
    setRunning(now) {
      running = now;
      void check();
    },
    start() {
      stopped = false;
      const unsubscribe = history.onSavedElsewhere(() => {
        missed = true;
        void check(true);
      });
      return () => {
        stopped = true;
        unsubscribe();
      };
    },
  };
}

/** The conversation's link to the other tabs, for the action cards (run-actions.tsx). */
export const ChatTabsContext = createContext<ChatTabs | null>(null);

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
