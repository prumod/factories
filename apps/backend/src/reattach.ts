/**
 * Whether an Orchestrator restart re-attaches a running step to its sandbox (spec #282, ADR 0005). A pure decision in
 * the manner of ADR 0003: it takes facts, not services, and returns the plan the engine's recovery carries out.
 */
import type { Harness } from "./config.js";

/** What the sandbox server lists for the step's sandbox: this step's own, none, or one that is not this step's. */
export type SandboxPresence = "present" | "missing" | "foreign";

/** The facts the decision needs about one step that was running when the Orchestrator stopped. */
export interface ReattachFacts {
  /** Re-attach is on (FACTORY_REATTACH is not 0). */
  enabled: boolean;
  step: {
    status: string;
    provider: Harness;
    state: string;
    stateSeq: number;
    isFollowUp: boolean;
    sandboxId: string | null;
    /** How many Orchestrator restarts re-attached the step before. */
    reattaches: number;
    /** An agent command was recorded as starting, and its id never was: an agent may run that no one can read or stop. */
    agentCommandUnknown: boolean;
  };
  /** The step's run; null when it no longer exists. */
  run: { state: string; stateSeq: number; revertPending: boolean } | null;
  /** The Harness the loaded definition gives the step's stage now; null when the definition has no stage of that ID. */
  stageHarness: Harness | null;
  /** The step's sandbox as listed; null when the sandboxes could not be listed. */
  sandbox: SandboxPresence | null;
}

export type ReattachPlan = { kind: "reattach" } | { kind: "interrupt"; reason: string };

/** The re-attaches a step may have had: the next Orchestrator restart interrupts it, so a step that crashes the Orchestrator cannot loop. */
export const MAX_REATTACHES = 3;

/** The states whose step runs no agent the Orchestrator can wait for: OPEN_PR runs none, GRADE prepares its sandbox again before its agent. */
const NOT_REATTACHED: Readonly<Record<string, string>> = {
  OPEN_PR: "OPEN_PR runs no agent",
  GRADE: "the Grading phase is not re-attached",
};

/** Re-attach the step, or interrupt it with the reason; the first rule that matches decides. */
export function decideReattach(facts: ReattachFacts): ReattachPlan {
  const { step, run } = facts;
  const interrupt = (reason: string): ReattachPlan => ({ kind: "interrupt", reason });
  if (!facts.enabled) return interrupt("re-attach is off");
  // An Owner or Member action (Stop, Cancel, Rewind, Rerun) moves the run or claims a Revert: it wins.
  if (step.status !== "running") return interrupt("the step is no longer running");
  if (run === null || run.state !== step.state || run.stateSeq !== step.stateSeq || run.revertPending)
    return interrupt("the run moved on");
  if (step.provider !== "claude") return interrupt(`its agent runs on ${step.provider}`);
  if (!step.isFollowUp && Object.hasOwn(NOT_REATTACHED, step.state)) return interrupt(NOT_REATTACHED[step.state]!);
  // A definition change since the step started can drop its stage or move it to another Harness: its agent is then not the stage's.
  if (facts.stageHarness === null) return interrupt("its stage is no longer in the definition");
  if (facts.stageHarness !== "claude") return interrupt(`its stage now runs on ${facts.stageHarness}`);
  if (facts.sandbox === null) return interrupt("the sandboxes could not be listed");
  if (step.sandboxId === null || facts.sandbox === "missing") return interrupt("its sandbox was gone");
  if (facts.sandbox === "foreign") return interrupt("its sandbox is not its own");
  if (step.agentCommandUnknown) return interrupt("its agent's command started with no id recorded");
  if (step.reattaches >= MAX_REATTACHES) return interrupt("re-attached too many times");
  return { kind: "reattach" };
}
