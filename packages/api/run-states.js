/**
 * The states each operator action accepts a run in. The engine (apps/backend/src/engine.ts) refuses
 * the action in any other state; the dashboard's card warns before the operator approves it there.
 */
export const ACTION_STATES = {
  answer: ["NEEDS_INFO", "AWAIT_ANSWER"],
  approve: ["AWAIT_PLAN_APPROVAL", "AWAIT_APPROVAL"],
  decline: ["AWAIT_APPROVAL"],
  "request-changes": ["AWAIT_PLAN_APPROVAL"],
  retry: ["ESCALATED", "REJECTED"],
};

/** The state a newly created run enters while waiting for an execution slot. */
export const QUEUED_STATE = "RECEIVED";

/** The core's active phases after the blueprint: a step each, and none of them a stage a route can name. */
export const CORE_PHASES = ["GRADE", "OPEN_PR"];

/**
 * The fixed states in which a run waits on a person: a Run Thread's messages do not go to the Foreman there. AWAIT_ANSWER
 * AWAIT_APPROVAL, and AWAIT_GATE are mid-Stage waits, with the sandbox snapshotted and released
 * until the person responds (ADR 0002).
 */
export const FIXED_WAIT_STATES = ["NEEDS_INFO", "AWAIT_PLAN_APPROVAL", "AWAIT_ANSWER", "AWAIT_APPROVAL", "AWAIT_GATE"];

/** The prefix of a blueprint gate's wait state: `gate:` and the gate's Stage ID (apps/backend/src/blueprint.ts gateWaitOf). */
export const GATE_WAIT_PREFIX = "gate:";

/** States from which Continue may resume a run (when resume_state is non-null). */
export const RESUMABLE_STATES = ["STOPPED", "ESCALATED"];

/** Permanent terminal states: the run is permanently ended and cannot be stopped, continued, or cancelled. */
export const PERMANENT_TERMINAL_STATES = ["DONE", "REJECTED", "CANCELLED"];

/** All terminal states (excluded from open runs; reassignment after these starts a new run). */
export const TERMINAL_STATES = ["DONE", "REJECTED", "ESCALATED", "CANCELLED"];

/** Fixed states in which a run needs a person's attention (Run Thread opened on entry). */
export const ATTENTION_STATES = [...FIXED_WAIT_STATES, "ESCALATED"];

/** One Stage name segment: the names a 0.1 Blueprint may use, and each dot-separated part of a v1alpha2 Stage ID. */
export const STAGE_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;

const STAGE_ID_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/;

/** Whether a run state is a blueprint gate's `gate:<stage>` wait. */
export const isGateWait = (state) => state.startsWith(GATE_WAIT_PREFIX);

/** Whether a run state is one of the fixed wait states. */
export const isFixedWait = (state) => FIXED_WAIT_STATES.includes(state);

/** Whether a run state is a wait state (fixed wait or blueprint gate `gate:<stage>`). */
export const isWaitState = (state) => isFixedWait(state) || isGateWait(state);

/** Whether a run state is a resumable state (STOPPED or ESCALATED). */
export const isResumableState = (state) => RESUMABLE_STATES.includes(state);

/** Whether a run state is permanently terminal (DONE, REJECTED, or CANCELLED). */
export const isPermanentTerminalState = (state) => PERMANENT_TERMINAL_STATES.includes(state);

/** Whether a run state is terminal (DONE, REJECTED, ESCALATED, or CANCELLED). */
export const isTerminalState = (state) => TERMINAL_STATES.includes(state);

/** Whether a run state looks like a step state (blueprint leaf stage ID or core phase) without consulting a blueprint. */
export const looksLikeStepState = (state) => STAGE_ID_PATTERN.test(state) || CORE_PHASES.includes(state);

/** Whether a run state needs a person's attention (fixed waits, blueprint gates, or ESCALATED). */
export const isAttentionState = (state) => ATTENTION_STATES.includes(state) || isGateWait(state);

/**
 * Classify a run state into one of the five lifecycle classes:
 * Queued (RECEIVED), Active (leaf stage, GRADE, OPEN_PR), Wait (fixed waits and gate waits),
 * Resumable (STOPPED, ESCALATED), or PermanentTerminal (DONE, REJECTED, CANCELLED).
 */
export function describeRunState(state) {
  if (state === QUEUED_STATE) {
    return {
      lifecycle: "Queued",
      stoppable: true,
      resumable: false,
      terminal: false,
      permanentTerminal: false,
      wait: false,
      fixedWait: false,
      gateWait: false,
      needsOperator: false,
    };
  }
  if (isPermanentTerminalState(state)) {
    return {
      lifecycle: "PermanentTerminal",
      stoppable: false,
      resumable: false,
      terminal: true,
      permanentTerminal: true,
      wait: false,
      fixedWait: false,
      gateWait: false,
      needsOperator: false,
    };
  }
  if (isResumableState(state)) {
    const escalated = state === "ESCALATED";
    return {
      lifecycle: "Resumable",
      stoppable: false,
      resumable: true,
      terminal: escalated,
      permanentTerminal: false,
      wait: false,
      fixedWait: false,
      gateWait: false,
      needsOperator: escalated,
    };
  }
  if (isWaitState(state)) {
    return {
      lifecycle: "Wait",
      stoppable: true,
      resumable: false,
      terminal: false,
      permanentTerminal: false,
      wait: true,
      fixedWait: isFixedWait(state),
      gateWait: isGateWait(state),
      needsOperator: true,
    };
  }
  if (looksLikeStepState(state)) {
    return {
      lifecycle: "Active",
      stoppable: true,
      resumable: false,
      terminal: false,
      permanentTerminal: false,
      wait: false,
      fixedWait: false,
      gateWait: false,
      needsOperator: false,
    };
  }
  return {
    lifecycle: "Wait",
    stoppable: false,
    resumable: false,
    terminal: false,
    permanentTerminal: false,
    wait: true,
    fixedWait: false,
    gateWait: false,
    needsOperator: false,
  };
}

/** Whether Stop is allowed in this run state (without consulting a blueprint). */
export const canStopRunState = (state) => describeRunState(state).stoppable;

/** Whether Continue is allowed: only in Resumable states (STOPPED, ESCALATED) with a non-null resume target. */
export const canContinueRun = (state, resumeState) =>
  isResumableState(state) && typeof resumeState === "string" && resumeState.length > 0;

/** Whether Cancel is allowed in this run state: any state that is not permanently terminal. */
export const canCancelRunState = (state) => !isPermanentTerminalState(state);
