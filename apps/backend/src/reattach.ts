import type { Harness } from "./config.js";

export type SandboxPresence = "present" | "missing" | "foreign";

export interface ReattachFacts {
  enabled: boolean;
  step: {
    status: string;
    provider: Harness;
    state: string;
    stateSeq: number;
    isFollowUp: boolean;
    sandboxId: string | null;
    reattaches: number;
    agentCommandUnknown: boolean;
  };
  run: { state: string; stateSeq: number; revertPending: boolean } | null;
  stageHarness: Harness | null;
  sandbox: SandboxPresence | null;
}

export type ReattachPlan = { kind: "reattach" } | { kind: "interrupt"; reason: string };

export const MAX_REATTACHES = 3;

const NOT_REATTACHED: Readonly<Record<string, string>> = {
  OPEN_PR: "OPEN_PR runs no agent",
  GRADE: "the Grading phase is not re-attached",
};

export function decideReattach(facts: ReattachFacts): ReattachPlan {
  const { step, run } = facts;
  const interrupt = (reason: string): ReattachPlan => ({ kind: "interrupt", reason });
  if (!facts.enabled) return interrupt("re-attach is off");
  if (step.status !== "running") return interrupt("the step is no longer running");
  if (run === null || run.state !== step.state || run.stateSeq !== step.stateSeq || run.revertPending)
    return interrupt("the run moved on");
  if (step.provider !== "claude") return interrupt(`its agent runs on ${step.provider}`);
  if (!step.isFollowUp && Object.hasOwn(NOT_REATTACHED, step.state)) return interrupt(NOT_REATTACHED[step.state]!);
  if (facts.stageHarness === null) return interrupt("its stage is no longer in the definition");
  if (facts.stageHarness !== "claude") return interrupt(`its stage now runs on ${facts.stageHarness}`);
  if (facts.sandbox === null) return interrupt("the sandboxes could not be listed");
  if (step.sandboxId === null || facts.sandbox === "missing") return interrupt("its sandbox was gone");
  if (facts.sandbox === "foreign") return interrupt("its sandbox is not its own");
  if (step.agentCommandUnknown) return interrupt("its agent's command started with no id recorded");
  if (step.reattaches >= MAX_REATTACHES) return interrupt("re-attached too many times");
  return { kind: "reattach" };
}
