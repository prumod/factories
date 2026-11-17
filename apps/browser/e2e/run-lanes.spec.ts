/** The run page's agent sub-lanes, workspace lane and try panel (issue #24). */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { prUrl, Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });
test.use({ timezoneId: "UTC", locale: "en-US" });

const seed = new Seed();
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const ago = (ms: number) => new Date(Date.now() - ms);
const after = (from: Date, ms: number) => new Date(from.getTime() + ms);

async function openRun(page: Page, id: string) {
  await page.goto(`/runs/${id}`);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("region", { name: "Timeline" })).toBeVisible();
}

const phase = (page: Page, label: string) => page.getByRole("list", { name: "Phases" }).getByRole("listitem", { name: label, exact: true });
const expand = (page: Page, label: string) => phase(page, label).getByRole("button", { name: `${label} agents` });
const agentLane = (page: Page, label: string, agent: string) => phase(page, label).getByRole("group", { name: new RegExp(`^${agent}\\b`) });
const tries = (lane: Locator, agent: string) => lane.getByRole("button", { name: new RegExp(`^${agent} try \\d`) });
const fill = (bar: Locator) => bar.evaluate((el) => getComputedStyle(el).backgroundColor);

/** A run where VERIFY rejected IMPLEMENT's first candidate, IMPLEMENT fixed it and VERIFY passed it. */
function fixLoopRun(start: Date) {
  return {
    number: 201,
    title: "Handle empty uploads",
    startedAt: start,
    branch: "factory/201-empty-uploads",
    history: [
      {
        state: "TRIAGE",
        at: after(start, 1 * MIN),
        tries: [
          // The first try crashed: a failed try.
          { status: "failed", startedAt: after(start, 1 * MIN), finishedAt: after(start, 2 * MIN), error: "sandbox did not start" },
          { status: "succeeded", startedAt: after(start, 2 * MIN), finishedAt: after(start, 3 * MIN), outcome: { decision: "accept", summary: "clear ask" } },
        ],
      },
      {
        state: "PLAN",
        at: after(start, 3 * MIN),
        tries: [{ status: "succeeded", startedAt: after(start, 3 * MIN), finishedAt: after(start, 9 * MIN), outcome: { summary: "guard the upload handler", risk: "low" } }],
      },
      {
        state: "IMPLEMENT",
        at: after(start, 10 * MIN),
        attempt: 1,
        tries: [{ status: "succeeded", startedAt: after(start, 10 * MIN), finishedAt: after(start, 28 * MIN), outcome: { ok: true, head_sha: "0123456789abcdef", reason: "guarded" } }],
      },
      {
        state: "VERIFY",
        at: after(start, 30 * MIN),
        tries: [
          { status: "succeeded", startedAt: after(start, 30 * MIN), finishedAt: after(start, 38 * MIN), model: "claude-opus-5-5", outcome: { verdict: "fail", summary: "the upload test fails" } },
        ],
      },
      {
        state: "IMPLEMENT",
        at: after(start, 40 * MIN),
        reason: "fix attempt 1: the upload test fails",
        attempt: 2,
        tries: [{ status: "succeeded", startedAt: after(start, 40 * MIN), finishedAt: after(start, 50 * MIN), outcome: { ok: true, head_sha: "fedcba9876543210", reason: "fixed the test" } }],
      },
      {
        state: "VERIFY",
        at: after(start, 52 * MIN),
        tries: [{ status: "succeeded", startedAt: after(start, 52 * MIN), finishedAt: after(start, 58 * MIN), model: "claude-opus-5-5", outcome: { verdict: "pass", summary: "all checks pass" } }],
      },
      { state: "OPEN_PR", at: after(start, 60 * MIN) },
    ],
  };
}

