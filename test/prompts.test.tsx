import { describe, expect, it } from "vitest";
import { implementExtra, prBodyView, workOrderView } from "../src/prompts.js";
import { render } from "../src/template.js";
import { ctxWith, golden, runWith } from "./fixtures.js";

const verifierFeedback = {
  source: "verifier",
  verdict: {
    commit_sha: "a91c2e0",
    checks: [
      { name: "tests pass", result: "pass", detail: "48 passed" },
      { name: "csv quoting", result: "fail", detail: '"Smith, J" split into two columns' },
    ],
  },
};

const PROTECTED = [".github/workflows/**", ".github/CODEOWNERS"];

describe("the implement step's prompt", () => {
  it("on the first attempt, lists only the protected paths", () => {
    expect(render(implementExtra(PROTECTED, "npm test"), ctxWith({ fix_attempts: 0 }))).toBe(golden("implement-first-attempt"));
  });

  it("after a verifier rejection, names the attempt, the commit and the failed checks", () => {
    expect(render(implementExtra(PROTECTED, "npm test"), ctxWith({ fix_attempts: 2, feedback: verifierFeedback }, 3))).toBe(golden("implement-fix-verifier"));
  });

  it("after an implementer failure, states the reason", () => {
    const feedback = { source: "implement", reason: "tests fail", implement: {} };
    expect(render(implementExtra(PROTECTED, "npm test"), ctxWith({ fix_attempts: 1, feedback }, 3))).toBe(golden("implement-fix-implement"));
  });
});

describe("the pull request body", () => {
  const run = {
    id: "run-1",
    ticket: { number: 7 },
    plan: { summary: "Do it", steps: ["one", "two"], risk: "low" },
    verdict: {
      verdict: "pass",
      commit_sha: "abc",
      model: "m-v",
      tamper_check: "clean",
      summary: "all good",
      checks: [
        { name: "a", result: "pass", detail: "x|y" },
        { name: "b", result: "fail", detail: null },
      ],
    },
  };
  const view = {
    repo: "acme/api",
    evidenceBranch: "factory/issue-7-x-evidence" as string | null,
    evidenceNames: ["log.txt", "s.PNG"],
    coderModel: "m-c",
    testOutput: "1 failed",
  };
  const body = (fields: Parameters<typeof runWith>[0], over: Partial<typeof view> = {}) =>
    render(prBodyView({ ...view, ...over }), { run: runWith(fields), maxFixAttempts: 3 });

  it("shows the plan, the verdict with its checks, the evidence and the test output", () => {
    expect(body(run as never)).toBe(golden("pr-body-full"));
  });

  it("is only the header and the footer when there is nothing else to show", () => {
    const out = body({ id: "run-1", ticket: { number: 7 } } as never, { evidenceBranch: null, evidenceNames: [], testOutput: "" });
    expect(out).toBe(golden("pr-body-minimal"));
  });
});

describe("the SuperPlane work order body", () => {
  const ticket = { url: "https://github.com/o/r/issues/42", body: "Add a CSV button.\n\nKeep filters." };

  it("is the issue URL, the run and the issue text", () => {
    expect(render(workOrderView, ctxWith({ id: "r-7f3a", ticket } as never))).toBe(
      "https://github.com/o/r/issues/42\n\nFactory run `r-7f3a`.\n\nAdd a CSV button.\n\nKeep filters.",
    );
  });

  it("leaves out an empty issue text", () => {
    expect(render(workOrderView, ctxWith({ id: "r-7f3a", ticket: { ...ticket, body: "" } } as never))).toBe(
      "https://github.com/o/r/issues/42\n\nFactory run `r-7f3a`.",
    );
  });
});
