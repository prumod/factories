/** Pure XState v6 beta proof of concept for the run lifecycle's operator event policy. */
import { expect, test } from "vitest";

import { initialRunLifecycle, transitionRunLifecycle } from "../src/run-lifecycle-machine.js";
import type { RunLifecycleSnapshot } from "../src/run-lifecycle-machine.js";

const advance = (snapshot: RunLifecycleSnapshot, event: Parameters<typeof transitionRunLifecycle>[1]) =>
  transitionRunLifecycle(snapshot, event);

test("keeps a human wait and its answer tied to the same Stage", () => {
  const started = advance(initialRunLifecycle(), { type: "START", state: "implement" });
  const waiting = advance(started, { type: "WAIT", state: "AWAIT_GATE", stage: "implement" });
  const resumed = advance(waiting, { type: "ANSWER", reply: "approved" });

  expect(started.matches("active")).toBe(true);
  expect(waiting).toMatchObject({ value: "waiting", context: { runState: "AWAIT_GATE", waitStage: "implement" } });
  expect(resumed).toMatchObject({ value: "active", context: { runState: "implement", waitStage: null } });
});

test("Stop and Continue round-trip the exact dynamic Stage name", () => {
  const active = advance(initialRunLifecycle(), { type: "START", state: "verify" });
  const stopped = advance(active, { type: "STOP" });
  const continued = advance(stopped, { type: "CONTINUE" });

  expect(stopped).toMatchObject({ value: "stopped", context: { runState: "verify", resumeState: "verify" } });
  expect(continued).toMatchObject({ value: "active", context: { runState: "verify", resumeState: null } });
});

test("Stop while waiting preserves the wait state and snapshot ownership", () => {
  const waiting = advance(advance(initialRunLifecycle(), { type: "START", state: "implement" }), {
    type: "WAIT",
    state: "AWAIT_GATE",
    stage: "implement",
  });
  const stopped = advance(waiting, { type: "STOP" });
  const continued = advance(stopped, { type: "CONTINUE" });

  expect(stopped).toMatchObject({ value: "stopped", context: { runState: "AWAIT_GATE", resumeState: "AWAIT_GATE" } });
  expect(continued).toMatchObject({ value: "waiting", context: { runState: "AWAIT_GATE", waitStage: "implement" } });
});

test("an escalation can be continued, while a terminal run ignores later events", () => {
  const active = advance(initialRunLifecycle(), { type: "START", state: "plan" });
  const escalated = advance(active, { type: "ESCALATE", reason: "step failed" });
  const continued = advance(escalated, { type: "CONTINUE" });
  const done = advance(continued, { type: "COMPLETE" });
  const afterDone = advance(done, { type: "STOP" });

  expect(escalated).toMatchObject({ value: "escalated", context: { runState: "plan", resumeState: "plan" } });
  expect(continued.matches("active")).toBe(true);
  expect(done).toMatchObject({ value: "done", context: { runState: "DONE" } });
  expect(afterDone).toEqual(done);
});

test("forbidden events are no-ops, including Continue without a resume target", () => {
  const initial = initialRunLifecycle();
  const invalidContinue = advance(initial, { type: "CONTINUE" });
  const waiting = advance(advance(initial, { type: "START", state: "implement" }), {
    type: "WAIT",
    state: "AWAIT_ANSWER",
    stage: "implement",
  });
  const invalidStart = advance(waiting, { type: "START", state: "other" });

  expect(invalidContinue).toEqual(initial);
  expect(invalidStart).toEqual(waiting);
});
