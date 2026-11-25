/**
 * The definition's templates, as events: at each moment the factory needs text (an issue comment,
 * the PR body, a step's prompt), the core emits an event and the handler the
 * definition registered for it returns Markdown.
 *
 * The event map below is the contract both sides share. The core's code paths emit an event with
 * its payload; a template registers a handler for it. A handler's payload type comes from the
 * event name it registers, so it holds exactly the data that exists at that moment.
 *
 * Every .tsx file in messages/ and prompts/ default-exports `(on) => { on("event", handler); ... }`.
 * It imports the core only as "factory" (src/factory.ts). The core compiles each file with
 * esbuild and runs it against its own modules. Every event needs exactly one handler.
 */
import { buildSync } from 'esbuild';
import type { BuildFailure } from 'esbuild';
import { readdirSync } from "node:fs";
import { join } from "node:path";

import * as api from "./factory.js";
import * as runtime from "./jsx-runtime.js";
import type { Agent, Config } from "./config.js";
import type { Run } from "./db.js";
import { isDir } from "./paths.js";

/** What every event carries: the run and the whole loaded definition (definitions/<name>/). An event of no run (RunlessEvent) carries only the definition. */
export interface EventBase {
  run: Run;
  /** factory.yaml settings (e.g. `protectedPaths`, `testCommand`, `targetRepo`, `limit("max_fix_attempts")`, `raw`), agents and automations. */
  factory: Config;
}

/** How a run proves its deliverable is done: a command the factory runs (exit 0 means done), or a criterion the reviewer judges. */
export type Verification = string | { run: string };

/** One run of the verification command in IMPLEMENT that failed, before a `--continue` round. */
export interface DoneCheck {
  command: string;
  exitCode: number;
  /** The tail of the command's combined output. */
  output: string;
  /** The round that comes next, counting the first session as round 1. */
  round: number;
  /** `max_goal_rounds`. */
  of: number;
}

/** The rule of an enforced attachment, as the run took it. */
export interface EnforcedRule {
  stake: string;
  rule: string;
}

/** An unaided attachment graded Again, for the PR body. */
export interface Lapse {
  stake: string;
  violation_count: number;
  reason: string;
}

/** No data beyond EventBase. */
type None = Record<string, never>;

/**
 * Each event's own data: what exists at that moment and is not on the run yet. The run in the
 * payload already holds what the step that emits the event just stored (e.g. `run.plan`).
 */
export interface EventData {
  /** Issue comment: TRIAGE accepted the issue and restates the deliverable. */
  deliverable: { deliverable: string; verification: Verification };
  /** Issue comment: TRIAGE needs answers before it can start. */
  "needs-info": { questions: Array<string> };
  /** Issue comment: the plan (`run.plan`) waits for `/factory approve`. */
  "plan-approval": None;
  /** Issue comment: the pull request (`run.pr`) is open. */
  "pr-opened": None;
  /** Issue comment: the operator answered the run's questions through the dashboard; the run resumes. */
  "operator-answer": { answer: string };
  /** Issue comment: the operator retries the run through the dashboard, with a note for the agents. */
  "operator-retry": { note: string };
  /** Issue comment: the run stops and needs a person. */
  escalated: { reason: string };
  /** Issue comment: the run is rejected; no work on the issue. */
  rejected: { reason: string };
  /** The pull request description: the evidence branch the factory pushed, the verifier's test output and the run's lapses. */
  "pr-body": { evidenceBranch: string | null; evidenceNames: Array<string>; testOutput: string; lapses: Array<Lapse> };
  /** The TRIAGE agent's prompt. `agent.prompt` is its agent.md body. */
  "triage-prompt": { agent: Agent };
  /** The PLAN agent's prompt. */
  "plan-prompt": { agent: Agent };
  /** The IMPLEMENT agent's prompt. `verification` is the accepted TRIAGE outcome's (null when there is none); `enforced` holds the rules of the run's enforced attachments. */
  "implement-prompt": { agent: Agent; verification: Verification | null; enforced: Array<EnforcedRule> };
  /** The prompt of a `claude -p --continue` round in IMPLEMENT: the verification command still fails. */
  "goal-round-prompt": { agent: Agent; check: DoneCheck };
  /** The VERIFY agent's prompt. */
  "verify-prompt": { agent: Agent };
  /** The GRADE agent's prompt. The rules it grades are in its input files, not here. */
  "grade-prompt": { agent: Agent };
  /**
   * The dashboard chat model's system prompt. A chat belongs to no run: the payload has no `run`.
   * One chat serves every factory the process runs (`factories`, in definition order); the
   * definition with `chat: true` (or the only definition) writes its prompt.
   */
  "chat-prompt": { factories: ReadonlyArray<Config> };
  /** What the chat model is told, after its system prompt, in the Run Thread of `run`. */
  "run-thread-prompt": Record<string, never>;
}

