/**
 * The core's templates, as events: at each moment the factory needs text (an issue comment, the PR body, a stage's
 * prompt), the core emits an event and the core's handler for it (core-templates.tsx) returns Markdown.
 *
 * The event map below is the contract both sides share. The core's code paths emit an event with its payload; a
 * handler's payload type comes from the event name it registers, so it holds exactly the data that exists at that
 * moment. Every event needs exactly one handler. A definition holds no templates.
 */
import type { ResultKind } from "./blueprint.js";
import type { Config, StageGate, Worker } from "./config.js";
import type { Run } from "./db.js";

/** What every event carries: the run and the whole loaded definition (one factory folder). An event of no run (RunlessEvent) carries only the definition. */
export interface EventBase {
  run: Run;
  /** factory.yaml settings (e.g. `protectedPaths`, `testCommand`, `targetRepo`, `limit("max_fix_attempts")`, `raw`), workers and automations. */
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

/** What a stage's prompt is built from. */
export interface StageContext {
  /** The stage's dot-path ID. */
  id: string;
  /** The kind of result the stage writes, which its Worker's role decides (blueprint.ts ResultKind). */
  kind: ResultKind;
  /** The role of the stage's Worker as its worker.md declares it; a 0.1 review Worker's findings are advisory. */
  workerRole?: string;
  label: string;
  /** The stage's Worker prompt (the worker.md body); empty for a stage with no Worker. */
  workerPrompt: string;
  /** The stage's instructions: stages/<id>.md, or the blueprint entry's inline `prompt`. */
  instructions: string;
  inputs?: string | undefined;
  nested?: boolean;
  outputs?: string | undefined;
  /** The verification the run's triage accepted, when it has one: a command the factory runs, or a criterion the reviewer judges. */
  verification: Verification | null;
  /** The rules of the run's enforced attachments. */
  enforced: Array<EnforcedRule>;
  /** The stage's outgoing routes: where each leads and when a Worker chooses it. */
  routes: Array<{ to: string; when: string; label?: string }>;
  /** The Skills the stage and its Worker name. */
  skills: Array<string>;
  /** Whether the stage runs the verification command as a goal loop. */
  goalRounds: boolean;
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
  /** Issue comment: a 0.1 Stage's `comment` output, which the Stage's result holds as `text`. */
  "output-comment": { stage: string; output: string; text: string };
  /** Issue comment: TRIAGE needs answers before it can start. */
  "needs-info": { questions: Array<string> };
  /** Issue comment: the run waits at a blueprint gate for a person: what the gate asks, and the routes it offers (`routes[].label`, when set, names its button). */
  gate: { label: string; text: string; routes: Array<{ to: string; when: string; label?: string }> };
  /** Issue comment: the plan (`run.plan`) waits for `/factory approve`. */
  "plan-approval": None;
  /** Issue comment: the pull request (`run.pr`) is open. */
  "pr-opened": None;
  /** Issue comment: the operator answered the run's questions through the dashboard; the run resumes. */
  "operator-answer": { answer: string };
  /** Issue comment: the operator retries the run through the dashboard, with a note for the Workers. */
  "operator-retry": { note: string };
  /** Issue comment: the run stops and needs a person. */
  escalated: { reason: string };
  /** Issue comment: the run is rejected; no work on the issue. */
  rejected: { reason: string };
  /** The pull request description: the evidence branch the factory pushed, the verifier's test output and the run's lapses. */
  "pr-body": { evidenceBranch: string | null; evidenceNames: Array<string>; testOutput: string; lapses: Array<Lapse> };
  /**
   * A stage's prompt for its Worker: the Worker's own prompt, the stage's instructions, then the run context the core adds
   * (the enforced Stake rules, the protected paths, the test command, the last fix attempt's feedback, the stage's Skills
   * and its outgoing routes).
   */
  "stage-prompt": { stage: StageContext };
  "stage-gates-prompt": { gates: Array<StageGate> };
  "transition-prompt": {
    stage: string | null;
    workerPrompt: string;
    scope?: string | undefined;
    scopeOutputs?: Array<string>;
  };
  "foreman-reply-prompt": { workerPrompt: string };
  /** The prompt of a `claude -p --continue` round of a stage with goal-rounds: the verification command still fails. */
  "goal-round-prompt": { stage: StageContext; check: DoneCheck };
  /**
   * The prompt of a `claude -p --continue` turn that resumes a Stage after a wait (ADR 0002): what the Worker asked for
   * (`request`) and the person's reply (`reply`), both redacted.
   */
  "wait-reply-prompt": { stage: StageContext; request: string; reply: string; gate?: string };
  /**
   * The prompt of a `claude -p --continue` turn that relaunches an agent that died inside its sandbox while an Orchestrator
   * restart left it unwatched (ADR 0005): it tells the agent its session was interrupted, to continue and to check its last tool call.
   */
  "restart-prompt": { stage: StageContext };
  "session-recovery-prompt": { transcript: string };
  /** The Grading phase prompt. The v1alpha2 GRADER Worker supplies its own prompt. */
  "grading-prompt": { worker: Worker | undefined };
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
export type EventPayload<N extends EventName> = (N extends RunlessEvent ? Omit<EventBase, "run"> : EventBase) &
  EventData[N];
/** A handler returns the event's text as Markdown (JSX). */
export type Handler<N extends EventName> = (payload: EventPayload<N>) => string;
/** Registers the handler of one event; a definition file's default export receives it. */
export type On = <N extends EventName>(event: N, handler: Handler<N>) => void;

/** The events the core renders, each with one handler in core-templates.tsx. */
export const EVENTS: ReadonlyArray<EventName> = [
  "deliverable",
  "output-comment",
  "needs-info",
  "gate",
  "operator-answer",
  "operator-retry",
  "plan-approval",
  "pr-opened",
  "escalated",
  "rejected",
  "pr-body",
  "stage-prompt",
  "stage-gates-prompt",
  "transition-prompt",
  "foreman-reply-prompt",
  "goal-round-prompt",
  "wait-reply-prompt",
  "restart-prompt",
  "session-recovery-prompt",
  "grading-prompt",
  "chat-prompt",
  "run-thread-prompt",
];
