/** This repo's definition templates (messages/, prompts/) against golden Markdown. */
import { describe, expect, it } from "vitest";
import { load } from "../src/config.js";
import { render, type Context } from "../src/template.js";
import type { MessageName, MessageProps, PrBodyData, PromptName, PromptProps } from "../src/templates.js";
import { ctxWith, golden, runWith } from "./fixtures.js";
import { DEF } from "./helpers.js";

const cfg = load(DEF);
const prompt = <S extends PromptName>(step: S, props: PromptProps[S], ctx: Context) => render(() => cfg.prompts.get(step)!(props), ctx);
const message = <N extends MessageName>(name: N, props: MessageProps[N], ctx: Context) => render(() => cfg.messages.get(name)!(props), ctx);
const implement = { agentPrompt: "", protectedPaths: [".github/workflows/**", ".github/CODEOWNERS"], testCommand: "npm test" };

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

describe("the implement step's prompt, after the agent's own prompt", () => {
  it("on the first attempt, lists only the protected paths", () => {
    expect(prompt("implement", implement, ctxWith({ fix_attempts: 0 }))).toBe(golden("implement-first-attempt"));
  });

  it("after a verifier rejection, names the attempt, the commit and the failed checks", () => {
    expect(prompt("implement", implement, ctxWith({ fix_attempts: 2, feedback: verifierFeedback }, 3))).toBe(golden("implement-fix-verifier"));
  });

  it("after an implementer failure, states the reason", () => {
    const feedback = { source: "implement", reason: "tests fail", implement: {} };
    expect(prompt("implement", implement, ctxWith({ fix_attempts: 1, feedback }, 3))).toBe(golden("implement-fix-implement"));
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
  const view: PrBodyData = {
    repo: "acme/api",
    evidenceBranch: "factory/issue-7-x-evidence",
    evidenceNames: ["log.txt", "s.PNG"],
    coderModel: "m-c",
    testOutput: "1 failed",
  };
  const body = (fields: Parameters<typeof runWith>[0], over: Partial<typeof view> = {}) =>
    message("pr-body", { ...view, ...over }, { run: runWith(fields), maxFixAttempts: 3 });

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
    expect(message("work-order", {}, ctxWith({ id: "r-7f3a", ticket } as never))).toBe(
      "https://github.com/o/r/issues/42\n\nFactory run `r-7f3a`.\n\nAdd a CSV button.\n\nKeep filters.",
    );
  });

  it("leaves out an empty issue text", () => {
    expect(message("work-order", {}, ctxWith({ id: "r-7f3a", ticket: { ...ticket, body: "" } } as never))).toBe(
      "https://github.com/o/r/issues/42\n\nFactory run `r-7f3a`.",
    );
  });
});

describe("the triage step's prompt", () => {
  it("is the agent's prompt, then the automation's instruction", () => {
    const out = prompt("triage", { agentPrompt: "# Foreman\nScope the issue.", instruction: "A label was added." }, ctxWith({}));
    expect(out).toBe("# Foreman\nScope the issue.\n\n## Automation\n\nA label was added.");
  });
});

describe("the issue comments", () => {
  it("restate the deliverable with the run", () => {
    expect(message("deliverable", { deliverable: "A CSV button.", verification: "Click it." }, ctxWith({ id: "r-1" }))).toBe(
      "**Deliverable:** A CSV button.\n\n**Verification:** Click it.\n\nThe factory is working on this issue (run `r-1`).",
    );
  });

  it("ask the questions one bullet each", () => {
    expect(message("needs-info", { questions: ["Which columns?", "Any limit?"] }, ctxWith({ id: "r-1" }))).toBe(
      "The factory needs more information before it can work on this issue:\n\n- Which columns?\n- Any limit?\n\nReply in a comment and the run (`r-1`) continues.",
    );
  });

  it("show the plan for approval with its risk and reason", () => {
    const plan = { summary: "Do it", steps: ["one"], risk: "high", risk_reason: "touches auth" };
    expect(message("plan-approval", {}, ctxWith({ plan }))).toBe(
      "The factory's plan for this issue is rated **high** risk (touches auth).\n\nDo it\n\n1. one\n\nRisk: high\n\nComment `/factory approve` to let the factory implement it.",
    );
  });
});
