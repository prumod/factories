/**
 * The chat's connection to the backend (apps/backend/src/chat-routes.ts): the AG-UI agent that
 * streams the model's turns, with a Stop that reaches the server, and the history assistant-ui
 * keeps of the conversation.
 */
import { HttpAgent } from "@ag-ui/client";
import type { ThreadHistoryAdapter, ThreadMessage, ToolCallMessagePart } from "@assistant-ui/react";
import type { ChatHistory, ChatHistoryItem, RunMilestone } from "@factory/api";
import { ACTION_TOOLS, CHAT_AGENT, RUN_THREAD_FACTORY_HEADER } from "@factory/api/chat";
import type { ActionToolResult } from "@factory/api/chat";
import { createContext } from "react";

import { DASHBOARD_API, SignedOut } from "@/lib/api";
import { isRecord, parseToolResult } from "@/lib/tool-result";

const CHAT_API = `${DASHBOARD_API}/chat`;

/**
 * An HttpAgent whose Stop also stops the server's run. The AG-UI client only aborts its own request:
 * without the stop route the model's turn went on, and the next message failed with "Thread
 * already running" (issue #48, Scope).
 */
class StoppableAgent extends HttpAgent {
  /** The factory a Run Thread is used through, on the stop request too. */
  scopeHeaders: Record<string, string> = {};

  override abortRun(): void {
    void fetch(`${CHAT_API}/agent/${CHAT_AGENT}/stop/${encodeURIComponent(this.threadId)}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...this.scopeHeaders },
      body: "{}",
    }).catch(() => undefined);
    super.abortRun();
  }
}

/** The request header of a Run Thread's factory; none for the global chat. */
const scopeHeaders = (factory?: string): Record<string, string> =>
  factory ? { [RUN_THREAD_FACTORY_HEADER]: factory } : {};

/** `factory`: the factory that holds this Run Thread; none for the global chat. */
export function chatAgent(threadId: string, factory?: string): HttpAgent {
  const agent = new StoppableAgent({
    url: `${CHAT_API}/agent/${CHAT_AGENT}/run`,
    threadId,
    headers: { Accept: "text/event-stream", ...scopeHeaders(factory) },
  });
  agent.scopeHeaders = scopeHeaders(factory);
  return agent;
}

/** False when the backend kept the action result it holds over a different one in `item` (chat-store.ts). */
async function send(threadId: string, item: ChatHistoryItem, factory?: string): Promise<boolean> {
  const r = await fetch(`${CHAT_API}/history/${encodeURIComponent(threadId)}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...scopeHeaders(factory) },
    body: JSON.stringify(item),
  });
  if (r.status === 401) throw new SignedOut();
  if (r.status === 409) return false;
  if (!r.ok) throw new Error(`saving the chat failed: ${r.status}`);
  return true;
}

type HistoryItem = Parameters<ThreadHistoryAdapter["append"]>[0];

/** Where a reply stands on its action calls (run-actions.tsx). */
export interface ActionCallsState {
  /** Every call has its result. */
  decided: boolean;
  /** The calls that have their result, each as "id:status", in the reply's order: a changed outcome is a new state. */
  answered: ReadonlyArray<string>;
}

const resultStatus = (result: unknown) => {
  const v = parseToolResult(result);
  return isRecord(v) && typeof v.status === "string" ? v.status : "other";
};

/** Where a reply stands on its action calls; null for a message without action calls. */
export function actionCallsState(message: Pick<ThreadMessage, "role" | "content">): ActionCallsState | null {
  if (message.role !== "assistant") return null;
  const calls = message.content.filter(
    (p): p is ToolCallMessagePart => p.type === "tool-call" && Object.hasOwn(ACTION_TOOLS, p.toolName),
  );
  if (calls.length === 0) return null;
  const answered = calls.filter((c) => c.result !== undefined).map((c) => `${c.toolCallId}:${resultStatus(c.result)}`);
  return { decided: answered.length === calls.length, answered };
}

