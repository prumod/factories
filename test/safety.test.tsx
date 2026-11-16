/**
 * Every template, rendered against every kind of run, must print clean Markdown:
 * no leaked JavaScript values, no loose HTML tags, no broken spacing.
 */
import { describe, expect, it } from "vitest";
import * as prompts from "../src/prompts.js";
import { render } from "../src/template.js";
import { runWith } from "./fixtures.js";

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

/** Every template the core ships, by the name the test reports. */
const TEMPLATES: Record<string, () => string> = {
  implementExtra: prompts.implementExtra([".github/workflows/**", ".github/CODEOWNERS"], "npm test"),
  planView: prompts.planView,
  verdictView: prompts.verdictView,
  workOrderView: prompts.workOrderView,
  "questionsView": prompts.questionsView(["Include hidden columns?", "Is there a row limit?"]),
  "stepPrompt with extra": prompts.stepPrompt({ agentPrompt: "# Foreman\nScope the issue.", skill: "triage", extra: "## Automation\nA label was added." }),
  "stepPrompt without extra": prompts.stepPrompt({ agentPrompt: "  body  ", skill: "plan", extra: "" }),
  "prBodyView with evidence": prompts.prBodyView(prData),
  "prBodyView without evidence": prompts.prBodyView({ ...prData, evidenceBranch: null, evidenceNames: [], testOutput: "" }),
};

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

  it("covers every template that src/prompts.tsx exports", () => {
    const listed = new Set(Object.keys(TEMPLATES).map((name) => name.split(" ")[0]));
    expect([...listed].sort()).toEqual(Object.keys(prompts).sort());
  });
});
