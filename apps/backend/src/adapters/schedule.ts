/**
 * IntakeAdapter for `schedule` triggers. A firing of a cron is a ticket whose ref names the automation and the firing
 * minute (`schedule:<automation>:<YYYYMMDDTHHMMZ>`): that ref is the run's idempotency key, so the engine, which starts
 * one run per ref, starts one run per firing however often it polls and however often it restarts.
 *
 * Every firing inside the grace window is due, and each one is its own ticket: a poll after missed polls starts a run for
 * each firing it missed. A firing missed for longer than the window (the factory was down, or the automation is new) is
 * dropped, not replayed. A scheduled run has no issue: nothing is commented on one, and its ticket is rebuilt from its
 * ref alone.
 */
import type { ScheduleTrigger } from "../config.js";
import { firingsInGrace } from "../cron.js";
import { getLogger } from "../log.js";
import { positiveIntFromId } from "./intake.js";
import type { IntakeAdapter, Ticket } from "./intake.js";

const log = getLogger("schedule");

export const PREFIX = "schedule:";
const REF = /^schedule:([A-Za-z0-9._-]+):(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})Z$/;

/** How late a firing may still start its run, unless the factory sets another window. */
export const DEFAULT_GRACE_S = 15 * 60;

export function isScheduleRef(ref: string): boolean {
  return ref.startsWith(PREFIX);
}

/** The ref of one firing: the automation and the UTC minute. */
export function scheduleRef(automation: string, firing: Date): string {
  return `${PREFIX}${automation}:${firing.toISOString().slice(0, 16).replaceAll(/[-:]/g, "")}Z`;
}

function parseRef(ref: string): { automation: string; firing: Date } {
  const m = REF.exec(ref);
  if (!m)
    throw new Error(`invalid schedule ref ${JSON.stringify(ref)}: expected 'schedule:<automation>:<YYYYMMDDTHHMMZ>'`);
  return { automation: m[1]!, firing: new Date(`${m[2]}-${m[3]}-${m[4]}T${m[5]}:${m[6]}:00Z`) };
}

export interface ScheduleIntakeOptions {
  /** The repository the runs work on. */
  repo: string;
  triggers: ReadonlyArray<ScheduleTrigger>;
  /** The clock (default: the system clock). */
  now?: () => Date;
  /** How late a firing may still start its run, in seconds (default: DEFAULT_GRACE_S). */
  graceS?: number;
}

export class ScheduleIntake implements IntakeAdapter {
  readonly #repo: string;
  readonly #triggers: ReadonlyArray<ScheduleTrigger>;
  readonly #now: () => Date;
  readonly #graceS: number;

  constructor(opts: ScheduleIntakeOptions) {
    this.#repo = opts.repo;
    this.#triggers = opts.triggers;
    this.#now = opts.now ?? (() => new Date());
    this.#graceS = opts.graceS ?? DEFAULT_GRACE_S;
  }

  #ticket(ref: string): Ticket {
    const { automation, firing } = parseRef(ref);
    return {
      source: "schedule",
      ref,
      repo: this.#repo,
      number: positiveIntFromId(ref),
      title: `Scheduled run: ${automation} (${firing.toISOString().slice(0, 16)}Z)`,
      body: `The schedule of the automation ${automation} fired at ${firing.toISOString()}. The automation's instruction says what to do.`,
      url: `https://github.com/${this.#repo}`,
      author: "schedule",
      labels: [],
      state: "open",
      created_at: firing.toISOString(),
      comments: [],
    };
  }

  /**
   * One ticket per firing inside the grace window of each automation, oldest first. The engine starts a run only for a
   * ref with none.
   */
  async poll(): Promise<Array<[automation: string, ticket: Ticket]>> {
    const out = new Map<string, [string, Ticket]>();
    for (const t of this.#triggers) {
      try {
        for (const firing of firingsInGrace(t.cron, t.timezone, this.#now(), this.#graceS)) {
          const ref = scheduleRef(t.name, firing);
          if (!out.has(ref)) out.set(ref, [t.name, this.#ticket(ref)]);
        }
      } catch (error) {
        log.exception(`the schedule trigger of automation ${t.name} cannot be evaluated`, error);
      }
    }
    return [...out.values()].sort((a, b) => Date.parse(a[1].created_at) - Date.parse(b[1].created_at));
  }

  async get(ref: string): Promise<Ticket> {
    return this.#ticket(ref);
  }

  /** A scheduled run has no issue to comment on: the comment is dropped, and the run stays visible on the dashboard. */
  async comment(ref: string, _key: string, _body: string): Promise<string> {
    return this.#ticket(ref).url;
  }
}
