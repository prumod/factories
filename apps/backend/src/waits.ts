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
import type { Step } from "./db.js";

type Dict = Record<string, any>;

/** The wait state each kind of Worker request puts a run in, by the request's `skill`. */
export const WAIT_REQUEST_STATES: Readonly<Record<string, string>> = { question: "AWAIT_ANSWER" };

/** The wait state a step's outcome asks for, or null when the outcome is a Stage result. */
export function waitStateOf(outcome: unknown): string | null {
  if (outcome === null || typeof outcome !== "object" || Array.isArray(outcome)) return null;
  const skill = (outcome as Dict).skill;
  return typeof skill === "string" && Object.hasOwn(WAIT_REQUEST_STATES, skill) ? WAIT_REQUEST_STATES[skill]! : null;
}

/** The step whose request a run waiting in `state` waits on: the latest succeeded step whose outcome asks for that wait. */
export function askingStep(steps: ReadonlyArray<Step>, state: string): Step | undefined {
  return steps.filter((s) => s.status === "succeeded" && waitStateOf(s.outcome) === state).sort((a, b) => b.state_seq - a.state_seq)[0];
}

const strings = (value: unknown): Array<string> => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/** A Worker's Question, as its step's outcome holds it. */
export function questionOf(outcome: Dict | null | undefined): { prompt: string; choices: Array<string> } {
  return { prompt: typeof outcome?.prompt === "string" ? outcome.prompt : "", choices: strings(outcome?.choices) };
}

/** What the Worker asked for, in words: the text the resumed Worker is reminded of with the reply. */
export function requestText(outcome: Dict | null | undefined): string {
  const { prompt, choices } = questionOf(outcome);
  return choices.length > 0 ? `${prompt}\n\nChoices: ${choices.join("; ")}` : prompt;
}

/** A person's reply to a wait, kept as the resumed Stage's `runs.feedback` until that Stage's step ends. */
export interface WaitReply {
  source: "wait";
  /** The wait the reply ends (AWAIT_ANSWER). */
  wait: string;
  /** The asking Stage: the one that resumes from the wait's snapshot. */
  stage: string;
  /** What the Worker asked for (requestText), redacted. */
  request: string;
  /** The person's reply (a chosen option or free text), redacted. */
  reply: string;
}

/** The run's feedback when it is a reply to a wait, else null. */
export function waitReplyOf(feedback: Dict | null | undefined): WaitReply | null {
  if (!feedback || feedback.source !== "wait" || typeof feedback.stage !== "string" || typeof feedback.reply !== "string") return null;
  return feedback as WaitReply;
}
