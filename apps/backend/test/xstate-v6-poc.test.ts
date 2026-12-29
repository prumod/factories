import { describe, expect, test } from "vitest";

import { operatorLifecycleMachine } from "../src/xstate-v6-poc.js";

describe("XState v6 operator lifecycle proof of concept", () => {
  test("stops an active run and continues to its recorded Stage", () => {
    const active = operatorLifecycleMachine.transition(operatorLifecycleMachine.initialState, {
      type: "stop",
      stateSeq: 0,
    })[0];
    const resumed = operatorLifecycleMachine.transition(active, { type: "continue", stateSeq: 1 })[0];

    expect(active.value).toBe("stopped");
    expect(active.context).toMatchObject({ runState: "STOPPED", resumeState: "RECEIVED", stateSeq: 1 });
    expect(resumed.value).toBe("active");
    expect(resumed.context).toMatchObject({ runState: "RECEIVED", resumeState: null, stateSeq: 2 });
  });

  test("drops stale operator replies without changing the snapshot", () => {
    const waiting = {
      ...operatorLifecycleMachine.initialState,
      value: "waitingForAnswer" as const,
      context: { runState: "plan", resumeState: "plan", stateSeq: 4 },
    };
    const stale = operatorLifecycleMachine.transition(waiting, { type: "answer", stateSeq: 3 })[0];

    expect(stale).toBe(waiting);
  });
});
