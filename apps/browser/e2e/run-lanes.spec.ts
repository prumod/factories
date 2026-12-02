/** The run page's agent sub-lanes, workspace lane and try panel (issue #24). */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { prUrl, REPO, Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });
test.use({ timezoneId: "UTC", locale: "en-US" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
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

const phase = (page: Page, label: string) =>
  page.getByRole("list", { name: "Phases" }).getByRole("listitem", { name: label, exact: true });
const expand = (page: Page, label: string) => phase(page, label).getByRole("button", { name: `${label} workers` });
const workerLane = (page: Page, label: string, agent: string) =>
  phase(page, label).getByRole("group", { name: new RegExp(`^${agent}\\b`) });
const tries = (lane: Locator, agent: string) => lane.getByRole("button", { name: new RegExp(`^${agent} try \\d`) });
const tooltip = (page: Page) => page.getByRole("tooltip");
/** The bar of a phase's own stay, by its accessible name ("Verify, 10m 0s"). */
const stayBars = (page: Page, label: string) =>
  phase(page, label).getByRole("button", { name: new RegExp(`^${label}, `) });

/** A run where VERIFY rejected IMPLEMENT's first candidate, IMPLEMENT fixed it and VERIFY passed it. */
function fixLoopRun(start: Date) {
  return {
    number: 201,
    title: "Handle empty uploads",
    startedAt: start,
    branch: "factory/201-empty-uploads",
    history: [
      {
        state: "triage",
        at: after(start, 1 * MIN),
        tries: [
          // The first try crashed: a failed try.
          {
            status: "failed",
            startedAt: after(start, 1 * MIN),
            finishedAt: after(start, 2 * MIN),
            error: "sandbox did not start",
          },
          {
            status: "succeeded",
            startedAt: after(start, 2 * MIN),
            finishedAt: after(start, 3 * MIN),
            outcome: { decision: "accept", summary: "clear ask" },
          },
        ],
      },
      {
        state: "plan",
        at: after(start, 3 * MIN),
        tries: [
          {
            status: "succeeded",
            startedAt: after(start, 3 * MIN),
            finishedAt: after(start, 9 * MIN),
            outcome: { summary: "guard the upload handler", risk: "low" },
          },
        ],
      },
      {
        state: "implement",
        at: after(start, 10 * MIN),
        attempt: 1,
        tries: [
          {
            status: "succeeded",
            startedAt: after(start, 10 * MIN),
            finishedAt: after(start, 28 * MIN),
            outcome: { ok: true, head_sha: "0123456789abcdef", reason: "guarded" },
          },
        ],
      },
      {
        state: "verify",
        at: after(start, 30 * MIN),
        tries: [
          {
            status: "succeeded",
            startedAt: after(start, 30 * MIN),
            finishedAt: after(start, 38 * MIN),
            model: "e2e-model-large",
            outcome: { verdict: "fail", summary: "the upload test fails" },
          },
        ],
      },
      {
        state: "implement",
        at: after(start, 40 * MIN),
        reason: "fix attempt 1: the upload test fails",
        attempt: 2,
        tries: [
          {
            status: "succeeded",
            startedAt: after(start, 40 * MIN),
            finishedAt: after(start, 50 * MIN),
            outcome: { ok: true, head_sha: "fedcba9876543210", reason: "fixed the test" },
          },
        ],
      },
      {
        state: "verify",
        at: after(start, 52 * MIN),
        tries: [
          {
            status: "succeeded",
            startedAt: after(start, 52 * MIN),
            finishedAt: after(start, 58 * MIN),
            model: "e2e-model-large",
            outcome: { verdict: "pass", summary: "all checks pass" },
          },
        ],
      },
      { state: "OPEN_PR", at: after(start, 60 * MIN) },
    ],
  };
}

test("a run where VERIFY rejected IMPLEMENT once shows both tries of each, in order, the rejection coloured as a failure", async ({
  page,
}) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);

  await expand(page, "Implement").click();
  await expand(page, "Verify").click();
  await expand(page, "Triage").click();

  // Each sub-lane names its agent (from the definition) and the model the step ran on.
  const implementer = workerLane(page, "Implement", "implementer");
  const reviewer = workerLane(page, "Verify", "reviewer");
  await expect(implementer).toContainText("e2e-model-small");
  await expect(reviewer).toContainText("e2e-model-large");
  await expect(tries(implementer, "implementer")).toHaveCount(2);
  await expect(tries(reviewer, "reviewer")).toHaveCount(2);

  // IMPLEMENT, VERIFY (rejected), IMPLEMENT, VERIFY: each try ends before the next one starts.
  const order = [
    tries(implementer, "implementer").nth(0),
    tries(reviewer, "reviewer").nth(0),
    tries(implementer, "implementer").nth(1),
    tries(reviewer, "reviewer").nth(1),
  ];
  const boxes = await Promise.all(order.map(async (b) => (await b.boundingBox())!));
  for (let i = 1; i < boxes.length; i++)
    expect(boxes[i]!.x, `try ${i} starts after try ${i - 1} ends`).toBeGreaterThanOrEqual(
      boxes[i - 1]!.x + boxes[i - 1]!.width - 1,
    );

  const rejected = tries(reviewer, "reviewer").nth(0);
  await expect(rejected).toHaveAccessibleName(/rejected/);
  await expect(tries(reviewer, "reviewer").nth(1)).not.toHaveAccessibleName(/rejected|failed/);
  await rejected.hover();
  await expect(tooltip(page)).toContainText("Rejected");

  // A failed try is marked the same way; successful ones are not.
  const failed = tries(workerLane(page, "Triage", "foreman"), "foreman").nth(0);
  await expect(failed).toHaveAccessibleName(/failed/);
  await failed.hover();
  await expect(tooltip(page)).toContainText("Failed");
  for (const ok of [order[0]!, order[2]!, order[3]!, tries(workerLane(page, "Triage", "foreman"), "foreman").nth(1)]) {
    await expect(ok).not.toHaveAccessibleName(/rejected|failed|interrupted|not started/);
    await ok.hover();
    await expect(tooltip(page)).toContainText("Succeeded");
  }
});

