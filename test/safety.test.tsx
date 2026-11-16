/**
 * Every template, rendered against every kind of run, must print clean Markdown:
 * no leaked JavaScript values, no loose HTML tags, no broken spacing.
 */
import { describe, expect, it } from "vitest";
import { load } from "../src/config.js";
import { render } from "../src/template.js";
import { MESSAGES, PROMPTS, type MessageProps, type PromptProps } from "../src/templates.js";
import { runWith } from "./fixtures.js";
import { DEF } from "./helpers.js";

const base = { id: "run-1", ticket: { number: 7 } };
const plan = { summary: "Add CSV export.", steps: ["Add toCsv", "Add the button"], files: ["src/csv.ts"], risk: "low" };
const verdict = {
  verdict: "fail",
  commit_sha: "a91c2e0",
  model: "m-v",
  tamper_check: "clean",
  summary: "Quoting is wrong.",
  checks: [
    { name: "tests pass", result: "pass", detail: "48 passed" },
    { name: "csv quoting", result: "fail", detail: '"Smith, J" | split' },
    { name: "no detail", result: "fail", detail: null },
  ],
};

/** The kinds of run a template can meet. */
const RUNS: Record<string, Record<string, unknown>> = {
  "nothing yet": { ...base },
  "first attempt": { ...base, plan, verdict },
  "fix after a verifier rejection": { ...base, plan, verdict, fix_attempts: 2, feedback: { source: "verifier", verdict } },
  "fix after an implementer failure": { ...base, plan, fix_attempts: 1, feedback: { source: "implement", reason: "tests fail", implement: {} } },
  "fix after failed CI": { ...base, plan, verdict, fix_attempts: 1, feedback: { source: "ci", checks: [{ name: "build" }] } },
  "fix after a deleted branch": { ...base, plan, fix_attempts: 1, feedback: { source: "open_pr", reason: "branch deleted" } },
  "high-risk plan without files": { ...base, plan: { ...plan, files: [], risk: "high", risk_reason: "touches auth" } },
  "verdict without checks": { ...base, plan, verdict: { ...verdict, checks: [] } },
};

const prData = { repo: "acme/api", evidenceBranch: "factory/issue-7-evidence", evidenceNames: ["log.txt", "s.png"], coderModel: "m-c", testOutput: "1 failed" };

const cfg = load(DEF);
const agentPrompt = "# Agent\nDo the step.";

/** Props for each template of this repo's definition: messages/<name>.tsx and prompts/<step>.tsx. */
const MESSAGE_PROPS: { [N in keyof MessageProps]: MessageProps[N][] } = {
  deliverable: [{ deliverable: "A CSV button.", verification: "Click it." }],
  "needs-info": [{ questions: ["Include hidden columns?", "Is there a row limit?"] }],
  "plan-approval": [{}],
  "pr-opened": [{ prUrl: "https://github.com/acme/api/pull/9" }],
  escalated: [{ reason: "timed out" }],
  rejected: [{ reason: "out of scope" }],
  "pr-body": [prData, { ...prData, evidenceBranch: null, evidenceNames: [], testOutput: "" }],
  "work-order": [{}],
  plan: [{}],
  verdict: [{}],
};
const PROMPT_PROPS: { [S in keyof PromptProps]: PromptProps[S][] } = {
  triage: [{ agentPrompt, instruction: "A label was added." }],
  plan: [{ agentPrompt }],
  implement: [{ agentPrompt, protectedPaths: [".github/workflows/**", ".github/CODEOWNERS"], testCommand: "npm test" }, { agentPrompt, protectedPaths: [], testCommand: null }],
  verify: [{ agentPrompt }],
};

/** Every template with every set of props, by the name the test reports. */
const TEMPLATES: Record<string, () => string> = {};
for (const [name, list] of Object.entries(MESSAGE_PROPS)) {
  list.forEach((props, i) => (TEMPLATES[`messages/${name} #${i + 1}`] = () => cfg.messages.get(name)!(props)));
}
for (const [name, list] of Object.entries(PROMPT_PROPS)) {
  list.forEach((props, i) => (TEMPLATES[`prompts/${name} #${i + 1}`] = () => cfg.prompts.get(name)!(props)));
}

const PROBLEMS: [string, RegExp][] = [
  ["a leaked JavaScript value", /\b(undefined|null|NaN)\b|\[object Object\]/],
  ["an HTML tag the runtime should have printed as Markdown", /<\/?(p|ul|ol|li|h[1-6]|strong|em|code|a)[\s>]/],
  ["more than one blank line in a row", /\n\n\n/],
  ["leading or trailing whitespace", /^\s|\s$/],
  ["trailing spaces on a line", /[ \t]$/m],
];

describe("every template, against every kind of run", () => {
  for (const [template, view] of Object.entries(TEMPLATES)) {
    for (const [kind, fields] of Object.entries(RUNS)) {
      it(`${template}: ${kind}`, () => {
        const out = render(view, { run: runWith(fields as never), maxFixAttempts: 3 });
        for (const [problem, pattern] of PROBLEMS) expect(out, `has ${problem}`).not.toMatch(pattern);
      });
    }
  }

  it("covers every template the core renders", () => {
    const listed = new Set(Object.keys(TEMPLATES).map((name) => name.split(" ")[0]));
    expect([...listed].sort()).toEqual([...MESSAGES.map((n) => `messages/${n}`), ...PROMPTS.map((n) => `prompts/${n}`)].sort());
  });
});
