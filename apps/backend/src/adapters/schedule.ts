import type { ScheduleTrigger } from "../config.js";
import { firingsInGrace } from "../cron.js";
import { getLogger } from "../log.js";
import { positiveIntFromId } from "./intake.js";
import type { IntakeAdapter, Ticket } from "./intake.js";

const log = getLogger("schedule");

export const PREFIX = "schedule:";
const REF = /^schedule:([A-Za-z0-9._-]+):(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})Z$/;

export const DEFAULT_GRACE_S = 15 * 60;

export function isScheduleRef(ref: string): boolean {
  return ref.startsWith(PREFIX);
}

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
  repo: string;
  triggers: ReadonlyArray<ScheduleTrigger>;
  now?: () => Date;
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

  async comment(ref: string, _key: string, _body: string): Promise<string> {
    return this.#ticket(ref).url;
  }
}