test("expanding and collapsing a phase shows and hides its agent sub-lanes", async ({ page }) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);

  const toggle = expand(page, "Implement");
  const implementer = workerLane(page, "Implement", "implementer");
  // Collapsed at first: the phase row only.
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(implementer).toBeHidden();
  await expect(page.getByRole("button", { name: /^implementer try/ })).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(implementer).toBeVisible();
  await expect(tries(implementer, "implementer")).toHaveCount(2);
  // Only that phase opened.
  await expect(workerLane(page, "Verify", "reviewer")).toBeHidden();

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(implementer).toBeHidden();
  await expect(page.getByRole("button", { name: /^implementer try/ })).toHaveCount(0);
});

test("every phase toggle opens and closes with Enter and with Space", async ({ page }) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);
  const lanes: Array<[string, string]> = [
    ["Triage", "foreman"],
    ["Plan", "planner"],
    ["Implement", "implementer"],
    ["Verify", "reviewer"],
  ];
  for (const [label, agent] of lanes) {
    const toggle = expand(page, label);
    // Its name is the page's own: the phase it opens.
    await expect(toggle).toHaveAccessibleName(`${label} workers`);
    await expect(toggle).not.toHaveAttribute("aria-disabled");
    await expect(toggle).not.toHaveAttribute("aria-pressed");
    for (const key of ["Enter", "Space"]) {
      await toggle.focus();
      await page.keyboard.press(key);
      await expect(toggle, `${key} opens ${label}`).toHaveAttribute("aria-expanded", "true");
      await expect(workerLane(page, label, agent)).toBeVisible();
      await page.keyboard.press(key);
      await expect(toggle, `${key} closes ${label}`).toHaveAttribute("aria-expanded", "false");
      await expect(workerLane(page, label, agent)).toBeHidden();
    }
  }
});

test("a phase without agent work has nothing to expand", async ({ page }) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);
  // OPEN_PR has no agent, RECEIVED no step.
  await expect(phase(page, "Open PR")).toBeVisible();
  await expect(phase(page, "Queued")).toBeVisible();
  await expect(expand(page, "Open PR")).toHaveCount(0);
  await expect(expand(page, "Queued")).toHaveCount(0);
});

