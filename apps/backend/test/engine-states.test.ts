/**
 * The state lists in engine.ts stay in step: the fixed states (RECEIVED, the core's phases, the waits, STOPPED and the
 * terminal states) are everything a run record may show besides a blueprint's stages, and the narrower lists are parts of them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

import { load } from "../src/config.js";
import { CORE_PHASES, isAgentState, isStepState, TERMINAL, WAIT_STATES } from "../src/engine.js";
import { repoRoot } from "../src/paths.js";
import { ENGINE_DEF } from "./engine-definition.js";

const backend = join(repoRoot(), "apps", "backend");
const FIXED = ["RECEIVED", ...CORE_PHASES, ...WAIT_STATES, "STOPPED", ...TERMINAL];

/** Every state the engine names in a move: the literal in each move(run, "X") and finish(run, "X") call. Stages are never literals: they come from the blueprint. */
function statesTheEngineEnters(): string[] {
  const source = readFileSync(join(backend, "src", "engine.ts"), "utf-8");
  return [...new Set([...source.matchAll(/\b(?:move|finish)\(run, "([A-Z_]+)"/g)].map((m) => m[1]!))];
}

test("the fixed states hold every literal state the engine moves a run to, and RECEIVED where runs start", () => {
  const entered = statesTheEngineEnters();
  expect(entered.length).toBeGreaterThan(3);
  for (const state of entered) expect(FIXED, state).toContain(state);
  expect(FIXED[0]).toBe("RECEIVED");
});

test("the fixed states and a stage ID are exactly the states a run record may show", () => {
  const schema = JSON.parse(readFileSync(join(backend, "schemas", "run-record.schema.json"), "utf-8"));
  const [fixed, stage] = schema.properties.states.items.properties.state.anyOf;
  expect([...FIXED].sort()).toEqual([...fixed.enum].sort());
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
  for (const state of ["RECEIVED", "STOPPED", ...WAIT_STATES, ...TERMINAL]) expect(isStepState(cfg, state), state).toBe(false);
});

test("the waits are part of the fixed states", () => {
  for (const state of WAIT_STATES) expect(FIXED).toContain(state);
});
