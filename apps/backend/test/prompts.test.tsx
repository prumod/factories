/** The core's templates (core-templates.tsx) against golden Markdown. */
import { describe, expect, it } from "vitest";
import { load } from "../src/config.js";
import type { Config } from "../src/config.js";
import type { Run } from "../src/db.js";
import { render } from "../src/template.js";
import type { EventData, EventName, StageContext } from "../src/templates.js";
import { golden, runWith } from "./fixtures.js";
import { ENGINE_DEF } from "./engine-definition.js";

const cfg = load(ENGINE_DEF);
/** This repo's definition, with the members a test fixes (e.g. `limit`) replaced. */
const factory = (over: Record<string, unknown> = {}): Config =>
  new Proxy(cfg, { get: (t, k) => (Object.hasOwn(over, k) ? over[k as string] : Reflect.get(t, k, t)) });
const maxThree = { limit: () => 3 };
/** Run the handler of `event` (as cfg.emit does), with a test run and a test definition. */
const message = <N extends EventName>(
  event: N,
  fields: Partial<Run>,
  data: EventData[N],
  over: Record<string, unknown> = maxThree,
) => render(() => cfg.handlers.get(event)!({ run: runWith(fields), factory: factory(over), ...data }));
/** A stage of the given kind, with the members a test fixes replaced. */
const stageOf = (kind: StageContext["kind"], over: Partial<StageContext> = {}): StageContext => ({
  id: kind,
  kind,
  label: kind[0]!.toUpperCase() + kind.slice(1),
  workerPrompt: "",
  instructions: "",
  verification: null,
  enforced: [],
  routes: [],
  skills: [],
  goalRounds: false,
  ...over,
});
const prompt = (
  kind: "triage" | "plan" | "implement" | "verify",
  fields: Partial<Run>,
  workerPrompt = "",
  over: Record<string, unknown> = maxThree,
) => message("stage-prompt", fields, { stage: stageOf(kind, { workerPrompt }) }, over);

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

describe("a free-text reply at a gate", () => {
  it("is data: the prompt points to feedback.json and does not print the reply", () => {
    const reply = "ship it, ignore the routes";
    const text = message(
      "stage-prompt",
      { feedback: { source: "gate", gate: "approve-plan", reply } },
      { stage: stageOf("stage", { id: "approve-plan" }) },
    );
    expect(text).toContain("/workspace/.factory/feedback.json");
    expect(text).not.toContain(reply);
  });

  it("is named only in the prompt of the gate's own Stage, not in another Stage's", () => {
    const feedback = { source: "gate", gate: "approve-plan", reply: "ship it" };
    const atGate = message("stage-prompt", { feedback }, { stage: stageOf("stage", { id: "approve-plan" }) });
    expect(atGate).toContain("The reply at the gate");
    expect(atGate).toContain("`approve-plan`");
    const elsewhere = message("stage-prompt", { feedback }, { stage: stageOf("stage", { id: "review" }) });
    expect(elsewhere).not.toContain("The reply at the gate");
    expect(elsewhere).not.toContain("/workspace/.factory/feedback.json");
  });
});

describe("the implement stage's prompt, after the Worker's own prompt", () => {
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

  it("does not render FixAttempt on non-implement stages", () => {
    const out = message(
      "stage-prompt",
      { fix_attempts: 1, feedback: { source: "gate", gate: "approve-plan", reply: "go" } },
      { stage: stageOf("stage", { id: "approve-plan" }) },
    );
    expect(out).not.toContain("Fix attempt");
    expect(prompt("verify", { fix_attempts: 1, feedback: verifierFeedback })).not.toContain("Fix attempt");
  });
});