test("branch pushes and the PR opening are markers on the workspace lane, at their times", async ({ page }) => {
  const start = new Date("2026-03-04T09:00:00Z");
  const id = await seed.add({
    ...fixLoopRun(start),
    prUrl: prUrl(250),
    done: true,
    pushes: [
      { sha: "0123456789abcdef0123456789abcdef01234567", at: after(start, 28 * MIN) },
      { sha: "fedcba9876543210fedcba9876543210fedcba98", at: after(start, 50 * MIN) },
    ],
    prOpenedAt: after(start, 60 * MIN),
  });
  await openRun(page, id);

  const workspace = page.getByRole("region", { name: "Timeline" }).getByRole("group", { name: "Workspace" });
  const first = workspace.getByRole("link", { name: "Push 0123456789ab to factory/201-empty-uploads" });
  const second = workspace.getByRole("link", { name: "Push fedcba987654 to factory/201-empty-uploads" });
  const pr = workspace.getByRole("link", { name: "PR #250 opened" });
  await expect(first).toHaveAttribute(
    "href",
    `https://github.com/${REPO}/commit/0123456789abcdef0123456789abcdef01234567`,
  );
  await expect(pr).toHaveAttribute("href", prUrl(250));
  // Each marker tells its time.
  for (const [marker, time] of [
    [first, "Mar 4, 09:28"],
    [second, "Mar 4, 09:50"],
    [pr, "Mar 4, 10:00"],
  ] as const) {
    await marker.hover();
    await expect(tooltip(page)).toContainText(time);
  }

  // On screen: each push where the IMPLEMENT try that made it ended, the PR where OPEN_PR began.
  await expand(page, "Implement").click();
  const implementTries = tries(workerLane(page, "Implement", "implementer"), "implementer");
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
  expect(await centre(pr)).toBeCloseTo((await stayBars(page, "Open PR").boundingBox())!.x, 0);
});

test("a run whose PR has no recorded opening shows its marker where OPEN_PR began", async ({ page }) => {
  const start = new Date("2026-03-04T09:00:00Z");
  const id = await seed.add({ ...fixLoopRun(start), prUrl: prUrl(251), done: true });
  await openRun(page, id);
  const pr = page.getByRole("group", { name: "Workspace" }).getByRole("link", { name: "PR #251 opened" });
  await expect(pr).toHaveAttribute("href", prUrl(251));
  const centre = (await pr.boundingBox())!;
  expect(centre.x + centre.width / 2).toBeCloseTo((await stayBars(page, "Open PR").boundingBox())!.x, 0);
});

test("a secret in a pushed branch's name never reaches the browser", async ({ page }) => {
  const token = `ghp_${"Q1w2E3r4T5".repeat(4)}`;
  const start = ago(1 * HOUR);
  const id = await seed.add({
    number: 204,
    title: "Leak a token into a branch",
    startedAt: start,
    branch: `factory/204-${token}`,
    pushes: [{ sha: "abcdefabcdefabcdefabcdefabcdefabcdefabcd", at: after(start, 20 * MIN) }],
    history: [{ state: "implement", at: after(start, 5 * MIN), attempt: 1 }],
  });
  const bodies: Array<string> = [];
  page.on("response", async (r) => {
    if (r.url().includes(`/api/dashboard/runs/${id}`)) bodies.push(await r.text());
  });
  await openRun(page, id);
  await expect(
    page
      .getByRole("group", { name: "Workspace" })
      .getByRole("link", { name: "Push abcdefabcdef to factory/204-[REDACTED]" }),
  ).toBeVisible();
  expect(bodies.length).toBeGreaterThan(0);
  for (const body of bodies) expect(body).not.toContain(token);
  expect(await page.content()).not.toContain(token);
});

test("a run with no push and no PR has an empty workspace lane", async ({ page }) => {
  const start = ago(1 * HOUR);
  const id = await seed.add({
    number: 202,
    title: "Explain the cache",
    startedAt: start,
    history: [{ state: "triage", at: after(start, 1 * MIN) }],
  });
  await openRun(page, id);
  const workspace = page.getByRole("group", { name: "Workspace" });
  await expect(workspace).toContainText("No pushes yet");
  await expect(workspace.getByRole("link")).toHaveCount(0);
});

const panel = (page: Page) => page.getByRole("region", { name: "Try" });

