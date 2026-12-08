/**
 * The dashboard chat's two stores, on the backend database. Each is a small interface the chat
 * libraries define; the HTTP routes (history) and the agent adapter (bindings) use them. Both
 * redact what they store (CODING_STANDARDS.md, Secrets): messages carry tool args and results.
 */
import type { SessionBinding, SessionBindingStore } from "@ag-ui/claude-agent-sdk";

import type { ChatHistory, ChatHistoryItem } from "@factory/api";
import { ACTION_TOOLS } from "@factory/api/chat";

import type { TextRedactor } from "./ctx.js";
import type { ChatMessageMerge, Db } from "./db.js";
import { isObject } from "./json.js";
import { redactJson } from "./redact.js";

export interface ChatHistoryStore {
  /** Messages of a thread, oldest first; headId is the last one. */
  load(threadId: string): Promise<ChatHistory>;
  /**
   * Store a message. Appending an id again replaces its content and keeps its position, except the
   * results of its action calls (keepActionResults). False when a stored result was kept over a
   * different one in `item`: its sender shows an outcome that is not true and must load the thread.
   */
  append(threadId: string, item: ChatHistoryItem): Promise<boolean>;
}

type Message = ChatHistoryItem["message"];
type ToolCall = { type: "tool-call"; toolCallId: string; toolName: string; result?: unknown; isError?: boolean };

const isActionCall = (p: unknown): p is ToolCall =>
  isObject(p) && p.type === "tool-call" && typeof p.toolName === "string" && Object.hasOwn(ACTION_TOOLS, p.toolName);

/** A result as text once it went through the agent, or as the object the browser made: the same value either way. */
function parsed(result: unknown): unknown {
  if (typeof result !== "string") return result;
  try {
    return JSON.parse(result);
  } catch {
    return result;
  }
}

/** What a result says happened, as the card reads it: its status, or "other" (the runtime's "cancelled by user"). */
const outcome = (result: unknown) => {
  const v = parsed(result);
  return isObject(v) && typeof v.status === "string" ? v.status : "other";
};

const isDone = (result: unknown) => outcome(result) === "done";

/** `part` with the result of `from`. */
function withResult(part: ToolCall, from: ToolCall): ToolCall {
  const { isError: _dropped, ...call } = part;
  return { ...call, result: from.result, ...(from.isError === undefined ? {} : { isError: from.isError }) };
}

const actionCalls = (m: Message): Array<ToolCall> => (Array.isArray(m.content) ? m.content.filter(isActionCall) : []);

/** What one save of a message writes (keepActionResults). */
export interface ChatMerge {
  /** The message to store; null when it is not stored. */
  message: Message | null;
  /** Stored copies of the message's calls that get the factory's `done`. */
  rewrite: Array<Message>;
  /** A different result in the save was dropped. */
  refused: boolean;
}

/**
 * How far a call got: no result yet, a result that says nothing happened (Reject, cancel), or the factory's `done`.
 * Only `isDone` decides the rank: any status other than "done" is NonDone, whatever it says.
 */
const ActionProgress = { Pending: 0, NonDone: 1, Done: 2 } as const;
type ActionProgress = (typeof ActionProgress)[keyof typeof ActionProgress];

const progressOf = (call: ToolCall): ActionProgress =>
  call.result === undefined
    ? ActionProgress.Pending
    : isDone(call.result)
      ? ActionProgress.Done
      : ActionProgress.NonDone;

/** The call that got further; the first one when both got as far (their results may still differ). Monotonic: a call never goes back. */
const further = (first: ToolCall, second: ToolCall): ToolCall =>
  progressOf(second) > progressOf(first) ? second : first;

/** What `incoming` becomes against `held`, the furthest stored copy of the same call. */
type CallMerge = {
  call: ToolCall;
  /** The call took the held copy's result, so the stored message needs the `decided` and `paused` update. */
  filled: boolean;
  /** The incoming call's different result lost to the held one and was dropped. */
  refused: boolean;
  /** The incoming call's result went further than the held one (the factory's `done` over a Reject or cancel): the stored copies get it. */
  outranks: boolean;
};

function mergeCall(held: ToolCall, incoming: ToolCall): CallMerge {
  const kept = { call: incoming, filled: false, refused: false, outranks: false };
  if (incoming.result !== undefined) {
    if (outcome(incoming.result) === outcome(held.result)) return kept;
    if (progressOf(incoming) > progressOf(held)) return { ...kept, outranks: true };
  }
  return { call: withResult(incoming, held), filled: true, refused: incoming.result !== undefined, outranks: false };
}

/**
 * What to store of `incoming`, given the thread's stored messages. A card decides once, but a tab
 * that is behind can save its old copy: without a result, or with a cancel or a Reject over what
 * another tab decided. Each resumed reply is a new message holding the same calls, so results are
 * compared by call across the thread.
 *
 * A stored result stays, except that the factory's `done` replaces one that says nothing happened,
 * in every copy, because the action did run. A new message built on a result that lost is not
 * stored: it would become the conversation's last message and show the false outcome. Each call is
 * merged alone: one call's refusal never drops the `done` another call of the same save brings.
 */
export function keepActionResults(stored: ReadonlyArray<Message>, incoming: Message): ChatMerge {
  if (!Array.isArray(incoming.content)) return { message: incoming, rewrite: [], refused: false };
  const held = new Map<string, ToolCall>();
  for (const message of stored) {
    for (const call of actionCalls(message)) {
      if (call.result === undefined) continue;
      const was = held.get(call.toolCallId);
      held.set(call.toolCallId, was ? further(was, call) : call);
    }
  }
  let refused = false;
  let filled = false;
  const outranked = new Map<string, ToolCall>();
  const content = incoming.content.map((part: unknown) => {
    if (!isActionCall(part)) return part;
    const was = held.get(part.toolCallId);
    if (!was) return part;
    const merged = mergeCall(was, part);
    refused ||= merged.refused;
    filled ||= merged.filled;
    if (merged.outranks) outranked.set(part.toolCallId, part);
    return merged.call;
  });
  const rewrite = stored.flatMap((m) =>
    m.id !== incoming.id && actionCalls(m).some((c) => c.result !== undefined && outranked.has(c.toolCallId))
      ? [
          {
            ...m,
            content: (m.content as Array<unknown>).map((p) =>
              isActionCall(p) && p.result !== undefined && outranked.has(p.toolCallId)
                ? withResult(p, outranked.get(p.toolCallId)!)
                : p,
            ),
          },
        ]
      : [],
  );
  if (refused && !stored.some((m) => m.id === incoming.id)) return { message: null, rewrite, refused };
  if (!filled) return { message: incoming, rewrite, refused };
  // Its last call got its result back: as stored, the reply no longer waits for a decision.
  const decided = content.filter(isActionCall).every((p) => p.result !== undefined);
  const paused = isObject(incoming.status) && incoming.status.type === "requires-action";
  return {
    message: {
      ...incoming,
      content,
      ...(decided && paused ? { status: { type: "complete", reason: "unknown" } } : {}),
    },
    rewrite,
    refused,
  };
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
      let refused = false;
      const clean = redacted(item, redactor);
      // keepActionResults changes only action calls: a message without any needs no read of the thread.
      const merge: ChatMessageMerge | null =
        actionCalls(clean.message).length === 0
          ? null
          : (stored, incoming) => {
              const merged = keepActionResults(stored, incoming);
              refused = merged.refused;
              return merged;
            };
      await db.appendChatMessage(threadId, clean, merge);
      return !refused;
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
