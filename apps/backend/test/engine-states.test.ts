/**
 * The state lists in engine.ts stay in step: the fixed states (RECEIVED, the core's phases, the waits, STOPPED and the
 * terminal states) are everything a run record may show besides a blueprint's stages, and the narrower lists are parts of them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

import {
  CORE_PHASES,
  canCancelRunState,
  canContinueRun,
  canStopRunState,
  describeRunState,
} from "@factory/api/run-states";
import { load } from "../src/config.js";
import { isAgentState, isStepState, stateTimeoutS, TERMINAL, WAIT_STATES } from "../src/engine.js";
import { repoRoot } from "../src/paths.js";
import { ENGINE_DEF } from "./engine-definition.js";

const backend = join(repoRoot(), "apps", "backend");
const FIXED = ["RECEIVED", ...CORE_PHASES, ...WAIT_STATES, "STOPPED", ...TERMINAL];

/** Every state the engine names in a move: the literal in each move(run, "X") and finish(run, "X") call. Stages are never literals: they come from the blueprint. */
function statesTheEngineEnters(): Array<string> {
  const source = readFileSync(join(backend, "src", "engine.ts"), "utf8");
  return [...new Set([...source.matchAll(/\b(?:move|finish)\(run, "([A-Z_]+)"/g)].map((m) => m[1]!))];
}

test("the fixed states hold every literal state the engine moves a run to, and RECEIVED where runs start", () => {
  const entered = statesTheEngineEnters();
  expect(entered.length).toBeGreaterThan(3);
  for (const state of entered) expect(FIXED, state).toContain(state);
  expect(FIXED[0]).toBe("RECEIVED");
});

test("a step state is a leaf stage of the blueprint or a core phase; an agent state is a step state but OPEN_PR", () => {
  const cfg = load(ENGINE_DEF);
  for (const id of cfg.blueprint!.order) {
    expect(isStepState(cfg, id), id).toBe(true);
    expect(isAgentState(cfg, id), id).toBe(true);
  }
  for (const phase of CORE_PHASES) expect(isStepState(cfg, phase), phase).toBe(true);
  expect(CORE_PHASES.filter((s) => isAgentState(cfg, s))).toEqual(["GRADE"]);
  for (const state of ["RECEIVED", "STOPPED", ...WAIT_STATES, ...TERMINAL])
    expect(isStepState(cfg, state), state).toBe(false);
});

test("the waits are part of the fixed states", () => {
  for (const state of WAIT_STATES) expect(FIXED).toContain(state);
});

test("shared run-state descriptor classifies all five lifecycle classes and control guards", () => {
  // result verification
  expect(describeRunState("RECEIVED")).toMatchObject({
    lifecycle: "Queued",
    stoppable: true,
    resumable: false,
    terminal: false,
    permanentTerminal: false,
  });
  for (const state of ["triage", "GRADE", "OPEN_PR"]) {
    expect(describeRunState(state), state).toMatchObject({
      lifecycle: "Active",
      stoppable: true,
      resumable: false,
      terminal: false,
      permanentTerminal: false,
    });
  }
  for (const state of WAIT_STATES) {
    expect(describeRunState(state), state).toMatchObject({
      lifecycle: "Wait",
      stoppable: true,
      wait: true,
      needsOperator: true,
    });
  }
  expect(describeRunState("STOPPED")).toMatchObject({
    lifecycle: "Resumable",
    stoppable: false,
    resumable: true,
    terminal: false,
    permanentTerminal: false,
    needsOperator: false,
  });
  expect(describeRunState("ESCALATED")).toMatchObject({
    lifecycle: "Resumable",
    stoppable: false,
    resumable: true,
    terminal: true,
    permanentTerminal: false,
    needsOperator: true,
  });
  for (const state of ["DONE", "REJECTED", "CANCELLED"]) {
    expect(describeRunState(state), state).toMatchObject({
      lifecycle: "PermanentTerminal",
      stoppable: false,
      resumable: false,
      terminal: true,
      permanentTerminal: true,
      needsOperator: false,
    });
  }

  // Control guards
  expect(canStopRunState("OPEN_PR")).toBe(true);
  expect(canStopRunState("DONE")).toBe(false);
  expect(canCancelRunState("ESCALATED")).toBe(true);
  expect(canCancelRunState("DONE")).toBe(false);
  expect(canContinueRun("STOPPED", "implement")).toBe(true);
  expect(canContinueRun("ESCALATED", "verify")).toBe(true);
  expect(canContinueRun("STOPPED", null)).toBe(false);
  expect(canContinueRun("ESCALATED", null)).toBe(false);
  expect(canContinueRun("implement", "implement")).toBe(false);
  expect(canContinueRun("DONE", "OPEN_PR")).toBe(false);
});

test("stateTimeoutS returns null for queued/resumable/permanent-terminal, and timeoutS for active states and waits", () => {
  // result verification
  const cfg = load(ENGINE_DEF);
  for (const state of ["RECEIVED", "STOPPED", "ESCALATED", "DONE", "REJECTED", "CANCELLED"]) {
    expect(stateTimeoutS(cfg, state), state).toBeNull();
  }
  expect(stateTimeoutS(cfg, "triage")).toBe(cfg.timeoutS("triage"));
  expect(stateTimeoutS(cfg, "AWAIT_ANSWER")).toBe(cfg.timeoutS("AWAIT_ANSWER"));
});
