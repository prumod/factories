/**
 * Every built screen of the dashboard, reachable the way a person reaches it. The contrast spec
 * measures each one; a screenshot run can walk the same list.
 */
import { expect } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";

import { prUrl } from "../../backend/dist/test/e2e/seed.js";
import type { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { Transcript } from "./transcripts";
import { ALLOWED, OTHER, workerBaseUrl } from "./world";

const MIN = 60_000;
/** Fixed, so a screenshot taken twice shows the same times. */
const START = new Date("2026-03-04T09:00:00Z");
const after = (ms: number) => new Date(START.getTime() + ms);

const UPLOAD_OLD = "export function upload(file: File) {\n  return store.put(file);\n}\n";

/** An implementer that runs the tests (they fail), edits a file, hands a search to a subagent and reports. */
function transcript() {
  return new Transcript()
    .say(
      "## Approach\n\nI will **guard** the upload handler against empty files, see [the plan](https://example.com/plan) and `store.put`.",
    )
    .call("toolu_bash_1", "Bash", { command: "npm test -- upload", description: "Run the upload tests" })
    .result("toolu_bash_1", "FAIL test/upload.test.ts\n  1 failing: rejects an empty upload", {
      isError: true,
      output: {
        stdout: "FAIL test/upload.test.ts\n  1 failing: rejects an empty upload",
        stderr: "",
        interrupted: false,
      },
    })
    .call("toolu_edit_1", "Edit", {
      file_path: "/workspace/repo/src/upload.ts",
      old_string: "  return store.put(file);",
      new_string: "  if (file.size === 0) throw new EmptyUpload();\n  return store.put(file);",
    })
    .result("toolu_edit_1", "The file /workspace/repo/src/upload.ts has been updated.", {
      output: {
        filePath: "/workspace/repo/src/upload.ts",
        oldString: "  return store.put(file);",
        newString: "  if (file.size === 0) throw new EmptyUpload();\n  return store.put(file);",
        originalFile: UPLOAD_OLD,
      },
    })
    .call("toolu_task_1", "Task", {
      description: "Find upload callers",
      subagent_type: "Explore",
      prompt: "List every caller of upload().",
    })
    .call("toolu_sub_1", "Grep", { pattern: String.raw`upload\(` }, "toolu_task_1")
    .result("toolu_sub_1", "src/routes.ts:12: upload(file)", { parent: "toolu_task_1" })
    .result("toolu_task_1", "One caller: src/routes.ts.")
    .say("The handler now rejects empty uploads.")
    .done("The handler now rejects empty uploads.");
}

export interface Fixture {
  /** The run the run-page screens open. */
  runId: string;
}

/** Runs of every state class, and one whose implementer left a transcript. */
export async function seedFixture(seed: Seed): Promise<Fixture> {
  await seed.reset();
  const runId = await seed.add({
    number: 301,
    title: "Guard empty uploads",
    startedAt: START,
    branch: "factory/301-guard-uploads",
    prUrl: prUrl(340),
    fixAttempts: 1,
    pushes: [{ sha: "0123456789abcdef0123456789abcdef01234567", at: after(14 * MIN) }],
    prOpenedAt: after(20 * MIN),
    done: true,
    history: [
      { state: "triage", at: after(1 * MIN), reason: "labelled issue" },
      { state: "NEEDS_INFO", at: after(2 * MIN), reason: "asked for the file size limit" },
      { state: "plan", at: after(5 * MIN), reason: "answered" },
      { state: "AWAIT_PLAN_APPROVAL", at: after(7 * MIN), reason: "risky plan" },
      {
        state: "implement",
        at: after(10 * MIN),
        reason: "plan approved",
        attempt: 1,
        tries: [
          {
            status: "failed",
            startedAt: after(10 * MIN),
            finishedAt: after(13 * MIN),
            error: "tests still fail",
            transcript: transcript().toString(),
            stderr: "warning: npm WARN config global",
          },
        ],
      },
      {
        state: "verify",
        at: after(15 * MIN),
        reason: "candidate commit 0123456789ab",
        tries: [
          {
            status: "succeeded",
            startedAt: after(15 * MIN),
            finishedAt: after(18 * MIN),
            outcome: { verdict: "pass" },
          },
        ],
      },
      { state: "OPEN_PR", at: after(20 * MIN), reason: "verified" },
    ],
    attachments: [
      {
        stake: "learning-rule",
        kind: "enforced",
        rule: "Validate request inputs at the handler boundary.",
        check: "Every exported handler validates its input.",
        attachedAt: after(10 * MIN),
      },
      {
        stake: "review-rule",
        kind: "unaided",
        rule: "Use parameterized queries for every database call.",
        check: { run: "npm run check:queries" },
        attachedAt: after(10 * MIN),
        grade: "good",
        violationCount: 0,
        citedLines: [],
        reason: "All queries used placeholders.",
      },
      {
        stake: "relearning-rule",
        kind: "unaided",
        rule: "Log or rethrow errors in every async catch block.",
        check: "Avoid silent catch blocks in async handlers.",
        attachedAt: after(10 * MIN),
        grade: "again",
        violationCount: 1,
        citedLines: [{ path: "src/upload.ts", line: 18 }],
        reason: "Empty catch block swallowed error.",
      },
    ],
  });
  await seed.stakeSchedule({
    stake: "review-rule",
    phase: "review",
    gapDays: 14,
    easePercent: 250,
    lapses: 0,
    dueAt: new Date("2026-03-18T09:00:00Z"),
  });
  await seed.stakeSchedule({
    stake: "relearning-rule",
    phase: "relearning",
    gapDays: 2,
    easePercent: 230,
    lapses: 1,
    dueAt: new Date("2026-03-04T09:20:00Z"),
  });
  await seed.stakeSchedule({
    stake: "suspended-rule",
    phase: "review",
    gapDays: 7,
    easePercent: 250,
    lapses: 0,
    dueAt: new Date("2026-03-11T09:00:00Z"),
  });
  await seed.stakeSchedule({
    stake: "stuck-rule",
    phase: "relearning",
    gapDays: 1,
    easePercent: 130,
    lapses: 8,
    dueAt: new Date("2026-03-04T09:20:00Z"),
  });
  await seed.stakeSchedule({
    stake: "throwout-rule",
    phase: "review",
    gapDays: 60,
    easePercent: 265,
    lapses: 0,
    dueAt: new Date("2026-05-03T09:00:00Z"),
  });
  await seed.add({
    number: 302,
    title: "Retry flaky uploads",
    startedAt: after(1 * MIN),
    state: "implement",
    enteredAt: after(2 * MIN),
  });
  await seed.add({
    number: 303,
    title: "Drop the legacy exporter",
    startedAt: after(2 * MIN),
    history: [
      { state: "triage", at: after(3 * MIN) },
      { state: "ESCALATED", at: after(9 * MIN), reason: "tests still fail (after 2 fix attempts)" },
    ],
  });
  await seed.add({
    number: 304,
    title: "Rewrite the whole backend",
    startedAt: after(3 * MIN),
    history: [
      { state: "triage", at: after(4 * MIN) },
      { state: "REJECTED", at: after(6 * MIN), reason: "out of scope" },
    ],
  });
  await seed.add({
    number: 305,
    title: "Which size limit applies?",
    startedAt: after(4 * MIN),
    history: [
      { state: "triage", at: after(5 * MIN) },
      { state: "NEEDS_INFO", at: after(6 * MIN), reason: "asked a question" },
    ],
  });
  return { runId };
}

export interface Screen {
  name: string;
  open: (page: Page) => Promise<void>;
}

const heading = (page: Page, name: string, level = 1) =>
  expect(page.getByRole("heading", { name, exact: true, level })).toBeVisible();

const tab = (page: Page, name: string) => page.getByRole("tab", { name }).click();

async function openTry(page: Page, runId: string, view: "Summary" | "Transcript" | "Raw") {
  await page.goto(`/runs/${runId}`);
  await page.getByRole("list", { name: "Phases" }).getByRole("button", { name: "Implement workers" }).click();
  await page.getByRole("button", { name: /^implementer try 1\b/ }).click();
  const panel = page.getByRole("region", { name: "Try" });
  await tab(page, view);
  return panel;
}

/** The screens a signed-in person sees, in the order the contrast spec visits them. */
export function signedInScreens({ runId }: Fixture): Array<Screen> {
  return [
    {
      name: "runs",
      open: async (page) => {
        await page.goto("/runs");
        await heading(page, "Runs");
        await expect(page.getByRole("link", { name: "Guard empty uploads" })).toBeVisible();
      },
    },
    {
      name: "run",
      open: async (page) => {
        await page.goto(`/runs/${runId}`);
        await heading(page, "#301");
        await expect(page.getByRole("list", { name: "Phases" })).toBeVisible();
      },
    },
    {
      name: "run-try-summary",
      open: async (page) => {
        await openTry(page, runId, "Summary");
      },
    },
    {
      name: "run-try-transcript",
      open: async (page) => {
        const panel = await openTry(page, runId, "Transcript");
        await panel.getByRole("button", { name: /^Bash/ }).click();
        await panel.getByRole("button", { name: /^Edit/ }).click();
        await expect(panel.getByRole("button", { name: /^Bash/ })).toHaveAttribute("aria-expanded", "true");
      },
    },
    {
      name: "run-try-raw",
      open: async (page) => {
        const panel = await openTry(page, runId, "Raw");
        await expect(panel.getByRole("list", { name: "Stored lines" })).toBeVisible();
      },
    },
    {
      name: "run-tooltip",
      open: async (page) => {
        await page.goto(`/runs/${runId}`);
        await page
          .getByRole("list", { name: "Phases" })
          .getByRole("button", { name: /^Implement, / })
          .first()
          .hover();
        await expect(page.getByRole("tooltip")).toBeVisible();
      },
    },
    {
      name: "workers",
      open: async (page) => {
        await page.goto("/factories/e2e-factory/workers");
        await heading(page, "Workers");
        await expect(page.getByRole("link", { name: /implementer/ })).toBeVisible();
      },
    },
    {
      name: "worker-settings",
      open: async (page) => {
        await page.goto("/factories/e2e-factory/workers/implementer");
        await heading(page, "implementer");
      },
    },
    {
      name: "worker-prompt",
      open: async (page) => {
        await page.goto("/factories/e2e-factory/workers/implementer");
        await tab(page, "Prompt");
        await expect(page.getByRole("tabpanel")).toBeVisible();
      },
    },
    {
      name: "worker-tries",
      open: async (page) => {
        await page.goto("/factories/e2e-factory/workers/implementer");
        await tab(page, "Tries");
        await expect(page.getByRole("tabpanel").getByRole("table")).toBeVisible();
      },
    },
    {
      name: "automations",
      open: async (page) => {
        await page.goto("/factories/e2e-factory/automations");
        await heading(page, "Automations");
        await expect(page.getByRole("region").first()).toBeVisible();
      },
    },
    {
      name: "stakes",
      open: async (page) => {
        await page.goto("/factories/e2e-factory/stakes");
        await heading(page, "Stakes");
        await expect(page.getByRole("region", { name: "review-rule" })).toBeVisible();
      },
    },
    {
      name: "definition",
      open: async (page) => {
        await page.goto("/factories/e2e-factory/definition");
        await heading(page, "Definition");
        await expect(page.getByRole("tree", { name: "Definition files" })).toBeVisible();
      },
    },
    {
      name: "definition-file",
      open: async (page) => {
        await page.goto("/factories/e2e-factory/definition?file=factory.yaml");
        await expect(page.getByRole("region", { name: "Contents of factory.yaml" })).toBeVisible();
      },
    },
    {
      name: "settings",
      open: async (page) => {
        await page.goto("/factories/e2e-factory/settings");
        await heading(page, "Settings");
        await expect(page.getByRole("region", { name: "Sign-in" })).toBeVisible();
      },
    },
    {
      name: "access",
      open: async (page) => {
        await page.goto("/access");
        await heading(page, "Access");
        await expect(page.getByRole("region", { name: "Pending" })).toBeVisible();
      },
    },
  ];
}

/** Sign in as the allowed login and land on /runs. */
export async function signIn(page: Page): Promise<void> {
  await page.goto("/runs");
  await signInOnGitHub(page, ALLOWED.login);
  await heading(page, "Runs");
}

/** The screens a person sees without being allowed in: each opens in a fresh browser context. */
export const signedOutScreens: Array<{ name: string; open: (browser: Browser) => Promise<Page> }> = [
  {
    name: "signed-out",
    open: async (browser) => {
      const page = await (await browser.newContext({ baseURL: workerBaseUrl() })).newPage();
      await page.goto("/signed-out");
      await heading(page, "Signed out");
      return page;
    },
  },
  {
    name: "awaiting-approval",
    open: async (browser) => {
      const page = await (await browser.newContext({ baseURL: workerBaseUrl() })).newPage();
      await page.goto("/runs");
      await signInOnGitHub(page, OTHER.login);
      await heading(page, "Awaiting approval");
      return page;
    },
  },
  {
    name: "not-allowed",
    open: async (browser) => {
      const page = await (await browser.newContext({ baseURL: workerBaseUrl() })).newPage();
      await page.goto("/not-allowed");
      await heading(page, "Not allowed");
      return page;
    },
  },
];
