/**
 * The dashboard chat's tool contract, shared by the dashboard (apps/browser), the backend
 * (apps/backend/src/chat.ts, chat-routes.ts) and the E2E suite's scripted agent
 * (apps/backend/test/e2e/fake-chat-agent.ts). Names and shapes only: what the tools do, in words
 * the model reads, is the definition's chat prompt (config/prompts/chat.tsx). Types: chat.d.ts.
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
  answer: ["NEEDS_INFO"],
  approve: ["AWAIT_PLAN_APPROVAL"],
  "request-changes": ["AWAIT_PLAN_APPROVAL"],
  retry: ["ESCALATED", "REJECTED"],
};

/** The request header that names the factory a Run Thread is used through (chat-routes.ts). */
export const RUN_THREAD_FACTORY_HEADER = "X-Run-Thread-Factory";

/** The fixed states in which a run waits at a gate: a Run Thread's messages do not go to the Foreman there. */
export const RUN_THREAD_GATES = ["NEEDS_INFO", "AWAIT_PLAN_APPROVAL"];

/** The prefix of a blueprint gate's wait state: `gate:` and the gate's Stage ID (apps/backend/src/blueprint.ts gateWaitOf). */
export const GATE_WAIT_PREFIX = "gate:";

/** Whether a run state is a gate's wait: one of RUN_THREAD_GATES, or a blueprint gate's `gate:<stage>`. */
export const isRunThreadGate = (state) => RUN_THREAD_GATES.includes(state) || state.startsWith(GATE_WAIT_PREFIX);

/**
 * The action tools, which the browser declares and runs after the operator approves: each one's
 * dashboard action (POST /api/dashboard/runs/:id/<action>) and parameters (JSON Schema).
 */
export const ACTION_TOOLS = {
  answer_run: {
    action: "answer",
    parameters: { type: "object", properties: { run_id: { type: "string" }, answer: { type: "string" } }, required: ["run_id", "answer"] },
  },
  approve_run: {
    action: "approve",
    parameters: { type: "object", properties: { run_id: { type: "string" } }, required: ["run_id"] },
  },
  request_changes_run: {
    action: "request-changes",
    parameters: { type: "object", properties: { run_id: { type: "string" }, feedback: { type: "string" } }, required: ["run_id", "feedback"] },
  },
  retry_run: {
    action: "retry",
    parameters: { type: "object", properties: { run_id: { type: "string" }, note: { type: "string" } }, required: ["run_id"] },
  },
};
