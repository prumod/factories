export const ACTION_STATES = {
  answer: ["AWAIT_ANSWER"],
  reply: ["AWAIT_GATE"],
  retry: ["ESCALATED", "REJECTED"],
};

export const QUEUED_STATE = "RECEIVED";

export const CORE_PHASES = ["GRADE", "OPEN_PR"];

export const FIXED_WAIT_STATES = ["AWAIT_ANSWER", "AWAIT_GATE"];

export const RESUMABLE_STATES = ["STOPPED", "ESCALATED"];

export const PERMANENT_TERMINAL_STATES = ["DONE", "REJECTED", "CANCELLED"];

export const TERMINAL_STATES = ["DONE", "REJECTED", "ESCALATED", "CANCELLED"];

export const ATTENTION_STATES = [...FIXED_WAIT_STATES, "ESCALATED"];

export const STAGE_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;

export const isWaitState = (state) => FIXED_WAIT_STATES.includes(state);

export const isResumableState = (state) => RESUMABLE_STATES.includes(state);

export const isPermanentTerminalState = (state) => PERMANENT_TERMINAL_STATES.includes(state);

export const isTerminalState = (state) => TERMINAL_STATES.includes(state);

export const looksLikeStepState = (state) => STAGE_NAME_PATTERN.test(state) || CORE_PHASES.includes(state);

export const isAttentionState = (state) => ATTENTION_STATES.includes(state);

export function describeRunState(state) {
  const lifecycle = lifecycleOf(state);
  const escalated = state === "ESCALATED";
  return { lifecycle, ...LIFECYCLE_FLAGS[lifecycle], ...(escalated ? { terminal: true, needsOperator: true } : {}) };
}

const NO_FLAGS = {
  stoppable: false,
  resumable: false,
  terminal: false,
  permanentTerminal: false,
  wait: false,
  needsOperator: false,
};

const LIFECYCLE_FLAGS = {
  Queued: { ...NO_FLAGS, stoppable: true },
  PermanentTerminal: { ...NO_FLAGS, terminal: true, permanentTerminal: true },
  Resumable: { ...NO_FLAGS, resumable: true },
  Wait: { ...NO_FLAGS, stoppable: true, wait: true, needsOperator: true },
  Active: { ...NO_FLAGS, stoppable: true },
  Historical: NO_FLAGS,
};

const lifecycleOf = (state) => {
  if (state === QUEUED_STATE) return "Queued";
  if (isPermanentTerminalState(state)) return "PermanentTerminal";
  if (isResumableState(state)) return "Resumable";
  if (isWaitState(state)) return "Wait";
  return looksLikeStepState(state) ? "Active" : "Historical";
};

export const canStopRunState = (state) => describeRunState(state).stoppable;

export const canContinueRun = (state, resumeState) =>
  isResumableState(state) && typeof resumeState === "string" && resumeState.length > 0;

export const canCancelRunState = (state) => !isPermanentTerminalState(state);
