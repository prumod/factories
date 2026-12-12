/**
 * The state lists in engine.ts stay in step: the fixed states (RECEIVED, the core's phases, the waits, STOPPED and the
 * terminal states) are everything a run record may show besides a blueprint's stages, and the narrower lists are parts of them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

import { canCancelRunState, canContinueRun, canStopRunState, describeRunState } from "@factory/api/run-states";
import { load } from "../src/config.js";
import {
  CORE_PHASES,
  isAgentState,
  isStepState,
  isStoppable,
  runPhase,
  stateTimeoutS,
  TERMINAL,
  WAIT_STATES,
} from "../src/engine.js";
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

test("the fixed states and a stage ID are exactly the states a run record may show", () => {
  const schema = JSON.parse(readFileSync(join(backend, "schemas", "run-record.schema.json"), "utf8"));
  const [fixed, stage] = schema.properties.states.items.properties.state.anyOf;
  expect([...FIXED].sort()).toEqual([...fixed.enum].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  const cfg = load(ENGINE_DEF);
  for (const id of cfg.blueprint!.order) expect(new RegExp(stage.pattern).test(id), id).toBe(true);
  // A stage ID cannot collide with a fixed state: the fixed ones are uppercase.
  for (const state of FIXED) expect(new RegExp(stage.pattern).test(state), state).toBe(false);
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

test("a run waiting at a gate is a wait: not a step, not an agent state, and it can be stopped", () => {
  const cfg = load(ENGINE_DEF);
  expect(runPhase({ state: "gate:approve-plan" })).toBe("waiting");
  expect(isStepState(cfg, "gate:approve-plan")).toBe(false);
  expect(isAgentState(cfg, "gate:approve-plan")).toBe(false);
  expect(isStoppable(cfg, "gate:approve-plan")).toBe(true);
  // The gate's Stage itself runs once a person answers: that step is an agent state.
  expect(isAgentState(cfg, "approve-plan")).toBe(true);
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
  for (const state of ["triage", "work.verify", "GRADE", "OPEN_PR"]) {
    expect(describeRunState(state), state).toMatchObject({
      lifecycle: "Active",
      stoppable: true,
      resumable: false,
      terminal: false,
      permanentTerminal: false,
    });
  }
  for (const state of ["NEEDS_INFO", "AWAIT_PLAN_APPROVAL"]) {
    expect(describeRunState(state), state).toMatchObject({
      lifecycle: "Wait",
      stoppable: true,
      wait: true,
      fixedWait: true,
      gateWait: false,
      needsOperator: true,
    });
  }
  expect(describeRunState("gate:approve-plan")).toMatchObject({
    lifecycle: "Wait",
    stoppable: true,
    wait: true,
    fixedWait: false,
    gateWait: true,
    needsOperator: true,
  });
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

test("stateTimeoutS returns null for queued/resumable/permanent-terminal, gateTimeoutS for gates, and timeoutS for active and fixed waits", () => {
  // result verification
  const cfg = load(ENGINE_DEF);
  for (const state of ["RECEIVED", "STOPPED", "ESCALATED", "DONE", "REJECTED", "CANCELLED"]) {
    expect(stateTimeoutS(cfg, state), state).toBeNull();
  }
  expect(stateTimeoutS(cfg, "triage")).toBe(cfg.timeoutS("triage"));
  expect(stateTimeoutS(cfg, "NEEDS_INFO")).toBe(cfg.timeoutS("NEEDS_INFO"));
  expect(stateTimeoutS(cfg, "gate:approve-plan")).toBe(cfg.gateTimeoutS("approve-plan"));
  expect(stateTimeoutS(cfg, "gate:no-limit-gate")).toBeNull();
});

test("a gate wait is a state the run record may show: a stage ID under the gate: prefix", () => {
  const schema = JSON.parse(readFileSync(join(backend, "schemas", "run-record.schema.json"), "utf8"));
  const alternatives = schema.properties.states.items.properties.state.anyOf;
  const gateWait = alternatives.find((a: { pattern?: string }) => a.pattern?.startsWith("^gate:"));
  expect(gateWait, "run-record.schema.json has no alternative for a gate wait").toBeDefined();
  expect(new RegExp(gateWait.pattern).test("gate:approve-plan")).toBe(true);
  expect(new RegExp(gateWait.pattern).test("gate:work.review")).toBe(true);
  expect(new RegExp(gateWait.pattern).test("approve-plan")).toBe(false);
  expect(new RegExp(gateWait.pattern).test("gate:")).toBe(false);
});
