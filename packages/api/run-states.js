/**
 * The states each operator action accepts a run in. The engine (apps/backend/src/engine.ts) refuses
 * the action in any other state; the dashboard's card warns before the operator approves it there.
 */
export const ACTION_STATES = {
  answer: ["AWAIT_ANSWER"],
  reply: ["AWAIT_GATE"],
  retry: ["ESCALATED", "REJECTED"],
};

/** The state a newly created run enters while waiting for an execution slot. */
export const QUEUED_STATE = "RECEIVED";

/** The core's active phases after the blueprint: a step each, and none of them a stage a route can name. */
export const CORE_PHASES = ["GRADE", "OPEN_PR"];

/** Human waits inside a Stage. The sandbox is snapshotted and released until a reply arrives. */
export const FIXED_WAIT_STATES = ["AWAIT_ANSWER", "AWAIT_GATE"];

/** States from which Continue may resume a run (when resume_state is non-null). */
export const RESUMABLE_STATES = ["STOPPED", "ESCALATED"];

/** Permanent terminal states: the run is permanently ended and cannot be stopped, continued, or cancelled. */
export const PERMANENT_TERMINAL_STATES = ["DONE", "REJECTED", "CANCELLED"];

/** All terminal states (excluded from open runs; reassignment after these starts a new run). */
export const TERMINAL_STATES = ["DONE", "REJECTED", "ESCALATED", "CANCELLED"];

/** Fixed states in which a run needs a person's attention (Run Thread opened on entry). */
export const ATTENTION_STATES = [...FIXED_WAIT_STATES, "ESCALATED"];

/** Stage names supported by the runtime. */
export const STAGE_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;

/** Whether a run waits for a reply inside a Stage. */
export const isWaitState = (state) => FIXED_WAIT_STATES.includes(state);

/** Whether a run state is a resumable state (STOPPED or ESCALATED). */
export const isResumableState = (state) => RESUMABLE_STATES.includes(state);

/** Whether a run state is permanently terminal (DONE, REJECTED, or CANCELLED). */
export const isPermanentTerminalState = (state) => PERMANENT_TERMINAL_STATES.includes(state);

/** Whether a run state is terminal (DONE, REJECTED, ESCALATED, or CANCELLED). */
export const isTerminalState = (state) => TERMINAL_STATES.includes(state);

/** Whether a run state looks like a step state (blueprint leaf stage ID or core phase) without consulting a blueprint. */
export const looksLikeStepState = (state) => STAGE_NAME_PATTERN.test(state) || CORE_PHASES.includes(state);

/** Whether a run state needs a person's attention (Gates, Questions or ESCALATED). */
export const isAttentionState = (state) => ATTENTION_STATES.includes(state);

/**
 * Classify a run state by its lifecycle:
 * Queued (RECEIVED), Active (leaf stage, GRADE, OPEN_PR), Wait (Gates and Questions),
 * Resumable (STOPPED, ESCALATED), PermanentTerminal (DONE, REJECTED, CANCELLED),
 * or Historical (an unrecognized state).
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
      needsOperator: false,
    };
  }
  return {
    lifecycle: "Historical",
    stoppable: false,
    resumable: false,
    terminal: false,
    permanentTerminal: false,
    wait: false,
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
