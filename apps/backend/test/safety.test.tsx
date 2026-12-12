/**
 * Every template, rendered against every kind of run, must print clean Markdown:
 * no leaked JavaScript values, no loose HTML tags, no broken spacing.
 */
import { describe, expect, it } from "vitest";
import { load } from "../src/config.js";
import type { Config } from "../src/config.js";
import type { Run } from "../src/db.js";
import { render } from "../src/template.js";
import { EVENTS } from "../src/templates.js";
import type { EventData, EventName, StageContext } from "../src/templates.js";
import { runWith } from "./fixtures.js";
import { ENGINE_DEF } from "./engine-definition.js";

const base = {
  id: "run-1",
  ticket: { number: 7 },
  automation: "issue-assigned",
  pr: { url: "https://github.com/acme/api/pull/9" },
};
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
  "fix after a verifier rejection": {
    ...base,
    plan,
    verdict,
    fix_attempts: 2,
    feedback: { source: "verifier", verdict },
  },
  "fix after an implementer failure": {
    ...base,
    plan,
    fix_attempts: 1,
    feedback: { source: "implement", reason: "tests fail", implement: {} },
  },
  "fix after failed CI": {
    ...base,
    plan,
    verdict,
    fix_attempts: 1,
    feedback: { source: "ci", checks: [{ name: "build" }] },
  },
  "fix after a deleted branch": {
    ...base,
    plan,
    fix_attempts: 1,
    feedback: { source: "open_pr", reason: "branch deleted" },
  },
  "high-risk plan without files": { ...base, plan: { ...plan, files: [], risk: "high", risk_reason: "touches auth" } },
  "verdict without checks": { ...base, plan, verdict: { ...verdict, checks: [] } },
};

const prData = {
  evidenceBranch: "factory/issue-7-evidence",
  evidenceNames: ["log.txt", "s.png"],
  testOutput: "1 failed",
  lapses: [],
};

const cfg = load(ENGINE_DEF);
/** The definition with no protected paths and no test command. */
const bare: Config = new Proxy(cfg, {
  get: (t, k) => (k === "protectedPaths" ? [] : k === "testCommand" ? null : Reflect.get(t, k, t)),
});
/** A stage for the prompts: its Worker's prompt and the members a test fixes. */
const stageOf = (kind: StageContext["kind"], over: Partial<StageContext> = {}): StageContext => ({
  id: kind,
  kind,
  label: kind[0]!.toUpperCase() + kind.slice(1),
  workerPrompt: "# Worker\nDo the stage.",
  instructions: "Do what the stage says.",
  verification: null,
  enforced: [],
  routes: [
    { to: "next", when: "the stage is done" },
    { to: "rejected", when: "the issue is out of scope", label: "Reject" },
  ],
  skills: ["triage", "local-check"],
  goalRounds: false,
  ...over,
});

/** The event data for each message of the core's templates. */
const PROMPT_EVENTS = [
  "stage-prompt",
  "stage-gates-prompt",
  "transition-prompt",
  "foreman-reply-prompt",
  "goal-round-prompt",
  "wait-reply-prompt",
  "restart-prompt",
  "session-recovery-prompt",
  "grading-prompt",
] as const;
type MessageEvent = Exclude<EventName, (typeof PROMPT_EVENTS)[number]>;
const MESSAGE_EVENTS: { [N in MessageEvent]: Array<EventData[N]> } = {
  deliverable: [
    { deliverable: "A CSV button.", verification: "Click it." },
    { deliverable: "A CSV button.", verification: { run: "npm test -- csv" } },
  ],
  "output-comment": [{ stage: "triage", output: "assessment", text: "Low risk; one file changes." }],
  "needs-info": [{ questions: ["Include hidden columns?", "Is there a row limit?"] }],
  "gate-wait": [
    { name: "release", prompt: "Approve the release?", reason: undefined, threadUrl: null },
    {
      name: "release",
      prompt: "Approve the release?",
      reason: "Release risk is high.",
      threadUrl: "https://factory.example.test/factories/example/threads/thread-1",
    },
  ],
  gate: [
    {
      label: "Plan approval",
      text: "Approve the plan before any code is written?",
      routes: [
        { to: "implement", when: "the operator approves", label: "Approve" },
        { to: "plan", when: "the operator asks for changes" },
      ],
    },
  ],
  "operator-answer": [{ answer: "Yes, include hidden columns." }],
  "operator-retry": [{ note: "Use the v2 client." }],
  "plan-approval": [{}],
  "pr-opened": [{}],
  escalated: [{ reason: "timed out" }],
  rejected: [{ reason: "out of scope" }],
  "pr-body": [
    prData,
    { ...prData, evidenceBranch: null, evidenceNames: [], testOutput: "" },
    {
      ...prData,
      lapses: [
        { stake: "no-any", violation_count: 1, reason: "It adds an any." },
        { stake: "docs", violation_count: 3, reason: "Three functions lack docs." },
      ],
    },
  ],
};

