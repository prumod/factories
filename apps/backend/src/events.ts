import { eventId } from "./event-id.js";

export const EVENT_KINDS = ["pr_opened", "pushed", "merged", "closed_unmerged", "notification", "incident"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export interface NewEvent {
  kind: EventKind;
  subject: string;
  payload: Record<string, unknown>;
}

export interface EventRow {
  id: string;
  run_id: string;
  kind: EventKind;
  payload: Record<string, unknown>;
  created_at: Date;
  delivered_at: Date | null;
  attempts: number;
  last_error: string | null;
}

export type Subscriber = (event: EventRow) => Promise<void>;

export interface EventBus {
  deliver(event: EventRow): Promise<void>;
}

export function createEventBus(subscribers: Partial<Record<EventKind, Subscriber>>): EventBus {
  return { deliver: async (event) => void (await subscribers[event.kind]?.(event)) };
}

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

export function incidentEvent(
  key: string,
  payload: {
    repository: string;
    labels: Array<string>;
    title: string;
    body: string;
    issue_ref: string;
    state_seq: number;
  },
): NewEvent {
  return { kind: "incident", subject: key, payload: { key, ...payload } };
}

export interface EffectRow {
  key: string;
  run_id: string;
  kind: string;
  value: unknown;
  at: Date;
}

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
