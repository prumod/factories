import {
  ACTION_STATES,
  ATTENTION_STATES,
  canCancelRunState,
  canContinueRun,
  canStopRunState,
  CORE_PHASES,
  describeRunState,
  FIXED_WAIT_STATES,
  isAttentionState,
  isPermanentTerminalState,
  isResumableState,
  isTerminalState,
  isWaitState,
  looksLikeStepState,
  PERMANENT_TERMINAL_STATES,
  QUEUED_STATE,
  RESUMABLE_STATES,
  TERMINAL_STATES,
} from "@factory/api/run-states";
import { describe, expect, test } from "vitest";

const KNOWN_FIXED_STATES = [
  QUEUED_STATE,
  ...CORE_PHASES,
  ...FIXED_WAIT_STATES,
  ...RESUMABLE_STATES,
  ...PERMANENT_TERMINAL_STATES,
];

const SAMPLE_STAGES = ["triage", "plan", "implement", "verify", "review_1", "a", "nested-stage_2"];
const SAMPLE_HISTORICAL = ["", "UNKNOWN", "AWAIT_APPROVAL", "1bad", "BadCase", "UPPER_CASE", "has space"];

describe("run-states lifecycle partition invariants", () => {
  test("all fixed state buckets are pairwise disjoint and cover TERMINAL_STATES", () => {
    const buckets = [
      [QUEUED_STATE],
      [...CORE_PHASES],
      [...FIXED_WAIT_STATES],
      [...RESUMABLE_STATES],
      [...PERMANENT_TERMINAL_STATES],
    ];
    const flat = buckets.flat();
    const unique = new Set(flat);
    const terminalExpected = new Set([...PERMANENT_TERMINAL_STATES, "ESCALATED"]);

    expect(unique.size).toBe(flat.length);
    expect(new Set(TERMINAL_STATES)).toEqual(terminalExpected);
    expect(new Set(ATTENTION_STATES)).toEqual(new Set([...FIXED_WAIT_STATES, "ESCALATED"]));
  });

  test("describeRunState flags agree with all predicate helpers for every known, stage, and historical state", () => {
    const allStates = [...KNOWN_FIXED_STATES, ...SAMPLE_STAGES, ...SAMPLE_HISTORICAL];
    const mismatches: Array<string> = [];

    for (const state of allStates) {
      const descriptor = describeRunState(state);
      if (descriptor.stoppable !== canStopRunState(state)) mismatches.push(`stoppable mismatch: ${state}`);
      if (descriptor.resumable !== isResumableState(state)) mismatches.push(`resumable mismatch: ${state}`);
      if (descriptor.terminal !== isTerminalState(state)) mismatches.push(`terminal mismatch: ${state}`);
      if (descriptor.permanentTerminal !== isPermanentTerminalState(state))
        mismatches.push(`permanentTerminal mismatch: ${state}`);
      if (descriptor.wait !== isWaitState(state)) mismatches.push(`wait mismatch: ${state}`);
      if (descriptor.needsOperator !== isAttentionState(state)) mismatches.push(`needsOperator mismatch: ${state}`);
      if (descriptor.permanentTerminal && descriptor.stoppable)
        mismatches.push(`permanent terminal is stoppable: ${state}`);
      if (descriptor.permanentTerminal && descriptor.resumable)
        mismatches.push(`permanent terminal is resumable: ${state}`);
      if (descriptor.permanentTerminal && canCancelRunState(state))
        mismatches.push(`permanent terminal is cancellable: ${state}`);
      if (!descriptor.permanentTerminal && !canCancelRunState(state))
        mismatches.push(`non-permanent state is not cancellable: ${state}`);
      if (descriptor.resumable && !canContinueRun(state, "triage"))
        mismatches.push(`resumable state cannot continue with target: ${state}`);
      if (descriptor.resumable && canContinueRun(state, null))
        mismatches.push(`resumable state continues without target: ${state}`);
      if (descriptor.resumable && canContinueRun(state, ""))
        mismatches.push(`resumable state continues with empty target: ${state}`);
      if (!descriptor.resumable && canContinueRun(state, "triage"))
        mismatches.push(`non-resumable state can continue: ${state}`);
    }

    expect(mismatches).toEqual([]);
  });

  test("stage names classify as Active while unrecognized uppercase/malformed strings classify as Historical", () => {
    const stageClasses = SAMPLE_STAGES.map((stage) => ({
      stage,
      lifecycle: describeRunState(stage).lifecycle,
      stepLike: looksLikeStepState(stage),
    }));
    const historicalClasses = SAMPLE_HISTORICAL.map((state) => ({
      state,
      lifecycle: describeRunState(state).lifecycle,
      stepLike: looksLikeStepState(state),
    }));

    expect(stageClasses.every((entry) => entry.lifecycle === "Active" && entry.stepLike)).toBe(true);
    expect(historicalClasses.every((entry) => entry.lifecycle === "Historical" && !entry.stepLike)).toBe(true);
  });

  test("ACTION_STATES only targets valid wait or terminal states", () => {
    const answerStates = ACTION_STATES.answer.map((state) => describeRunState(state).wait);
    const replyStates = ACTION_STATES.reply.map((state) => describeRunState(state).wait);
    const retryStates = ACTION_STATES.retry.map((state) => describeRunState(state).terminal);

    expect(answerStates.every(Boolean)).toBe(true);
    expect(replyStates.every(Boolean)).toBe(true);
    expect(retryStates.every(Boolean)).toBe(true);
  });
});
