/**
 * The dashboard chat's tool contract, shared by the dashboard (apps/browser), the backend
 * (apps/backend/src/chat.ts, chat-routes.ts) and the E2E suite's scripted agent
 * (apps/backend/test/e2e/fake-chat-agent.ts). Names and shapes only: what the tools do, in words
 * the model reads, is the core's chat prompt (core-templates.tsx). Types: chat.d.ts.
 */

/** The chat agent's id in the AG-UI routes: <base>/agent/CHAT_AGENT/run. */
export const CHAT_AGENT = "factory";

/** The read tools, which run on the server, in an in-process MCP server of this name. */
export const READ_TOOL_SERVER = "factory";
/** The read tools' own names, without READ_TOOL_PREFIX. */
export const READ_TOOL_NAMES = ["list_runs", "get_run", "why_escalated"];
/** A read tool as a tool call names it: mcp__<server>__<tool>. */
export const READ_TOOL_PREFIX = `mcp__${READ_TOOL_SERVER}__`;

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

/** The request header that names the factory a Run Thread is used through (chat-routes.ts). */
export const RUN_THREAD_FACTORY_HEADER = "X-Run-Thread-Factory";

/** The state a newly created run enters while waiting for an execution slot. */
export const QUEUED_STATE = "RECEIVED";

/** The core's active phases after the blueprint: a step each, and none of them a stage a route can name. */
export const CORE_PHASES = ["GRADE", "OPEN_PR"];

/**
 * The fixed states in which a run waits on a person: a Run Thread's messages do not go to the Foreman there. AWAIT_ANSWER
 * and AWAIT_APPROVAL are mid-Stage waits: a Worker's Question or Approval request, with the sandbox snapshotted and released
 * until the person responds (ADR 0002).
 */
export const FIXED_WAIT_STATES = ["NEEDS_INFO", "AWAIT_PLAN_APPROVAL", "AWAIT_ANSWER", "AWAIT_APPROVAL"];

/** Alias for FIXED_WAIT_STATES: fixed wait states that lock Run Thread chat. */
export const RUN_THREAD_GATES = FIXED_WAIT_STATES;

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

/** Whether a run state is a gate's wait: one of RUN_THREAD_GATES, or a blueprint gate's `gate:<stage>`. */
export const isRunThreadGate = isWaitState;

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

/**
 * The action tools, which the browser declares and runs after the operator approves: each one's
 * dashboard action (POST /api/dashboard/runs/:id/<action>) and parameters (JSON Schema).
 */
export const ACTION_TOOLS = {
  answer_run: {
    action: "answer",
    pinsStateSeq: true,
    parameters: {
      type: "object",
      properties: { run_id: { type: "string" }, answer: { type: "string" } },
      required: ["run_id", "answer"],
    },
  },
  approve_run: {
    action: "approve",
    pinsStateSeq: true,
    parameters: { type: "object", properties: { run_id: { type: "string" } }, required: ["run_id"] },
  },
  decline_run: {
    action: "decline",
    pinsStateSeq: true,
    parameters: {
      type: "object",
      properties: { run_id: { type: "string" }, note: { type: "string" } },
      required: ["run_id", "note"],
    },
  },
  request_changes_run: {
    action: "request-changes",
    pinsStateSeq: true,
    parameters: {
      type: "object",
      properties: { run_id: { type: "string" }, feedback: { type: "string" } },
      required: ["run_id", "feedback"],
    },
  },
  retry_run: {
    action: "retry",
    pinsStateSeq: false,
    parameters: {
      type: "object",
      properties: { run_id: { type: "string" }, note: { type: "string" } },
      required: ["run_id"],
    },
  },
};
