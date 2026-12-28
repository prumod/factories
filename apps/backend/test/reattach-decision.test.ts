import { describe, expect, test } from "vitest";

import { decideReattach } from "../src/reattach.js";
import type { ReattachFacts } from "../src/reattach.js";

function facts(state: string, isFollowUp: boolean): ReattachFacts {
  return {
    enabled: true,
    step: {
      status: "running",
      provider: "claude",
      state,
      stateSeq: 4,
      isFollowUp,
      sandboxId: "sb-1",
      reattaches: 0,
      agentCommandUnknown: false,
    },
    run: { state, stateSeq: 4, revertPending: false },
    stageHarness: "claude",
    sandbox: "present",
  };
}

describe("re-attach in the core phases", () => {
  test.each([
    ["OPEN_PR", "OPEN_PR runs no agent"],
    ["GRADE", "the Grading phase is not re-attached"],
  ])("a workflow step in %s is interrupted", (state, reason) => {
    expect(decideReattach(facts(state, false))).toEqual({ kind: "interrupt", reason });
  });

  test.each(["OPEN_PR", "GRADE"])("a Foreman follow-up running while the run is in %s is re-attached", (state) => {
    expect(decideReattach(facts(state, true))).toEqual({ kind: "reattach" });
  });
});
