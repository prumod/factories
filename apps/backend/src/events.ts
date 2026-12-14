/**
 * The events outbox and the internal event bus. An engine-recorded fact (a push, a PR opening, a notification) is
 * written to the `events` table in the same transaction as the change that caused it (see `Db.updateRun`,
 * `Db.move` and `Db.finishRevert`). The dispatcher then delivers each pending row to its subscriber on the
 * engine's tick. Delivery is at least once: a row stays pending until its subscriber returns, so a subscriber must
 * tolerate the same event twice (it gets the same `id` each time).
 */
import { eventId } from "./event-id.js";

/**
 * The kinds the `events` table accepts (its CHECK constraint is built from this list). `merged` and `closed_unmerged`
 * are reserved for the PR's end, which nothing records yet. Adding a kind needs a migration of the CHECK.
 */
export const EVENT_KINDS = ["pr_opened", "pushed", "merged", "closed_unmerged", "notification", "incident"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** A fact to record for a run. The id is derived from the run, `kind` and `subject`, so one fact is one row. */
export interface NewEvent {
  kind: EventKind;
  /** What the fact is about within its run and kind: a commit sha, a PR number, a notification's event and key. */
  subject: string;
  payload: Record<string, unknown>;
}

export interface EventRow {
  id: string;
  run_id: string;
  kind: EventKind;
  payload: Record<string, unknown>;
  created_at: Date;
  /** NULL while the event is pending. */
  delivered_at: Date | null;
  /** Failed deliveries so far. */
  attempts: number;
  last_error: string | null;
}

/** Handles one delivery. It throws to have the event delivered again on a later tick. */
export type Subscriber = (event: EventRow) => Promise<void>;

export interface EventBus {
  deliver(event: EventRow): Promise<void>;
}

/** A bus with one subscriber per kind. An event of a kind nobody subscribes to counts as delivered. */
export function createEventBus(subscribers: Partial<Record<EventKind, Subscriber>>): EventBus {
  return { deliver: async (event) => void (await subscribers[event.kind]?.(event)) };
}

/** The store calls the dispatcher makes. */
export interface EventStore {
  pendingEvents(factory: string, limit: number): Promise<Array<EventRow>>;
  markEventDelivered(id: string, at: Date): Promise<void>;
  markEventFailed(id: string, error: string): Promise<void>;
}

const BATCH = 100;
const ERROR_LIMIT = 1000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Deliver the factory's pending events, oldest first. A subscriber that throws gets the event's attempts counted and
 * its error kept (redacted); the event stays pending and the next call tries it again. One failing event does not
 * hold back the others. Returns how many events were delivered. A store failure throws.
 */
export async function dispatchPending(
  store: EventStore,
  bus: EventBus,
  factory: string,
  redact: (text: string) => string,
): Promise<number> {
  let delivered = 0;
  for (const event of await store.pendingEvents(factory, BATCH)) {
    try {
      await bus.deliver(event);
    } catch (error) {
      await store.markEventFailed(event.id, redact(errorText(error)).slice(0, ERROR_LIMIT));
      continue;
    }
    await store.markEventDelivered(event.id, new Date());
    delivered++;
  }
  return delivered;
}

export function notificationEvent(
  event: string,
  key: string,
  payload: { message: string; issue_ref: string; ticket_url: string; at: string },
): NewEvent {
  return { kind: "notification", subject: `${event}:${key}`, payload: { event, ...payload } };
}

/**
 * An incident: the run escalated because a step kept failing. The subscriber files `body` as an issue in `repository`
 * with `labels`, once per `key` (the run and the state sequence it escalated from).
 */
export function incidentEvent(
  key: string,
  payload: {
    repository: string;
    labels: Array<string>;
    title: string;
    body: string;
    issue_ref: string;
    /** The state_seq the escalation's move gives the run. */
    state_seq: number;
  },
): NewEvent {
  return { kind: "incident", subject: key, payload: { key, ...payload } };
}

/** An `effects` row, as the migration reads it. */
export interface EffectRow {
  key: string;
  run_id: string;
  kind: string;
  value: unknown;
  at: Date;
}

/**
 * The event an old `effects` row becomes, or null for a row of another kind or a malformed one. The subject is the one
 * the live writers use: a push's sha, a Revert's `revert:<token>`, a PR's number, a notification's `<event>:<key>`.
 */
export function effectAsEvent(
  effect: Pick<EffectRow, "key" | "run_id" | "kind" | "value">,
): (NewEvent & { id: string }) | null {
  const value =
    effect.value !== null && typeof effect.value === "object" && !Array.isArray(effect.value)
      ? (effect.value as Record<string, unknown>)
      : null;
  if (!value) return null;
  const built = ((): NewEvent | null => {
    if (effect.kind === "push") {
      const revert = `${effect.run_id}:revert:`;
      if (effect.key.startsWith(revert))
        return { kind: "pushed", subject: `revert:${effect.key.slice(revert.length)}`, payload: value };
      return typeof value.sha === "string" ? { kind: "pushed", subject: value.sha, payload: value } : null;
    }
    if (effect.kind === "pull_request")
      return typeof value.number === "number"
        ? { kind: "pr_opened", subject: String(value.number), payload: value }
        : null;
    const notify = `${effect.run_id}:notify:`;
    if (effect.kind === "notification" && effect.key.startsWith(notify))
      return { kind: "notification", subject: effect.key.slice(notify.length), payload: value };
    return null;
  })();
  return built && { ...built, id: eventId(effect.run_id, built.kind, built.subject) };
}
