/** Types of chat.js: the dashboard chat's tool contract. */

export declare const CHAT_AGENT: "factory";

export declare const READ_TOOL_SERVER: "factory";
export type ReadToolName = "list_runs" | "get_run" | "why_escalated";
export declare const READ_TOOL_NAMES: ReadonlyArray<ReadToolName>;
export declare const READ_TOOL_PREFIX: "mcp__factory__";

/** An operator action on a run: POST /api/dashboard/runs/:id/<action>. */
export type RunAction = "answer" | "approve" | "request-changes" | "retry";
/** The states each action accepts a run in. */
export declare const ACTION_STATES: { readonly [A in RunAction]: ReadonlyArray<string> };
export declare const RUN_THREAD_FACTORY_HEADER: "X-Run-Thread-Factory";
/** The prefix of a blueprint gate's wait state: `gate:` and the gate's dot-path Stage ID. */
export declare const GATE_WAIT_PREFIX: "gate:";
/** The states in which a run waits at a gate: the fixed waits, and a blueprint gate's `gate:<stage>` wait. */
export type RunThreadGateState = "NEEDS_INFO" | "AWAIT_PLAN_APPROVAL" | `gate:${string}`;
export declare const RUN_THREAD_GATES: ReadonlyArray<string>;
export declare function isRunThreadGate(state: string): state is RunThreadGateState;
export type ActionToolName = "answer_run" | "approve_run" | "request_changes_run" | "retry_run";

/** An action tool's parameters as JSON Schema: an object of string properties. */
export interface ActionToolParameters {
  type: "object";
  properties: { [name: string]: { type: "string" } };
  required: Array<string>;
}

export declare const ACTION_TOOLS: {
  readonly answer_run: { readonly action: "answer"; readonly parameters: ActionToolParameters };
  readonly approve_run: { readonly action: "approve"; readonly parameters: ActionToolParameters };
  readonly request_changes_run: { readonly action: "request-changes"; readonly parameters: ActionToolParameters };
  readonly retry_run: { readonly action: "retry"; readonly parameters: ActionToolParameters };
};

/** What the model passes to an action tool. */
export interface ActionToolArgs {
  run_id: string;
  /** answer_run: the answer to the run's questions. */
  answer?: string;
  /** request_changes_run: what the operator wants changed in the plan. */
  feedback?: string;
  /** retry_run: an optional note for the new run's agents. */
  note?: string;
}

/**
 * An action tool's result, as the model receives it (JSON): the action was done (with the run as it
 * is now; for a retry, the new run), the factory refused it (nothing changed), or the operator
 * rejected it (nothing changed). `text` is the answer or note as the operator approved it;
 * `recorded: false` says posting it on the issue failed.
 */
export type ActionToolResult =
  | { status: "done"; run: { id: string; state: string; issue: number; page: string }; text?: string; recorded?: boolean }
  | { status: "refused"; error: string }
  | { status: "declined" };
