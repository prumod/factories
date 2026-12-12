/** An operator action on a run: POST /api/dashboard/runs/:id/<action>. */
export type RunAction = "answer" | "approve" | "decline" | "request-changes" | "retry";
/** Operator actions a run can need, including blueprint gate actions. */
export type RunNeedAction = RunAction | "route" | "reply";
/** The states each action accepts a run in. */
export declare const ACTION_STATES: { readonly [Action in RunAction]: ReadonlyArray<string> };
export declare const QUEUED_STATE: "RECEIVED";
export declare const CORE_PHASES: ReadonlyArray<string>;
export declare const FIXED_WAIT_STATES: ReadonlyArray<string>;
/** The prefix of a blueprint gate's wait state: `gate:` and the gate's dot-path Stage ID. */
export declare const GATE_WAIT_PREFIX: "gate:";
export declare const RESUMABLE_STATES: ReadonlyArray<string>;
export declare const PERMANENT_TERMINAL_STATES: ReadonlyArray<string>;
export declare const TERMINAL_STATES: ReadonlyArray<string>;
export declare const ATTENTION_STATES: ReadonlyArray<string>;
/** The states in which a run waits at a gate: the fixed waits, and a blueprint gate's `gate:<stage>` wait. */
export type RunThreadGateState =
  | "NEEDS_INFO"
  | "AWAIT_PLAN_APPROVAL"
  | "AWAIT_ANSWER"
  | "AWAIT_GATE"
  | "AWAIT_APPROVAL"
  | `gate:${string}`;
export type RunLifecycleClass = "Queued" | "Active" | "Wait" | "Resumable" | "PermanentTerminal";
export interface RunStateDescriptor {
  readonly lifecycle: RunLifecycleClass;
  readonly stoppable: boolean;
  readonly resumable: boolean;
  readonly terminal: boolean;
  readonly permanentTerminal: boolean;
  readonly wait: boolean;
  readonly fixedWait: boolean;
  readonly gateWait: boolean;
  readonly needsOperator: boolean;
}
export declare function isGateWait(state: string): state is `gate:${string}`;
export declare function isFixedWait(state: string): boolean;
export declare function isWaitState(state: string): state is RunThreadGateState;
export declare function isResumableState(state: string): boolean;
export declare function isPermanentTerminalState(state: string): boolean;
export declare function isTerminalState(state: string): boolean;
/** One Stage name segment: the names a 0.1 Blueprint may use, and each dot-separated part of a v1alpha2 Stage ID. */
export declare const STAGE_NAME_PATTERN: RegExp;
export declare function looksLikeStepState(state: string): boolean;
export declare function isAttentionState(state: string): boolean;
export declare function describeRunState(state: string): RunStateDescriptor;
export declare function canStopRunState(state: string): boolean;
export declare function canContinueRun(state: string, resumeState: string | null | undefined): boolean;
export declare function canCancelRunState(state: string): boolean;
