import type { ResultKind } from "./blueprint.js";
import type { Config, StageGate } from "./config.js";
import type { Run } from "./db.js";

export interface EventBase {
  run: Run;
  factory: Config;
}

export type Verification = string | { run: string };

export interface DoneCheck {
  command: string;
  exitCode: number;
  output: string;
  round: number;
  of: number;
}

export interface EnforcedRule {
  stake: string;
  rule: string;
}

export interface Lapse {
  stake: string;
  violation_count: number;
  reason: string;
}

export interface StageContext {
  id: string;
  kind: ResultKind;
  workerRole?: string;
  label: string;
  workerPrompt: string;
  instructions: string;
  inputs?: string | undefined;
  nested?: boolean;
  outputs?: string | undefined;
  verification: Verification | null;
  enforced: Array<EnforcedRule>;
  skills: Array<string>;
  goalRounds: boolean;
}

type None = Record<string, never>;

export interface EventData {
  deliverable: { deliverable: string; verification: Verification };
  "output-comment": { stage: string; output: string; text: string };
  "gate-wait": { name: string; prompt: string; reason: string | undefined; threadUrl: string | null };
  "pr-opened": None;
  "operator-retry": { note: string };
  escalated: { reason: string };
  rejected: { reason: string };
  incident: { state: string; error: string; tries: number };
  "pr-body": { evidenceBranch: string | null; evidenceNames: Array<string>; testOutput: string; lapses: Array<Lapse> };
  "stage-prompt": { stage: StageContext };
  "stage-gates-prompt": { gates: Array<StageGate> };
  "transition-prompt": {
    stage: string | null;
    workerPrompt: string;
    scope?: string | undefined;
    scopeOutputs?: Array<string>;
  };
  "foreman-reply-prompt": { workerPrompt: string; question: boolean };
  "goal-round-prompt": { stage: StageContext; check: DoneCheck };
  "wait-reply-prompt": { stage: StageContext; request: string; reply: string; gate?: string };
  "restart-prompt": { stage: StageContext };
  "session-recovery-prompt": { transcript: string };
  "grading-prompt": None;
  "risk-prompt": None;
}

export type EventName = keyof EventData;
export type EventPayload<N extends EventName> = EventBase & EventData[N];
export type Handler<N extends EventName> = (payload: EventPayload<N>) => string;
export type On = <N extends EventName>(event: N, handler: Handler<N>) => void;

export const HOST_EVENTS: ReadonlySet<EventName> = new Set([
  "deliverable",
  "output-comment",
  "gate-wait",
  "operator-retry",
  "pr-opened",
  "escalated",
  "rejected",
  "incident",
  "pr-body",
]);

export const EVENTS: ReadonlyArray<EventName> = [
  "deliverable",
  "output-comment",
  "gate-wait",
  "operator-retry",
  "pr-opened",
  "escalated",
  "rejected",
  "incident",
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
  "risk-prompt",
];