test("a run where VERIFY rejected IMPLEMENT once shows both tries of each, in order, the rejection coloured as a failure", async ({ page }) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);

  await expand(page, "Implement").click();
  await expand(page, "Verify").click();
  await expand(page, "Triage").click();

  // Each sub-lane names its agent (from the definition) and the model the step ran on.
  const implementer = agentLane(page, "Implement", "implementer");
  const reviewer = agentLane(page, "Verify", "reviewer");
  await expect(implementer).toContainText("claude-sonnet-4-5");
  await expect(reviewer).toContainText("claude-opus-5-5");
  await expect(tries(implementer, "implementer")).toHaveCount(2);
  await expect(tries(reviewer, "reviewer")).toHaveCount(2);

  // IMPLEMENT, VERIFY (rejected), IMPLEMENT, VERIFY: each try ends before the next one starts.
  const order = [tries(implementer, "implementer").nth(0), tries(reviewer, "reviewer").nth(0), tries(implementer, "implementer").nth(1), tries(reviewer, "reviewer").nth(1)];
  const boxes = await Promise.all(order.map(async (b) => (await b.boundingBox())!));
  for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.x, `try ${i} starts after try ${i - 1} ends`).toBeGreaterThanOrEqual(boxes[i - 1]!.x + boxes[i - 1]!.width - 1);

  const rejected = tries(reviewer, "reviewer").nth(0);
  await expect(rejected).toHaveAccessibleName(/rejected/);
  await expect(tries(reviewer, "reviewer").nth(1)).not.toHaveAccessibleName(/rejected|failed/);

  // The rejection has the colour of a failed try, which no successful try has.
  const failed = tries(agentLane(page, "Triage", "foreman"), "foreman").nth(0);
  await expect(failed).toHaveAccessibleName(/failed/);
  const failure = await fill(failed);
  expect(await fill(rejected)).toBe(failure);
  for (const ok of [order[0]!, order[2]!, order[3]!, tries(agentLane(page, "Triage", "foreman"), "foreman").nth(1)]) expect(await fill(ok)).not.toBe(failure);
});

test("expanding and collapsing a phase shows and hides its agent sub-lanes", async ({ page }) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);

  const toggle = expand(page, "Implement");
  const implementer = agentLane(page, "Implement", "implementer");
  // Collapsed at first: the phase row only.
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(implementer).toBeHidden();
  await expect(page.getByRole("button", { name: /^implementer try/ })).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(implementer).toBeVisible();
  await expect(tries(implementer, "implementer")).toHaveCount(2);
  // Only that phase opened.
  await expect(agentLane(page, "Verify", "reviewer")).toBeHidden();

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(implementer).toBeHidden();
  await expect(page.getByRole("button", { name: /^implementer try/ })).toHaveCount(0);
});

test("a phase without agent work has nothing to expand", async ({ page }) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);
  // OPEN_PR has no agent, RECEIVED no step.
  await expect(expand(page, "Open PR")).toHaveCount(0);
  await expect(expand(page, "Queued")).toHaveCount(0);
});

test("branch pushes and the PR opening are markers on the workspace lane, at their times", async ({ page }) => {
  const start = ago(2 * HOUR);
  const firstPush = after(start, 28 * MIN);
  const secondPush = after(start, 50 * MIN);
  const opened = after(start, 60 * MIN);
  const id = await seed.add({
    ...fixLoopRun(start),
    prUrl: prUrl(250),
    pushes: [
      { sha: "0123456789abcdef0123456789abcdef01234567", at: firstPush },
      { sha: "fedcba9876543210fedcba9876543210fedcba98", at: secondPush },
    ],
    prOpenedAt: opened,
  });
  await openRun(page, id);

  const workspace = page.getByRole("region", { name: "Timeline" }).getByRole("group", { name: "Workspace" });
  const first = workspace.getByRole("img", { name: "Push 0123456789ab to factory/201-empty-uploads" });
  const second = workspace.getByRole("img", { name: "Push fedcba987654 to factory/201-empty-uploads" });
  const pr = workspace.getByRole("link", { name: "PR #250 opened" });
  await expect(first).toHaveAttribute("data-at", firstPush.toISOString());
  await expect(second).toHaveAttribute("data-at", secondPush.toISOString());
  await expect(pr).toHaveAttribute("data-at", opened.toISOString());
  await expect(pr).toHaveAttribute("href", prUrl(250));
  await second.hover();
  await expect(page.getByRole("tooltip")).toContainText("Push fedcba987654 to factory/201-empty-uploads");

  // On screen: each push where the IMPLEMENT try that made it ended, the PR where OPEN_PR began.
  await expand(page, "Implement").click();
  const implementTries = tries(agentLane(page, "Implement", "implementer"), "implementer");
  const centre = async (l: Locator) => {
    const b = (await l.boundingBox())!;
    return b.x + b.width / 2;
  };
  const end = async (l: Locator) => {
    const b = (await l.boundingBox())!;
    return b.x + b.width;
  };
  expect(await centre(first)).toBeCloseTo(await end(implementTries.nth(0)), 0);
  expect(await centre(second)).toBeCloseTo(await end(implementTries.nth(1)), 0);
  const openPr = phase(page, "Open PR").getByTestId("lane").getByRole("button");
  expect(await centre(pr)).toBeCloseTo((await openPr.boundingBox())!.x, 0);
});