const sameState = (a: ActionCallsState | undefined, b: ActionCallsState) =>
  a !== undefined &&
  a.decided === b.decided &&
  a.answered.length === b.answered.length &&
  a.answered.every((id, i) => id === b.answered[i]);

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
   * (one conversation per browser: chatThreadId), and with `overruled` when the backend kept what it
   * holds over this tab's save, so this tab shows an outcome that is not true. Returns the unsubscribe.
   */
  onSavedElsewhere(listener: (overruled: boolean) => void): () => void;
  /**
   * Runs `run` holding the card's decision across this browser's tabs, and tells the other tabs. A
   * Web Lock: it is atomic, and a tab that closes gives it back. Resolves to null, without running,
   * when another tab holds it. Without Web Locks (an insecure origin) it just runs `run`: the
   * backend still keeps a stored result (chat-store.ts keepActionResults).
   */
  claimDecision<T>(toolCallId: string, run: () => Promise<T>): Promise<T | null>;
  /** The cards another tab of this browser is deciding. */
  decidingElsewhere(): ReadonlySet<string>;
  /** Calls `listener` when decidingElsewhere changes. Returns the unsubscribe. */
  onDecidingChange(listener: () => void): () => void;
  /** A save of this tab is on its way to the backend. */
  isSaving(): boolean;
  /** Stops telling other tabs about this tab's saves. */
  close(): void;
}

/** A reply whose run failed before it said anything. */
const isEmptyFailure = (m: Pick<ThreadMessage, "role" | "content" | "status">) =>
  m.role === "assistant" && m.status?.type === "incomplete" && m.status.reason === "error" && m.content.length === 0;

/**
 * The conversation as the backend stores it. `update` is `append` again: the backend replaces a
 * message it holds by its id, so a turn paused on an approval is stored, then stored again once
 * the operator decides.
 */
