/** This repo's definition templates (messages/, prompts/) against golden Markdown. */
import { describe, expect, it } from "vitest";
import { load, type Agent, type Config } from "../src/config.js";
import type { Run } from "../src/db.js";
import { render } from "../src/template.js";
import type { EventData, EventName } from "../src/templates.js";
import { golden, runWith } from "./fixtures.js";
import { DEF } from "./helpers.js";

const cfg = load(DEF);
/** This repo's definition, with the members a test fixes (e.g. `limit`) replaced. */
const factory = (over: Record<string, unknown> = {}): Config =>
  new Proxy(cfg, { get: (t, k) => (Object.hasOwn(over, k) ? over[k as string] : Reflect.get(t, k, t)) });
const maxThree = { limit: () => 3 };
/** Run the handler of `event` (as cfg.emit does), with a test run and a test definition. */
const message = <N extends EventName>(event: N, fields: Partial<Run>, data: EventData[N], over: Record<string, unknown> = maxThree) =>
  render(() => cfg.handlers.get(event)!({ run: runWith(fields), factory: factory(over), ...data }));
const prompt = (step: "triage" | "plan" | "implement" | "verify", fields: Partial<Run>, agentPrompt = "", over: Record<string, unknown> = maxThree) =>
  message(`${step}-prompt`, fields, { agent: { prompt: agentPrompt } as Agent }, over);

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
    expect(prompt("implement", { fix_attempts: 0 })).toBe(golden("implement-first-attempt"));
  });

  it("after a verifier rejection, names the attempt, the commit and the failed checks", () => {
    expect(prompt("implement", { fix_attempts: 2, feedback: verifierFeedback })).toBe(golden("implement-fix-verifier"));
  });

  it("after an implementer failure, states the reason", () => {
    const feedback = { source: "implement", reason: "tests fail", implement: {} };
    expect(prompt("implement", { fix_attempts: 1, feedback })).toBe(golden("implement-fix-implement"));
  });
});

describe("the goal loop's prompts", () => {
  const agent = { prompt: "" } as Agent;

  it("the implement prompt names the verification command as the done check", () => {
    const out = message("implement-prompt", { fix_attempts: 0 }, { agent, verification: { run: "npm test -- csv" } });
    expect(out).toContain(
      "## Done check\n\nWhen you finish, the factory runs `npm test -- csv` in /workspace/repo. The step is done only when it exits 0.",
    );
  });

  it("the implement prompt has no done check when the verification is a criterion", () => {
    expect(message("implement-prompt", { fix_attempts: 0 }, { agent, verification: "Click it." })).not.toContain("Done check");
  });

  it("a --continue round gives the round, the command, its exit code and its output", () => {
    const check = { command: "npm test -- csv", exitCode: 1, output: "1 failed\n", round: 2, of: 3 };
    expect(message("goal-round-prompt", {}, { agent, check })).toBe(
      "## Done check failed: round 2 of 3\n\n" +
        "The factory ran `npm test -- csv` in /workspace/repo after your last session. It exited 1. Its output ends with:\n\n" +
        "```\n1 failed\n```\n\n" +
        "Continue the same task until that command passes. Make it pass by doing the deliverable, never by changing the check. Then write the result file again.",
    );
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
  const event: EventData["pr-body"] = {
    evidenceBranch: "factory/issue-7-x-evidence",
    evidenceNames: ["log.txt", "s.PNG"],
    testOutput: "1 failed",
  };
  const acme = { targetRepo: "acme/api", agentForState: () => ({ model: "m-c" }) };
  const body = (fields: Partial<Run>, over: Partial<typeof event> = {}) => message("pr-body", fields, { ...event, ...over }, acme);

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
    expect(message("work-order", { id: "r-7f3a", ticket } as never, {})).toBe(
      "https://github.com/o/r/issues/42\n\nFactory run `r-7f3a`.\n\nAdd a CSV button.\n\nKeep filters.",
    );
  });

  it("leaves out an empty issue text", () => {
    expect(message("work-order", { id: "r-7f3a", ticket: { ...ticket, body: "" } } as never, {})).toBe(
      "https://github.com/o/r/issues/42\n\nFactory run `r-7f3a`.",
    );
  });
});

describe("the triage step's prompt", () => {
  it("is the agent's prompt, then the automation's instruction", () => {
    const out = prompt("triage", { automation: "issue-assigned" }, "# Foreman\nScope the issue.", {
      issueTrigger: (name: string) => ({ name, instruction: "A label was added." }),
    });
    expect(out).toBe("# Foreman\nScope the issue.\n\n## Automation\n\nA label was added.");
  });
});

describe("the issue comments", () => {
  it("restate the deliverable with the run", () => {
    expect(message("deliverable", { id: "r-1" }, { deliverable: "A CSV button.", verification: "Click it." })).toBe(
      "**Deliverable:** A CSV button.\n\n**Verification:** Click it.\n\nThe factory is working on this issue (run `r-1`).",
    );
  });

  it("restate a verification command as the command that must exit 0", () => {
    expect(message("deliverable", { id: "r-1" }, { deliverable: "A CSV button.", verification: { run: "npm test -- csv" } })).toBe(
      "**Deliverable:** A CSV button.\n\n**Verification:** `npm test -- csv` exits 0.\n\nThe factory is working on this issue (run `r-1`).",
    );
  });

  it("ask the questions one bullet each", () => {
    expect(message("needs-info", { id: "r-1" }, { questions: ["Which columns?", "Any limit?"] })).toBe(
      "The factory needs more information before it can work on this issue:\n\n- Which columns?\n- Any limit?\n\nReply in a comment and the run (`r-1`) continues.",
    );
  });

  it("show the plan for approval with its risk and reason", () => {
    const plan = { summary: "Do it", steps: ["one"], risk: "high", risk_reason: "touches auth" };
    expect(message("plan-approval", { plan }, {})).toBe(
      "The factory's plan for this issue is rated **high** risk (touches auth).\n\nDo it\n\n1. one\n\nRisk: high\n\nComment `/factory approve` to let the factory implement it.",
    );
  });
});
