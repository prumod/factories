/**
 * The state lists in engine.ts stay in step: PIPELINE (the run page's phase order) holds every
 * non-terminal state the engine can move a run to, and the narrower lists are parts of it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

import { AGENT_STATES, PIPELINE, STEP_STATES, TERMINAL, WAIT_STATES } from "../src/engine.js";
import { repoRoot } from "../src/paths.js";

const backend = join(repoRoot(), "apps", "backend");

/** Every state the engine moves a run to: the literal in each move(run, "X") and finish(run, "X") call. */
function statesTheEngineEnters(): Array<string> {
  const source = readFileSync(join(backend, "src", "engine.ts"), "utf-8");
  return [...new Set([...source.matchAll(/\b(?:move|finish)\(run, "([A-Z_]+)"/g)].map((m) => m[1]!))];
}

test("PIPELINE holds every non-terminal state the engine moves a run to, and RECEIVED where runs start", () => {
  const entered = statesTheEngineEnters();
  expect(entered.length).toBeGreaterThan(5);
  for (const state of entered) expect([...PIPELINE, ...TERMINAL], state).toContain(state);
  expect(PIPELINE[0]).toBe("RECEIVED");
});

test("PIPELINE and TERMINAL together are exactly the states a run record may show", () => {
  const schema = JSON.parse(readFileSync(join(backend, "schemas", "run-record.schema.json"), "utf-8"));
  const recorded: Array<string> = schema.properties.states.items.properties.state.enum;
  expect([...PIPELINE, ...TERMINAL].sort()).toEqual([...recorded].sort());
});

test.each([
  ["STEP_STATES", STEP_STATES],
  ["AGENT_STATES", AGENT_STATES],
  ["WAIT_STATES", WAIT_STATES],
])("%s is part of PIPELINE", (_name, states) => {
  for (const state of states) expect(PIPELINE).toContain(state);
});