export function chatHistory(threadId: string, factory?: string): ChatHistoryAdapter {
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
  const savedListeners = new Set<(overruled: boolean) => void>();
  const post = (data: unknown) => {
    try {
      tabs?.postMessage(data);
    } catch {
      // Closed: this page left the chat.
    }
  };
  // Browsers offer Web Locks only on a secure origin.
  const locks = navigator.locks as LockManager | undefined;
  const lockName = (toolCallId: string) => `${DECISION_LOCK}${threadId}.${toolCallId}`;
  const elsewhere = new Set<string>();
  const decidingListeners = new Set<() => void>();
  const decidingChanged = () => {
    for (const listener of decidingListeners) listener();
  };
  /** Marks the card as decided elsewhere until the other tab gives its lock back and its save had time to land. */
  const watchDecision = (toolCallId: string) => {
    if (!locks || elsewhere.has(toolCallId)) return;
    elsewhere.add(toolCallId);
    decidingChanged();
    void locks.request(lockName(toolCallId), { mode: "shared" }, () => {
      setTimeout(() => {
        elsewhere.delete(toolCallId);
        decidingChanged();
      }, DECISION_SETTLE_MS);
    });
  };
  tabs?.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (isRecord(event.data) && typeof event.data.deciding === "string") return watchDecision(event.data.deciding);
    behind = true;
    for (const listener of savedListeners) listener(false);
  });
  // A decision that began before this page opened, in another tab. This page's own stay in keptCards.
  const prefix = lockName("");
  void locks?.query().then(({ held = [] }) => {
    for (const { name } of held) {
      if (!name?.startsWith(prefix)) continue;
      const toolCallId = name.slice(prefix.length);
      if (!keptCards.get(toolCallId)?.flight) watchDecision(toolCallId);
    }
  });
  /** Each message's first createdAt: the runtime can stamp a message anew when it saves it again, and a Run Thread places milestones by this time. */
  const firstCreatedAt = new Map<string, Date>();
  const save = async (saved: HistoryItem) => {
    const createdAt = firstCreatedAt.get(saved.message.id) ?? saved.message.createdAt;
    firstCreatedAt.set(saved.message.id, createdAt);
    const item = { ...saved, message: { ...saved.message, createdAt } };
    // The backend's head is the last message stored: a run that failed with nothing to show, in a tab
    // that is behind, would hide what the other tab stored since.
    if (behind && isEmptyFailure(item.message)) return;
    const undo = hold(item.message);
    saving++;
    let kept: boolean;
    try {
      kept = await send(threadId, item, factory);
    } catch (error) {
      undo();
      throw error;
    } finally {
      saving--;
    }
    post("saved");
    if (kept) return;
    undo();
    behind = true;
    for (const listener of savedListeners) listener(true);
  };
  return {
    async load() {
      behind = false;
      const r = await fetch(`${CHAT_API}/history/${encodeURIComponent(threadId)}`, {
        credentials: "same-origin",
        headers: { Accept: "application/json", ...scopeHeaders(factory) },
      });
      if (r.status === 401) throw new SignedOut();
      if (!r.ok) throw new Error(`loading the chat failed: ${r.status}`);
      const history = (await r.json()) as ChatHistory;
      // JSON has no dates: assistant-ui needs createdAt as one.
      const messages = history.messages.map(({ parentId, message }) => ({
        parentId,
        message: { ...message, createdAt: new Date(message.createdAt as string) } as unknown as ThreadMessage,
      }));
      for (const { message } of messages) {
        hold(message);
        firstCreatedAt.set(message.id, message.createdAt);
      }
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
      savedListeners.add(listener);
      return () => savedListeners.delete(listener);
    },
    claimDecision<T>(toolCallId: string, run: () => Promise<T>) {
      if (!locks) return run();
      return locks.request(lockName(toolCallId), { ifAvailable: true }, async (lock): Promise<T | null> => {
        if (!lock) return null;
        post({ deciding: toolCallId });
        return run();
      }) as Promise<T | null>;
    },
    decidingElsewhere: () => elsewhere,
    onDecidingChange(listener) {
      decidingListeners.add(listener);
      return () => decidingListeners.delete(listener);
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
  /** The run's `stateSeq` the card first showed: Approve and Request changes decide that gate's plan, and no newer one. */
  stateSeq?: number;
  /** The operator pressed a button in a tab that was behind: nothing ran, and the card asks again. */
  recheck?: boolean;
  /** The factory's response to a decision, for the card to give its call once it is back. */
  result?: ActionToolResult;
  /** The decision's request while it is on its way: a card that comes back awaits this same one. */
  flight?: Promise<DecisionEnd>;
}

/** How a decision's request ended: the factory's response, no answer from it, or another tab held the card. */
export type DecisionEnd = { result: ActionToolResult } | { failed: string } | { taken: true };

/** By tool call id. In memory: it outlives a reload of the conversation and a visit to another page, not a page load. */
export const keptCards = new Map<string, KeptCard>();

/** Told when a decision's request starts or ends: Send depends on it (ChatTabs.composer). */
const flightListeners = new Set<() => void>();
const flightChanged = () => {
  for (const listener of flightListeners) listener();
};

/**
 * Sends a card's decision under its lock (claimDecision). What it ends with stays in keptCards, so
 * it outlives the card that pressed the button: the card that comes back reads it.
 */
export function startDecision(
  toolCallId: string,
  tabs: Pick<ChatTabs, "claimDecision">,
  run: () => Promise<DecisionEnd>,
): Promise<DecisionEnd> {
  // A second press while the first is on its way is the same decision: a second flight would end first and strip the one the card follows.
  const sent = keptCards.get(toolCallId)?.flight;
  if (sent) return sent;
  const flight = tabs
    .claimDecision(toolCallId, run)
    // Always ends: Send stays off until it does.
    .then(
      (end): DecisionEnd => end ?? { taken: true },
      (error: unknown): DecisionEnd => ({
        failed: `The request failed: ${error instanceof Error ? error.message : String(error)}`,
      }),
    )
    .then((ended) => {
      const { flight: _done, ...kept } = keptCards.get(toolCallId) ?? {};
      keptCards.set(toolCallId, "result" in ended ? { ...kept, result: ended.result } : kept);
      flightChanged();
      return ended;
    });
  keptCards.set(toolCallId, { ...keptCards.get(toolCallId), flight });
  flightChanged();
  return flight;
}

/** How a conversation follows the other tabs of this browser (chatTabs). */
export interface ChatTabs {
  /** Defers loading the conversation again until the returned function is called. */
  hold(kind: "edit" | "decision"): () => void;
  /** Another tab stored a message this tab has not loaded. */
  behind(): boolean;
  /** Loads the conversation again as soon as no decision or run is open, even over a held edit (keptCards keeps it). */
  catchUp(): void;
  setRunning(running: boolean): void;
  /** Whether the runtime is loading this conversation. Once it has, the cards it holds are on the page. */
  setLoading(loading: boolean): void;
  /** See ChatHistoryAdapter.claimDecision. */
  claimDecision<T>(toolCallId: string, run: () => Promise<T>): Promise<T | null>;
  /** Another tab is deciding this card. */
  decidingElsewhere(toolCallId: string): boolean;
  /**
   * Whether a message may be sent. Sending cancels every waiting card, so it waits for a decision
   * ("deciding": on its way, also from a card that left, or answered while its card loads back) and
   * for what another tab stored: "behind" until the operator loads it over a held edit, "loading"
   * while it loads by itself.
   */
  composer(): ComposerState;
  /** Calls `listener` when composer() or decidingElsewhere() may have changed. Returns the unsubscribe. */
  subscribe: (listener: () => void) => () => void;
  /** Starts listening to the other tabs. Returns the stop. */
  start(): () => void;
}

export type ComposerState = "open" | "deciding" | "behind" | "loading";

/** How often a pending reload checks that the run's stream closed and this tab's saves landed. */
const SETTLE_MS = 50;
/** The Web Lock of one card's decision: this prefix, the thread id, the tool call id. */
const DECISION_LOCK = "factory.chat.decision.";
/** How long a card stays locked after another tab's decision ended, for that tab's save to arrive. */
const DECISION_SETTLE_MS = 1000;

/**
 * Loads the conversation again when another tab stored a message, once that destroys nothing: not
 * during this tab's run or a card's decision, and not over a card's edit unless the operator acts
 * on a card (catchUp). It waits for the agent's stream to close and for this tab's saves, because the
 * runtime stores the reply after it reports the run finished: a load before that would miss the reply.
 */
export function chatTabs(
  history: ChatHistoryAdapter,
  agent: Pick<HttpAgent, "isRunning">,
  reload: () => void,
): ChatTabs {
  let missed = false;
  let forced = false;
  let running = false;
  let edits = 0;
  let decisions = 0;
  let waiting = false;
  let stopped = false;
  let loadStarted = false;
  /** The conversation loaded: a kept result whose card did not come back has no card to wait for. */
  let loaded = false;
  const undelivered = () =>
    [...keptCards.values()].some((k) => k.flight !== undefined || (k.result !== undefined && !loaded));
  const due = () => missed && !running && decisions === 0 && (edits === 0 || forced);
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const pause = () =>
    new Promise((r) => {
      setTimeout(r, SETTLE_MS);
    });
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
      changed();
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        if (kind === "edit") edits--;
        else decisions--;
        changed();
        void check();
      };
    },
    behind: () => missed,
    catchUp() {
      missed = true;
      forced = true;
      changed();
      void check();
    },
    setRunning(now) {
      running = now;
      void check();
    },
    setLoading(now) {
      if (now) loadStarted = true;
      else if (loadStarted && !loaded) {
        loaded = true;
        changed();
      }
    },
    claimDecision: (toolCallId, run) => history.claimDecision(toolCallId, run),
    decidingElsewhere: (toolCallId) => history.decidingElsewhere().has(toolCallId),
    composer() {
      if (decisions > 0 || undelivered() || history.decidingElsewhere().size > 0) return "deciding";
      if (!missed) return "open";
      return edits > 0 && !forced ? "behind" : "loading";
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      stopped = false;
      const unsubscribe = history.onSavedElsewhere((overruled) => {
        missed = true;
        // What this tab shows is not what the backend holds: an edit does not keep it on screen.
        if (overruled) forced = true;
        changed();
        void check(true);
      });
      const unwatch = history.onDecidingChange(changed);
      flightListeners.add(changed);
      return () => {
        stopped = true;
        unsubscribe();
        unwatch();
        flightListeners.delete(changed);
      };
    },
  };
}

/**
 * Places a run's milestones between a conversation's messages: entry i holds those before message i,
 * and the last entry those after every message. Milestones keep the API's order, which is final: one
 * stamped later than a message holds back every milestone behind it, even after a clock stepped back.
 */
export function milestonesBetween(
  milestones: ReadonlyArray<RunMilestone>,
  messageTimes: ReadonlyArray<Date>,
): Array<Array<RunMilestone>> {
  let next = 0;
  const groups = messageTimes.map((time) => {
    const from = next;
    while (next < milestones.length && Date.parse(milestones[next]!.at) <= time.getTime()) next++;
    return milestones.slice(from, next);
  });
  return [...groups, milestones.slice(next)];
}

/**
 * The Run Thread this conversation is, for the action cards; null in the global chat. A card acts
 * only on `runId`, and none is decided while the run waits at a gate (`gated`): the Foreman does not
 * take the decision there.
 */
export const RunThreadContext = createContext<{
  factory: string;
  threadId: string;
  runId: string;
  gated: boolean;
} | null>(null);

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