export type EventName = keyof EventData;
/** Events that belong to no run. */
export type RunlessEvent = "chat-prompt";
/** Events about one run: Config.emit renders them. */
export type RunEvent = Exclude<EventName, RunlessEvent>;
/** What a handler of event N receives. */
export type EventPayload<N extends EventName> = (N extends RunlessEvent ? Omit<EventBase, "run"> : EventBase) & EventData[N];
/** A handler returns the event's text as Markdown (JSX). */
export type Handler<N extends EventName> = (payload: EventPayload<N>) => string;
/** Registers the handler of one event; a definition file's default export receives it. */
export type On = <N extends EventName>(event: N, handler: Handler<N>) => void;

export const EVENTS: ReadonlyArray<EventName> = [
  "deliverable",
  "needs-info",
  "operator-answer",
  "operator-retry",
  "plan-approval",
  "pr-opened",
  "escalated",
  "rejected",
  "pr-body",
  "triage-prompt",
  "plan-prompt",
  "implement-prompt",
  "goal-round-prompt",
  "verify-prompt",
  "grade-prompt",
  "chat-prompt",
  "run-thread-prompt",
];

/** The definition directories that hold template files. */
export const TEMPLATE_DIRS: ReadonlyArray<string> = ["messages", "prompts"];

/** A compiled definition file: its default export, which registers handlers. */
type Register = (on: On) => void;

/** The core modules a template may import, by specifier. */
const MODULES: Record<string, unknown> = { factory: api, "factory/jsx-runtime": runtime, "factory/jsx-dev-runtime": runtime };

function buildError(e: unknown): string {
  const errors = (e as Partial<BuildFailure>).errors;
  if (!errors || errors.length === 0) return e instanceof Error ? e.message : String(e);
  const first = errors[0]!;
  const at = first.location ? `${first.location.line}:${first.location.column}: ` : "";
  return `${at}${first.text}`;
}

/** Compile one template file; returns its default export. Throws with the file's path on any problem. */
export function compile(path: string): (...args: Array<any>) => unknown {
  let code: string;
  try {
    const out = buildSync({
      entryPoints: [path],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "neutral",
      target: "es2022",
      jsx: "automatic",
      jsxImportSource: "factory",
      external: ["factory", "factory/*"],
      logLevel: "silent",
    });
    code = out.outputFiles[0]!.text;
  } catch (error) {
    throw new Error(`${path}: ${buildError(error)}`);
  }
  const module = { exports: {} as Record<string, unknown> };
  const require = (id: string): unknown => {
    if (!Object.hasOwn(MODULES, id)) throw new Error(`${path}: imports "${id}"; a template may import only "factory" and definition files`);
    return MODULES[id];
  };
  try {
    new Function("require", "module", "exports", code)(require, module, module.exports);
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const fn = module.exports.default;
  if (typeof fn !== "function") throw new Error(`${path}: has no default export function`);
  return fn as (...args: Array<any>) => unknown;
}

/** The .tsx files directly in dir. */
export function templateFiles(dir: string): Array<string> {
  if (!isDir(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".tsx") && !n.startsWith("."))
    .sort()
    .map((n) => join(dir, n));
}

export interface Handlers {
  /** event -> its handler */
  handlers: Map<EventName, Handler<any>>;
  /** One line per problem: a file that does not compile, an unknown or repeated event, an event without a handler. */
  errors: Array<string>;
  /** The files that compiled and registered without problems. */
  files: Array<string>;
}

/** Compile every template file of `root` and collect the handlers they register. */
export function loadHandlers(root: string): Handlers {
  const handlers = new Map<EventName, Handler<any>>();
  const where = new Map<EventName, string>();
  const errors: Array<string> = [];
  const files: Array<string> = [];
  for (const sub of TEMPLATE_DIRS) {
    for (const path of templateFiles(join(root, sub))) {
      const rel = `${sub}/${path.slice(join(root, sub).length + 1)}`;
      let register: Register;
      try {
        register = compile(path) as unknown as Register;
      } catch (error) {
        errors.push((error as Error).message.replace(`${path}: `, `${rel}: `));
        continue;
      }
      const before = errors.length;
      const on: On = (event, handler) => {
        if (!EVENTS.includes(event)) errors.push(`${rel}: unknown event "${event}" (known: ${EVENTS.join(", ")})`);
        else if (where.has(event)) errors.push(`${rel}: event "${event}" already has a handler in ${where.get(event)}`);
        else if (typeof handler !== "function") errors.push(`${rel}: the handler of "${event}" is not a function`);
        else {
          handlers.set(event, handler);
          where.set(event, rel);
        }
      };
      try {
        register(on);
      } catch (error) {
        errors.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (errors.length === before) files.push(rel);
    }
  }
  for (const event of EVENTS) if (!handlers.has(event)) errors.push(`no handler for event "${event}" (register it with on("${event}", ...) in messages/ or prompts/)`);
  return { handlers, errors, files };
}