/** Every template with every set of data, by the name the test reports. */
const TEMPLATES: Record<string, (run: Run) => string> = {};
const handler = (event: EventName) => cfg.handlers.get(event)!;
for (const [event, list] of Object.entries(MESSAGE_EVENTS)) {
  list.forEach(
    (data, i) =>
      (TEMPLATES[`${event} #${i + 1}`] = (run) => handler(event as EventName)({ run, factory: cfg, ...data })),
  );
}
const check = { command: "npm test -- csv", exitCode: 1, output: "1 failed\n", round: 2, of: 3 };
const PROMPT_DATA: { [N in (typeof PROMPT_EVENTS)[number]]: Array<[Config, EventData[N]]> } = {
  "stage-gates-prompt": [
    [cfg, { gates: [{ name: "release", when: "Risk is high", prompt: "Approve?", outputs: "Approval or feedback" }] }],
  ],
  "transition-prompt": [
    [cfg, { stage: null, workerPrompt: "Drive the run." }],
    [cfg, { stage: "verify", workerPrompt: "Drive the run." }],
  ],
  "foreman-reply-prompt": [
    [cfg, { workerPrompt: "Drive the run.", question: false }],
    [cfg, { workerPrompt: "Drive the run.", question: true }],
  ],
  "stage-prompt": [
    [cfg, { stage: stageOf("triage") }],
    [cfg, { stage: stageOf("plan") }],
    [cfg, { stage: stageOf("verify", { routes: [] }) }],
    [cfg, { stage: stageOf("stage", { skills: [], workerPrompt: "" }) }],
    [
      cfg,
      {
        stage: stageOf("implement", {
          goalRounds: true,
          verification: { run: "npm test -- csv" },
          enforced: [
            { stake: "no-any", rule: "Never use `any`." },
            { stake: "docs", rule: "Document it.\n\nEvery function." },
          ],
        }),
      },
    ],
    [bare, { stage: stageOf("implement", { goalRounds: true, verification: "Click it." }) }],
    [bare, { stage: stageOf("implement", { verification: null }) }],
  ],
  "goal-round-prompt": [
    [cfg, { stage: stageOf("implement", { goalRounds: true }), check }],
    [cfg, { stage: stageOf("implement", { goalRounds: true }), check: { ...check, output: "" } }],
  ],
  "wait-reply-prompt": [
    [
      cfg,
      {
        stage: stageOf("triage"),
        request: "Which API version should the change target?\n\nChoices: v1; v2",
        reply: "v2",
      },
    ],
    [cfg, { stage: stageOf("implement"), request: "Which API version?", reply: "" }],
    [cfg, { stage: stageOf("implement"), gate: "review", request: "Expected reply: approval", reply: "Rename it." }],
  ],
  "restart-prompt": [
    [cfg, { stage: stageOf("triage") }],
    [cfg, { stage: stageOf("implement", { goalRounds: true }) }],
  ],
  "session-recovery-prompt": [[cfg, { transcript: "/workspace/.factory/session-transcript.jsonl" }]],
  "grading-prompt": [[cfg, { worker: cfg.workers.get("grader")! }]],
};
for (const [event, list] of Object.entries(PROMPT_DATA)) {
  list.forEach(
    ([factory, data], i) =>
      (TEMPLATES[`${event} #${i + 1}`] = (run) => handler(event as EventName)({ run, factory, ...data })),
  );
}

const PROBLEMS: Array<[string, RegExp]> = [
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
        const out = render(() => view(runWith(fields)));
        for (const [problem, pattern] of PROBLEMS) expect(out, `has ${problem}`).not.toMatch(pattern);
      });
    }
  }

  it("covers every event the core emits", () => {
    const listed = new Set(Object.keys(TEMPLATES).map((name) => name.split(" ")[0]!));
    expect([...listed].sort()).toEqual([...EVENTS].sort());
  });
});
