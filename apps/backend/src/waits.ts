/**
 * Mid-Stage waits (ADR 0002, spec #178): a Worker's request for a person ends its step, the run waits in the request's
 * state with no sandbox running, and the person's reply resumes the asking Stage in a sandbox restored from a snapshot,
 * where the Worker continues its session (`claude --continue`) with the reply.
 *
 * The request is the asking step's outcome (sandbox-runner.ts WaitRequest, with the `snapshot_id` its handler took); the
 * snapshot reference is `runs.wait_snapshot_id`; the reply is the resumed Stage's `runs.feedback` (WaitReply). This module
 * reads them. The engine makes the moves (engine.ts enterWait, resumeWait) and the step handlers resume the sandbox
 * (steps.ts sandboxEntry, firstPrompt).
 */
import { z } from "zod";

import { isTerminalState } from "@factory/api/run-states";

import type { Run, RunFields, Step } from "./db.js";

type Dict = Record<string, any>;

/**
 * The wait snapshot a move spends, or null when it spends none. A move spends the run's snapshot when it ends the run, or when it
 * clears `wait_snapshot_id` (a Rewind or Rerun past the wait): nothing resumes from the snapshot any more. A Stop or a Continue
 * keeps it, so the caller deletes the snapshot the returned id names, once, after the move commits.
 */
export function spentSnapshot(run: Pick<Run, "wait_snapshot_id">, state: string, fields: RunFields): string | null {
  if (!run.wait_snapshot_id) return null;
  return isTerminalState(state) || fields.wait_snapshot_id === null ? run.wait_snapshot_id : null;
}

/** Why a 0.1 definition refuses an approval request: its Worker asks a Question instead. */
export const NO_APPROVAL_REQUESTS =
  'a 0.1 definition has no approval requests: ask a Question with the choices "approve" and "decline"';

/** The wait state each kind of Worker request puts a run in, by the request's `skill`. */
export const WAIT_REQUEST_STATES: Readonly<Record<string, string>> = {
  question: "AWAIT_ANSWER",
  approval: "AWAIT_APPROVAL",
  gate: "AWAIT_GATE",
};

/** The wait state a step's outcome asks for, or null when the outcome is a Stage result. */
export function waitStateOf(outcome: unknown): string | null {
  if (outcome === null || typeof outcome !== "object" || Array.isArray(outcome)) return null;
  const skill = (outcome as Dict).skill;
  return typeof skill === "string" && Object.hasOwn(WAIT_REQUEST_STATES, skill) ? WAIT_REQUEST_STATES[skill]! : null;
}

/** The step whose request a run waiting in `state` waits on: the latest succeeded step whose outcome asks for that wait. */
export function askingStep(steps: ReadonlyArray<Step>, state: string): Step | undefined {
  return steps
    .filter((s) => s.status === "succeeded" && waitStateOf(s.outcome) === state)
    .sort((a, b) => b.state_seq - a.state_seq)[0];
}

const strings = (value: unknown): Array<string> =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** A Worker's Question, as its step's outcome holds it. */
export function questionOf(outcome: Dict | null | undefined): { prompt: string; choices: Array<string> } {
  return { prompt: typeof outcome?.prompt === "string" ? outcome.prompt : "", choices: strings(outcome?.choices) };
}

/** A Worker's Approval request, as its step's outcome holds it. */
export function approvalOf(outcome: Dict | null | undefined): { kind: string; text: string } {
  return {
    kind: typeof outcome?.kind === "string" ? outcome.kind : "",
    text: typeof outcome?.text === "string" ? outcome.text : "",
  };
}

/** What the Worker asked for, in words: the text the resumed Worker is reminded of with the reply. */
export function requestText(outcome: Dict | null | undefined): string {
  if (outcome?.skill === "approval") {
    const { kind, text } = approvalOf(outcome);
    return kind ? `[${kind}] ${text}` : text;
  }
  if (outcome?.skill === "gate") return `${outcome.prompt}\n\nExpected reply: ${outcome.outputs}`;
  const { prompt, choices } = questionOf(outcome);
  return choices.length > 0 ? `${prompt}\n\nChoices: ${choices.join("; ")}` : prompt;
}

export const gateReason = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\r\n\u2028\u2029]+$/);
const gateVerdict = z.object({ name: z.string().min(1), opened: z.boolean(), reason: gateReason }).strict();
export const gateVerdicts = z.array(gateVerdict);
type GateVerdict = z.infer<typeof gateVerdict>;

export interface GateWaitRequest {
  skill: "gate";
  gate: string;
  prompt: string;
  outputs: string;
  gate_verdicts?: Array<GateVerdict>;
  pending_result?: Dict;
  reask_reason?: string;
}

export type GateReplies = Record<string, { outputs: string; reply: string }>;

/** A person's reply to a wait, kept as the resumed Stage's `runs.feedback` until that Stage's step ends. */
export interface WaitReply {
  source: "wait";
  /** The wait the reply ends. */
  wait: string;
  /** The resumed Stage: the one that resumes from the wait's snapshot. */
  stage: string;
  /** What the Worker asked for (requestText), redacted. */
  request: string;
  /** The person's reply (a chosen option, free text, or approval), redacted. */
  reply: string;
  gate?: { name: string; outputs: string };
  gates?: GateReplies;
}

/** The run's feedback when it is a reply to a wait, else null. */
export function waitReplyOf(feedback: Dict | null | undefined): WaitReply | null {
  if (
    !feedback ||
    feedback.source !== "wait" ||
    typeof feedback.stage !== "string" ||
    typeof feedback.reply !== "string"
  )
    return null;
  return feedback as WaitReply;
}
