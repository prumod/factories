import { z } from "zod";

import { isTerminalState } from "@factory/api/run-states";

import type { Run, RunFields, Step } from "./db.js";

type Dict = Record<string, any>;

export function spentSnapshot(run: Pick<Run, "wait_snapshot_id">, state: string, fields: RunFields): string | null {
  if (!run.wait_snapshot_id) return null;
  return isTerminalState(state) || fields.wait_snapshot_id === null ? run.wait_snapshot_id : null;
}

export const WAIT_REQUEST_STATES: Readonly<Record<string, string>> = {
  question: "AWAIT_ANSWER",
  gate: "AWAIT_GATE",
};

export function waitStateOf(outcome: unknown): string | null {
  if (outcome === null || typeof outcome !== "object" || Array.isArray(outcome)) return null;
  const skill = (outcome as Dict).skill;
  return typeof skill === "string" && Object.hasOwn(WAIT_REQUEST_STATES, skill) ? WAIT_REQUEST_STATES[skill]! : null;
}

export const waitReplyReason = (verb: "answered" | "replied", text: string): string => `the operator ${verb}: ${text}`;

export const isWaitReplyReason = (reason: string | null): boolean =>
  /^the operator (answered|replied): /.test(reason ?? "");

export function askingStep(steps: ReadonlyArray<Step>, state: string): Step | undefined {
  return steps
    .filter((s) => s.status === "succeeded" && waitStateOf(s.outcome) === state)
    .sort((a, b) => b.state_seq - a.state_seq)[0];
}

const strings = (value: unknown): Array<string> =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

export function questionOf(outcome: Dict | null | undefined): { prompt: string; choices: Array<string> } {
  return { prompt: typeof outcome?.prompt === "string" ? outcome.prompt : "", choices: strings(outcome?.choices) };
}

export function requestText(outcome: Dict | null | undefined): string {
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

export interface WaitReply {
  source: "wait";
  wait: string;
  stage: string;
  request: string;
  reply: string;
  gate?: { name: string; outputs: string };
  gates?: GateReplies;
}

export function waitReplyForStage(
  snapshot: string | null | undefined,
  feedback: Dict | null | undefined,
  stage: string,
): WaitReply | null {
  if (
    !snapshot ||
    !feedback ||
    feedback.source !== "wait" ||
    feedback.stage !== stage ||
    typeof feedback.reply !== "string"
  )
    return null;
  return feedback as WaitReply;
}