test("a run with no push and no PR has an empty workspace lane", async ({ page }) => {
  const start = ago(1 * HOUR);
  const id = await seed.add({ number: 202, title: "Explain the cache", startedAt: start, history: [{ state: "TRIAGE", at: after(start, 1 * MIN) }] });
  await openRun(page, id);
  const workspace = page.getByRole("group", { name: "Workspace" });
  await expect(workspace).toContainText("No pushes yet");
  await expect(workspace.getByRole("img")).toHaveCount(0);
  await expect(workspace.getByRole("link")).toHaveCount(0);
});

const panel = (page: Page) => page.getByRole("region", { name: "Try" });

test("clicking a try shows its Summary, and reloading the URL keeps the same try open", async ({ page }) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);
  await expect(panel(page)).toHaveCount(0);

  await expand(page, "Verify").click();
  const reviewer = agentLane(page, "Verify", "reviewer");
  await tries(reviewer, "reviewer").nth(0).click();

  await expect(page).toHaveURL(/[?&]try=/);
  const summary = panel(page);
  await expect(summary.getByRole("tab", { name: "Summary" })).toHaveAttribute("aria-selected", "true");
  await expect(summary).toContainText("reviewer try 1");
  await expect(summary.getByRole("term")).toHaveText(["Status", "Duration", "Agent", "Model", "Outcome"]);
  await expect(summary).toContainText("Rejected");
  await expect(summary).toContainText("8m 0s");
  await expect(summary).toContainText("reviewer");
  await expect(summary).toContainText("claude-opus-5-5");
  await expect(summary).toContainText("the upload test fails");
  await expect(tries(reviewer, "reviewer").nth(0)).toHaveAttribute("aria-pressed", "true");

  // The URL names the try: a reload opens it again, its phase expanded.
  const url = page.url();
  await page.reload();
  await expect(page).toHaveURL(url);
  await expect(panel(page)).toContainText("reviewer try 1");
  await expect(panel(page)).toContainText("the upload test fails");
  await expect(tries(agentLane(page, "Verify", "reviewer"), "reviewer").nth(0)).toHaveAttribute("aria-pressed", "true");

  // Another try replaces it.
  await tries(agentLane(page, "Verify", "reviewer"), "reviewer").nth(1).click();
  await expect(panel(page)).toContainText("reviewer try 2");
  await expect(panel(page)).toContainText("all checks pass");
  await expect(panel(page)).not.toContainText("the upload test fails");
  expect(page.url()).not.toBe(url);
});

test("a failed try's Summary shows its error", async ({ page }) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);
  await expand(page, "Triage").click();
  await tries(agentLane(page, "Triage", "foreman"), "foreman").nth(0).click();
  await expect(panel(page).getByRole("term")).toHaveText(["Status", "Duration", "Agent", "Model", "Error"]);
  await expect(panel(page)).toContainText("Failed");
  await expect(panel(page)).toContainText("sandbox did not start");
  await expect(panel(page)).toContainText("1m 0s");
});

test("a secret in a try's outcome or error never reaches the browser", async ({ page }) => {
  // Shaped like a GitHub token: the definition's redaction policy matches it (config/policies/redaction.yaml).
  const token = `ghp_${"Z9y8X7w6V5".repeat(4)}`;
  const start = ago(1 * HOUR);
  const id = await seed.add({
    number: 203,
    title: "Rotate the deploy key",
    startedAt: start,
    history: [
      {
        state: "PLAN",
        at: after(start, 1 * MIN),
        tries: [
          { status: "failed", startedAt: after(start, 1 * MIN), finishedAt: after(start, 2 * MIN), error: `push refused for ${token}` },
          { status: "succeeded", startedAt: after(start, 2 * MIN), finishedAt: after(start, 4 * MIN), outcome: { summary: `rotate ${token} first`, risk: "low" } },
        ],
      },
    ],
  });
  const bodies: string[] = [];
  page.on("response", async (r) => {
    if (r.url().includes(`/api/dashboard/runs/${id}`)) bodies.push(await r.text());
  });
  await openRun(page, id);
  await expand(page, "Plan").click();
  const planner = tries(agentLane(page, "Plan", "foreman"), "foreman");

  await planner.nth(0).click();
  await expect(panel(page)).toContainText("push refused for [REDACTED]");
  await planner.nth(1).click();
  await expect(panel(page)).toContainText("rotate [REDACTED] first");

  expect(bodies.length).toBeGreaterThan(0);
  for (const body of bodies) expect(body).not.toContain(token);
  expect(await page.content()).not.toContain(token);
});
