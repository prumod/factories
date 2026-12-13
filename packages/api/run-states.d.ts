/** An operator action on a run: POST /api/dashboard/runs/:id/<action>. */
export type RunAction = "answer" | "reply" | "retry";
/** The states each action accepts a run in. */
export declare const ACTION_STATES: { readonly [Action in RunAction]: ReadonlyArray<string> };
export declare const QUEUED_STATE: "RECEIVED";
export declare const CORE_PHASES: ReadonlyArray<string>;
export declare const FIXED_WAIT_STATES: ReadonlyArray<string>;
export declare const RESUMABLE_STATES: ReadonlyArray<string>;
export declare const PERMANENT_TERMINAL_STATES: ReadonlyArray<string>;
export declare const TERMINAL_STATES: ReadonlyArray<string>;
export declare const ATTENTION_STATES: ReadonlyArray<string>;
export type RunThreadGateState = "AWAIT_ANSWER" | "AWAIT_GATE";
export type RunLifecycleClass = "Queued" | "Active" | "Wait" | "Historical" | "Resumable" | "PermanentTerminal";
export interface RunStateDescriptor {
  readonly lifecycle: RunLifecycleClass;
  readonly stoppable: boolean;
  readonly resumable: boolean;
  readonly terminal: boolean;
  readonly permanentTerminal: boolean;
  readonly wait: boolean;
  readonly needsOperator: boolean;
}
export declare function isWaitState(state: string): state is RunThreadGateState;
export declare function isResumableState(state: string): boolean;
export declare function isPermanentTerminalState(state: string): boolean;
export declare function isTerminalState(state: string): boolean;
export declare const STAGE_NAME_PATTERN: RegExp;
export declare function looksLikeStepState(state: string): boolean;
export declare function isAttentionState(state: string): boolean;
export declare function describeRunState(state: string): RunStateDescriptor;
export declare function canStopRunState(state: string): boolean;
export declare function canContinueRun(state: string, resumeState: string | null | undefined): boolean;
export declare function canCancelRunState(state: string): boolean;
