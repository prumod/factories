/**
 * decideReattach's rule for the core phases: a workflow step in OPEN_PR or GRADE is never re-attached, while a Foreman
 * follow-up that runs while the run sits in either phase is. The restart itself is covered in reattach.test.ts.
 */
import { describe, expect, test } from "vitest";

import { decideReattach } from "../src/reattach.js";
import type { ReattachFacts } from "../src/reattach.js";

/** A running Claude step at `state` whose sandbox is listed, with everything else re-attachable. */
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