test("clicking a try shows its Summary, and reloading the URL keeps the same try open", async ({ page }) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);
  await expect(panel(page)).toHaveCount(0);

  await expand(page, "Verify").click();
  const reviewer = workerLane(page, "Verify", "reviewer");
  await tries(reviewer, "reviewer").nth(0).click();

  await expect(page).toHaveURL(/[?&]try=/);
  const summary = panel(page);
  await expect(summary.getByRole("tab", { name: "Summary" })).toHaveAttribute("aria-selected", "true");
  await expect(summary).toContainText("reviewer try 1");
  await expect(summary.getByRole("term")).toHaveText(["Status", "Duration", "Worker", "Model", "Verdict"]);
  await expect(summary).toContainText("Rejected");
  await expect(summary).toContainText("Did not pass");
  await expect(summary).toContainText("8m 0s");
  await expect(summary).toContainText("reviewer");
  await expect(summary).toContainText("e2e-model-large");
  await expect(summary).toContainText("the upload test fails");
  await expect(tries(reviewer, "reviewer").nth(0)).toHaveAttribute("aria-current", "true");
  await expect(tries(reviewer, "reviewer").nth(1)).not.toHaveAttribute("aria-current");
  await expect(tries(reviewer, "reviewer").nth(0)).not.toHaveAttribute("aria-pressed");
  // A phase's own bars select nothing.
  for (const bar of await stayBars(page, "Verify").all()) await expect(bar).not.toHaveAttribute("aria-current");
  // Its tabs, named in the page's markup.
  await expect(summary.getByRole("tablist")).toHaveAccessibleName("Try views");
  await expect(summary.getByRole("tab")).toHaveText(["Summary", "Transcript", "Raw"]);
  await expect(summary.getByRole("tab", { name: "Summary" })).not.toHaveAttribute("aria-disabled");
  await expect(summary.getByRole("tabpanel")).toContainText("the upload test fails");

  // The URL names the try: a reload opens it again, its phase expanded.
  const url = page.url();
  await page.reload();
  await expect(page).toHaveURL(url);
  await expect(panel(page)).toContainText("reviewer try 1");
  await expect(panel(page)).toContainText("the upload test fails");
  await expect(tries(workerLane(page, "Verify", "reviewer"), "reviewer").nth(0)).toHaveAttribute(
    "aria-current",
    "true",
  );

  // Another try replaces it.
  await tries(workerLane(page, "Verify", "reviewer"), "reviewer")
    .nth(1)
    .click();
  await expect(panel(page)).toContainText("reviewer try 2");
  await expect(panel(page)).toContainText("all checks pass");
  await expect(panel(page)).toContainText("Passed");
  await expect(panel(page)).not.toContainText("the upload test fails");
  expect(page.url()).not.toBe(url);
});

test("a failed try's Summary shows its error", async ({ page }) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);
  await expand(page, "Triage").click();
  await tries(workerLane(page, "Triage", "foreman"), "foreman")
    .nth(0)
    .click();
  await expect(panel(page).getByRole("term")).toHaveText(["Status", "Duration", "Worker", "Model", "Error"]);
  await expect(panel(page)).toContainText("Failed");
  await expect(panel(page)).toContainText("sandbox did not start");
  await expect(panel(page)).toContainText("1m 0s");
});

test("a secret in a try's outcome or error never reaches the browser", async ({ page }) => {
  // Shaped like a GitHub token: the definition's redaction policy matches it (its policies/redaction.yaml).
  const token = `ghp_${"Z9y8X7w6V5".repeat(4)}`;
  const start = ago(1 * HOUR);
  const id = await seed.add({
    number: 203,
    title: "Rotate the deploy key",
    startedAt: start,
    history: [
      {
        state: "plan",
        at: after(start, 1 * MIN),
        tries: [
          {
            status: "failed",
            startedAt: after(start, 1 * MIN),
            finishedAt: after(start, 2 * MIN),
            error: `push refused for ${token}`,
          },
          {
            status: "succeeded",
            startedAt: after(start, 2 * MIN),
            finishedAt: after(start, 4 * MIN),
            outcome: { summary: `rotate ${token} first`, risk: "low" },
          },
        ],
      },
    ],
  });
  const bodies: Array<string> = [];
  page.on("response", async (r) => {
    if (r.url().includes(`/api/dashboard/runs/${id}`)) bodies.push(await r.text());
  });
  await openRun(page, id);
  await expand(page, "Plan").click();
  const planner = tries(workerLane(page, "Plan", "planner"), "planner");

  await planner.nth(0).click();
  await expect(panel(page)).toContainText("push refused for [REDACTED]");
  await planner.nth(1).click();
  await expect(panel(page)).toContainText("rotate [REDACTED] first");
  await expect(panel(page).getByRole("term")).toHaveText(["Status", "Duration", "Worker", "Model", "Plan"]);

  expect(bodies.length).toBeGreaterThan(0);
  for (const body of bodies) expect(body).not.toContain(token);
  expect(await page.content()).not.toContain(token);
});