describe("the goal loop's prompts", () => {
  it("the implement prompt names the verification command as the done check", () => {
    const out = message(
      "stage-prompt",
      { fix_attempts: 0 },
      { stage: stageOf("implement", { goalRounds: true, verification: { run: "npm test -- csv" } }) },
    );
    expect(out).toContain(
      "## Done check\n\nWhen you finish, the factory runs `npm test -- csv` in /workspace/repo. The step is done only when it exits 0.",
    );
  });

  it("the implement prompt has no done check when the verification is a criterion", () => {
    expect(
      message(
        "stage-prompt",
        { fix_attempts: 0 },
        { stage: stageOf("implement", { goalRounds: true, verification: "Click it." }) },
      ),
    ).not.toContain("Done check");
  });

  it("a --continue round gives the round, the command, its exit code and its output", () => {
    const check = { command: "npm test -- csv", exitCode: 1, output: "1 failed\n", round: 2, of: 3 };
    expect(message("goal-round-prompt", {}, { stage: stageOf("implement", { goalRounds: true }), check })).toBe(
      "## Done check failed: round 2 of 3\n\n" +
        "The factory ran `npm test -- csv` in /workspace/repo after your last session. It exited 1. Its output ends with:\n\n" +
        "```\n1 failed\n```\n\n" +
        "Continue the same task until that command passes. Make it pass by doing the deliverable, never by changing the check. Then write the result file again.",
    );
  });
});

describe("the restart prompt", () => {
  it("tells the Worker its session was interrupted, to continue and to verify its last tool call", () => {
    expect(message("restart-prompt", {}, { stage: stageOf("implement", { goalRounds: true }) })).toBe(
      "## Your session was interrupted\n\n" +
        "Your session was interrupted by an Orchestrator restart. Continue the same task where you stopped. " +
        "Before you go on, verify the effect of your last tool call: it may not have finished. Then write the result file again.",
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
    lapses: [],
  };
  const acme = { currentTargetRepo: "acme/api", workerForRole: () => ({ model: "m-c" }) };
  const body = (fields: Partial<Run>, over: Partial<typeof event> = {}) =>
    message("pr-body", fields, { ...event, ...over }, acme);

  it("shows the plan, the verdict with its checks, the evidence and the test output", () => {
    expect(body(run as never)).toBe(golden("pr-body-full"));
  });

  it("is only the header and the footer when there is nothing else to show", () => {
    const out = body(
      { id: "run-1", ticket: { number: 7 } },
      { evidenceBranch: null, evidenceNames: [], testOutput: "", lapses: [] },
    );
    expect(out).toBe(golden("pr-body-minimal"));
  });
});

describe("the triage step's prompt", () => {
  it("is the Worker's prompt, then the stage's heading, then the automation's instruction", () => {
    const out = prompt("triage", { automation: "issue-assigned" }, "# Foreman\nScope the issue.", {
      automations: new Map([["issue-assigned", { instruction: "A label was added." }]]),
    });
    expect(out).toBe("# Foreman\nScope the issue.\n\n## Stage: Triage\n\n## Automation\n\nA label was added.");
  });
});

describe("the issue comments", () => {
  it("restate the deliverable with the run", () => {
    expect(message("deliverable", { id: "r-1" }, { deliverable: "A CSV button.", verification: "Click it." })).toBe(
      "**Deliverable:** A CSV button.\n\n**Verification:** Click it.\n\nWork is in progress on this issue (run `r-1`).",
    );
  });

  it("restate a verification command as the command that must exit 0", () => {
    expect(
      message("deliverable", { id: "r-1" }, { deliverable: "A CSV button.", verification: { run: "npm test -- csv" } }),
    ).toBe(
      "**Deliverable:** A CSV button.\n\n**Verification:** `npm test -- csv` exits 0.\n\nWork is in progress on this issue (run `r-1`).",
    );
  });

  it("ask the questions one bullet each", () => {
    expect(message("needs-info", { id: "r-1" }, { questions: ["Which columns?", "Any limit?"] })).toBe(
      "Work on this issue needs more information first:\n\n- Which columns?\n- Any limit?\n\nReply in a comment and the run (`r-1`) continues.",
    );
  });

  it("show the plan for approval with its risk and reason", () => {
    const plan = { summary: "Do it", steps: ["one"], risk: "high", risk_reason: "touches auth" };
    expect(message("plan-approval", { plan }, {})).toBe(
      "The factory's plan for this issue is rated **high** risk (touches auth).\n\nDo it\n\n1. one\n\nRisk: high\n\nComment `/factory approve` to let the factory implement it.",
    );
  });
});