/** Press Tab until `target` has focus, as a keyboard user reaches it. */
async function tabTo(page: Page, target: Locator) {
  for (let i = 0; i < 80; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error("Tab never reached the target");
}

test("each try is reachable by keyboard and opens its Summary; focus stays on the try, and closing returns it there", async ({
  page,
}) => {
  const id = await seed.add(fixLoopRun(ago(2 * HOUR)));
  await openRun(page, id);
  const lanes: Array<[string, string, number]> = [
    ["Triage", "foreman", 2],
    ["Plan", "planner", 1],
    ["Implement", "implementer", 2],
    ["Verify", "reviewer", 2],
  ];
  let presses = 0;
  for (const [label, agent, count] of lanes) {
    await tabTo(page, expand(page, label));
    await page.keyboard.press("Enter");
    const lane = tries(workerLane(page, label, agent), agent);
    await expect(lane).toHaveCount(count);
    for (let n = 1; n <= count; n++) {
      const bar = lane.nth(n - 1);
      await tabTo(page, bar);
      await page.keyboard.press(presses++ % 2 === 0 ? "Enter" : "Space");
      await expect(panel(page).getByRole("heading")).toContainText(`${agent} try ${n}`);
      await expect(panel(page).getByRole("heading")).toContainText(label);
      await expect(bar).toHaveAttribute("aria-current", "true");
      // Opening the panel leaves focus on the try, so the next one is a Tab away.
      await expect(bar).toBeFocused();
    }
  }

  const last = tries(workerLane(page, "Verify", "reviewer"), "reviewer").nth(1);
  const close = panel(page).getByRole("button", { name: "Close try" });
  await expect(close).toHaveAccessibleName("Close try");
  await tabTo(page, close);
  await page.keyboard.press("Enter");
  await expect(panel(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/[?&]try=/);
  await expect(last).not.toHaveAttribute("aria-current");
  await expect(last).toBeFocused();
});

test("a try the engine stopped and a try not started yet say so on the timeline and in their Summary", async ({
  page,
}) => {
  const start = ago(1 * HOUR);
  const id = await seed.add({
    number: 205,
    title: "Restart mid-flight",
    startedAt: start,
    history: [
      {
        state: "implement",
        at: after(start, 5 * MIN),
        attempt: 1,
        tries: [
          {
            status: "interrupted",
            startedAt: after(start, 5 * MIN),
            finishedAt: after(start, 9 * MIN),
            error: "orchestrator restarted",
          },
          { status: "pending", startedAt: after(start, 10 * MIN) },
        ],
      },
    ],
  });
  await openRun(page, id);
  await expand(page, "Implement").click();
  const lane = tries(workerLane(page, "Implement", "implementer"), "implementer");
  await expect(lane.nth(0)).toHaveAccessibleName(/^implementer try 1, interrupted/);
  await expect(lane.nth(1)).toHaveAccessibleName(/^implementer try 2, not started/);
  await lane.nth(0).hover();
  await expect(tooltip(page)).toContainText("Interrupted");

  await lane.nth(0).click();
  await expect(panel(page)).toContainText("Interrupted");
  await expect(panel(page)).toContainText("orchestrator restarted");
  await lane.nth(1).click();
  await expect(panel(page)).toContainText("Not started");
  await expect(panel(page).getByRole("term")).toHaveText(["Status", "Duration", "Worker", "Model"]);
});

test("a verifier try that succeeded without a stored verdict is not a rejection", async ({ page }) => {
  const start = ago(1 * HOUR);
  const id = await seed.add({
    number: 206,
    title: "Verdict lost",
    startedAt: start,
    history: [
      {
        state: "verify",
        at: after(start, 5 * MIN),
        tries: [{ status: "succeeded", startedAt: after(start, 5 * MIN), finishedAt: after(start, 8 * MIN) }],
      },
    ],
  });
  await openRun(page, id);
  await expand(page, "Verify").click();
  const bar = tries(workerLane(page, "Verify", "reviewer"), "reviewer").nth(0);
  await expect(bar).not.toHaveAccessibleName(/rejected/);
  await bar.click();
  await expect(panel(page)).toContainText("Succeeded");
});

test("an agent that ran on two models keeps one sub-lane that names both, and each try's Summary its own", async ({
  page,
}) => {
  const start = ago(2 * HOUR);
  const id = await seed.add({
    number: 207,
    title: "Switch models",
    startedAt: start,
    history: [
      {
        state: "implement",
        at: after(start, 5 * MIN),
        attempt: 1,
        tries: [
          {
            status: "succeeded",
            startedAt: after(start, 5 * MIN),
            finishedAt: after(start, 15 * MIN),
            model: "e2e-model-small",
            outcome: { ok: true, reason: "first" },
          },
        ],
      },
      {
        state: "verify",
        at: after(start, 16 * MIN),
        tries: [
          {
            status: "succeeded",
            startedAt: after(start, 16 * MIN),
            finishedAt: after(start, 20 * MIN),
            outcome: { verdict: "fail", summary: "no" },
          },
        ],
      },
      {
        state: "implement",
        at: after(start, 21 * MIN),
        attempt: 2,
        tries: [
          {
            status: "succeeded",
            startedAt: after(start, 21 * MIN),
            finishedAt: after(start, 30 * MIN),
            model: "e2e-model-large",
            outcome: { ok: true, reason: "second" },
          },
        ],
      },
    ],
  });
  await openRun(page, id);
  await expand(page, "Implement").click();
  await expect(phase(page, "Implement").getByRole("group")).toHaveCount(1);
  const lane = workerLane(page, "Implement", "implementer");
  await expect(lane).toHaveAccessibleName("implementer, e2e-model-small, e2e-model-large");
  await tries(lane, "implementer").nth(0).hover();
  await expect(tooltip(page)).toContainText("e2e-model-small");
  await expect(tooltip(page)).not.toContainText("e2e-model-large");
  await tries(lane, "implementer").nth(1).hover();
  await expect(tooltip(page)).toContainText("e2e-model-large");
  await expect(tooltip(page)).not.toContainText("e2e-model-small");
  await tries(lane, "implementer").nth(1).click();
  await expect(panel(page)).toContainText("implementer try 2");
  await expect(panel(page)).toContainText("e2e-model-large");
  await expect(panel(page).getByRole("term")).toHaveText(["Status", "Duration", "Worker", "Model", "Result"]);
});

test("a try that Orchestrator restarts re-attached lists each re-attach in its Summary and keeps running", async ({
  page,
}) => {
  const start = ago(1 * HOUR);
  const firstReattach = after(start, 7 * MIN);
  const secondReattach = after(start, 21 * MIN);
  const id = await seed.add({
    number: 206,
    title: "Deploy mid-flight",
    startedAt: start,
    history: [
      {
        state: "implement",
        at: after(start, 5 * MIN),
        attempt: 1,
        tries: [{ status: "running", startedAt: after(start, 5 * MIN), reattaches: [firstReattach, secondReattach] }],
      },
    ],
  });
  await openRun(page, id);
  await expand(page, "Implement").click();
  const lane = tries(workerLane(page, "Implement", "implementer"), "implementer");
  await lane.nth(0).click();
  const history = panel(page).getByRole("list", { name: "History" }).getByRole("listitem");

  await expect(lane).toHaveCount(1);
  // Still running, and its duration counts from the try's start, across the re-attaches.
  await expect(lane.nth(0)).toHaveAccessibleName(/^implementer try 1, 5\dm \d+s$/);
  await expect(panel(page)).toContainText("Running");
  await expect(history).toHaveText([
    /^Orchestrator restart at .+; re-attached$/,
    /^Orchestrator restart at .+; re-attached$/,
  ]);
  await expect(history.nth(0).locator("time")).toHaveAttribute("datetime", firstReattach.toISOString());
  await expect(history.nth(1).locator("time")).toHaveAttribute("datetime", secondReattach.toISOString());
});
