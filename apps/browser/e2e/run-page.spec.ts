import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { issueUrl, prUrl, REPO, Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });
// Times on screen are the viewer's: pin the viewer's zone and locale so the expected text is known.
test.use({ timezoneId: "UTC", locale: "en-US" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const ago = (ms: number) => new Date(Date.now() - ms);
const after = (from: Date, ms: number) => new Date(from.getTime() + ms);

/** Open the Runs list, signing in on the way, and click the run's title. */
async function openFromRunsList(page: Page, title: string, id: string) {
  await page.goto("/runs");
  await signInOnGitHub(page, ALLOWED.login);
  await page.getByRole("link", { name: title }).click();
  await expect(page).toHaveURL(`/runs/${id}`);
}

const summary = (page: Page) => page.getByRole("region", { name: "Run summary" });

test("opening a run from the Runs list shows its header with state, timing and links", async ({ page }) => {
  const start = new Date("2026-03-04T09:07:00Z");
  const id = await seed.add({
    number: 101,
    title: "Add a health check",
    startedAt: start,
    branch: "factory/101-health-check",
    prUrl: prUrl(140),
    fixAttempts: 2,
    history: [
      { state: "triage", at: after(start, 1 * MIN), reason: "labelled issue" },
      { state: "plan", at: after(start, 3 * MIN), reason: "triage accepted" },
      { state: "implement", at: after(start, 10 * MIN), reason: "plan ready", attempt: 1 },
      { state: "verify", at: after(start, 30 * MIN), reason: "candidate commit 0123456789ab" },
      { state: "ESCALATED", at: after(start, 47 * MIN + 30 * SEC), reason: "tests still fail (after 2 fix attempts)" },
    ],
  });

  await openFromRunsList(page, "Add a health check", id);

  await expect(page.getByRole("heading", { name: "Add a health check #101", exact: true })).toBeVisible();
  const header = summary(page);
  await expect(header).toContainText(REPO);
  await expect(header).toContainText("Escalated");
  await expect(header).toContainText("ESCALATED");
  await expect(header.locator("time")).toHaveAttribute("datetime", start.toISOString());
  await expect(header.locator("time")).toHaveText("Mar 4, 09:07");
  // Ended when it escalated: the duration no longer grows.
  await expect(header).toContainText("47m 30s");
  await expect(header).toContainText("2 fix attempts");
  await expect(header).toContainText("tests still fail (after 2 fix attempts)");
  await expect(header.getByRole("link", { name: "Issue #101" })).toHaveAttribute("href", issueUrl(101));
  await expect(header.getByRole("link", { name: "Branch factory/101-health-check" })).toHaveAttribute(
    "href",
    `https://github.com/${REPO}/tree/factory/101-health-check`,
  );
  await expect(header.getByRole("link", { name: "PR #140" })).toHaveAttribute("href", prUrl(140));
  // A run with a branch can be followed by a new run in that branch.
  await expect(header.getByRole("button", { name: "New run on this branch" })).toBeEnabled();
});

test("a run still going has a growing duration, no reason and no PR link yet", async ({ page }) => {
  const start = ago(5 * MIN);
  const id = await seed.add({
    number: 102,
    title: "Fix the login page",
    startedAt: start,
    history: [{ state: "triage", at: after(start, 1 * MIN), reason: "labelled issue" }],
  });

  await openFromRunsList(page, "Fix the login page", id);

  const header = summary(page);
  await expect(header).toContainText("Running");
  await expect(header).toContainText("triage");
  await expect(header).toContainText(/5m \d+s/);
  await expect(header).toContainText("No fix attempts");
  await expect(header.getByRole("link", { name: "Issue #102" })).toBeVisible();
  await expect(header.getByRole("link", { name: /^PR/ })).toHaveCount(0);
  await expect(header.getByRole("link", { name: /^Branch/ })).toHaveCount(0);
  await expect(header.getByRole("button", { name: "New run on this branch" })).toHaveCount(0);
  const before = await header.getByLabel("Total duration").textContent();
  await expect(header.getByLabel("Total duration")).not.toHaveText(before!, { timeout: 5000 });
});

test("a rejected run shows why in its header", async ({ page }) => {
  const start = ago(1 * HOUR);
  const id = await seed.add({
    number: 103,
    title: "Rewrite everything in Rust",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "REJECTED", at: after(start, 3 * MIN), reason: "out of scope for this repository" },
    ],
  });
  await openFromRunsList(page, "Rewrite everything in Rust", id);
  await expect(summary(page)).toContainText("Rejected");
  await expect(summary(page)).toContainText("out of scope for this repository");
  await expect(summary(page).getByLabel("Total duration")).toHaveText("3m 0s");
});

test("a run's page follows the run without a reload", async ({ page }) => {
  const start = ago(30 * MIN);
  const id = await seed.add({
    number: 104,
    title: "Bump the linter",
    startedAt: start,
    history: [{ state: "triage", at: after(start, 1 * MIN) }],
  });
  await openFromRunsList(page, "Bump the linter", id);
  await expect(phases(page)).toHaveText([/^Queued/, /^Triage/]);
  await page.evaluate(() => ((window as any).loadedOnce = true));

  await seed.move(id, "plan", "triage accepted");

  await expect(phases(page)).toHaveText([/^Queued/, /^Triage/, /^Plan/], { timeout: 15_000 });
  await expect(summary(page)).toContainText("plan");
  expect(await page.evaluate(() => (window as any).loadedOnce)).toBe(true);
});

test("an unknown run says so", async ({ page }) => {
  await page.goto("/runs/run-that-never-existed");
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByText("There is no run with this id.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Timeline" })).toHaveCount(0);
});

const phases = (page: Page) => page.getByRole("list", { name: "Phases" }).getByRole("listitem");
// Stay bars only: a phase's Rewind and Rerun buttons sit in the same list but are not bars.
const bars = (page: Page) => page.getByRole("list", { name: "Phases" }).locator("[data-start]");

test("a run's phases show in pipeline order, each bar starting where the previous ended, labelled with its duration", async ({
  page,
}) => {
  const start = ago(2 * HOUR);
  const moves = [
    { state: "triage", at: after(start, 1 * MIN), reason: "labelled issue" },
    { state: "plan", at: after(start, 3 * MIN), reason: "triage accepted" },
    { state: "AWAIT_GATE", at: after(start, 10 * MIN), reason: "high risk plan" },
    { state: "implement", at: after(start, 40 * MIN), reason: "plan approved", attempt: 1 },
  ];
  const id = await seed.add({ number: 111, title: "Rework the cache", startedAt: start, history: moves });

  await openFromRunsList(page, "Rework the cache", id);

  // Queued is the time between the issue's arrival (RECEIVED) and triage.
  await expect(phases(page)).toHaveText([
    /^Queued/,
    /^Triage/,
    /^Plan(?! approval)/,
    /^Awaiting Gate reply/,
    /^Implement/,
  ]);
  await expect(phases(page).nth(0)).toContainText("1m 0s");
  await expect(phases(page).nth(1)).toContainText("2m 0s");
  await expect(phases(page).nth(2)).toContainText("7m 0s");
  await expect(phases(page).nth(3)).toContainText("30m 0s");
  await expect(phases(page).nth(4)).toContainText(/1h 2\dm/);

  // Each bar spans its stay: from the run_states row that entered it to the next one.
  await expect(bars(page)).toHaveCount(5);
  const starts = [start, ...moves.map((m) => m.at)];
  for (const [i, at] of starts.entries()) {
    await expect(bars(page).nth(i)).toHaveAttribute("data-start", at.toISOString());
    if (i + 1 < starts.length)
      await expect(bars(page).nth(i)).toHaveAttribute("data-end", starts[i + 1]!.toISOString());
  }
  await expect(bars(page).nth(4)).not.toHaveAttribute("data-end");

  // On screen, each bar starts where the previous one ended.
  const boxes = await Promise.all([0, 1, 2, 3, 4].map(async (i) => (await bars(page).nth(i).boundingBox())!));
  for (let i = 1; i < boxes.length; i++) {
    expect(boxes[i]!.x, `bar ${i} starts where bar ${i - 1} ends`).toBeCloseTo(
      boxes[i - 1]!.x + boxes[i - 1]!.width,
      0,
    );
    expect(boxes[i]!.x).toBeGreaterThan(boxes[i - 1]!.x);
  }
  // The longest stay is the widest bar: lengths follow durations.
  expect(boxes[3]!.width).toBeGreaterThan(boxes[2]!.width * 3);
});

test("a phase still going grows up to now", async ({ page }) => {
  const start = ago(10 * MIN);
  const id = await seed.add({
    number: 112,
    title: "Speed up the build",
    startedAt: start,
    history: [{ state: "triage", at: after(start, 5 * MIN) }],
  });
  await openFromRunsList(page, "Speed up the build", id);

  const triage = bars(page).nth(1);
  const label = phases(page).nth(1);
  await expect(label).toContainText(/5m \d+s/);
  const text = await label.textContent();
  await expect(label).not.toHaveText(text!, { timeout: 5000 });
  // The axis ends at now, and the running bar reaches it.
  const lane = (await page.getByRole("list", { name: "Phases" }).getByTestId("lane").nth(1).boundingBox())!;
  const bar = (await triage.boundingBox())!;
  expect(bar.x + bar.width).toBeCloseTo(lane.x + lane.width, 0);
});

test("phases the run never entered have no row, and a phase entered twice keeps one row", async ({ page }) => {
  const start = ago(3 * HOUR);
  const id = await seed.add({
    number: 121,
    title: "Clarify the export format",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "AWAIT_ANSWER", at: after(start, 2 * MIN), reason: "which format?" },
      { state: "triage", at: after(start, 30 * MIN), reason: "the author answered" },
      { state: "plan", at: after(start, 32 * MIN) },
      { state: "implement", at: after(start, 40 * MIN), attempt: 1 },
      { state: "verify", at: after(start, 60 * MIN) },
      { state: "implement", at: after(start, 70 * MIN), reason: "fix attempt 1: tests fail", attempt: 2 },
    ],
  });

  await openFromRunsList(page, "Clarify the export format", id);

  await expect(phases(page)).toHaveText([/^Queued/, /^Triage/, /^Awaiting answer/, /^Plan/, /^Implement/, /^Verify/]);
  await expect(
    page.getByRole("list", { name: "Phases" }).getByRole("listitem", { name: "Awaiting Gate reply" }),
  ).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Phases" }).getByRole("listitem", { name: "Open PR" })).toHaveCount(0);
  await expect(phases(page).nth(1).locator("[data-start]")).toHaveCount(2);
  await expect(phases(page).nth(4).locator("[data-start]")).toHaveCount(2);
});

test("waits on a human are drawn as waits, unlike agent work", async ({ page }) => {
  const start = ago(2 * HOUR);
  const id = await seed.add({
    number: 131,
    title: "Migrate the scheduler",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "AWAIT_ANSWER", at: after(start, 2 * MIN), reason: "which queue?" },
      { state: "triage", at: after(start, 20 * MIN), reason: "the author answered" },
      { state: "plan", at: after(start, 22 * MIN) },
      { state: "AWAIT_GATE", at: after(start, 30 * MIN), reason: "high risk plan" },
      { state: "implement", at: after(start, 60 * MIN), reason: "plan approved", attempt: 1 },
    ],
  });

  await openFromRunsList(page, "Migrate the scheduler", id);

  const bar = (phase: string) =>
    page
      .getByRole("list", { name: "Phases" })
      .getByRole("listitem", { name: phase, exact: true })
      .locator("[data-start]")
      .first();
  // Background: a hatched fill for waits, a plain one for work (bar colours differ per phase, so compare the pattern).
  const fill = (phase: string) => bar(phase).evaluate((el) => getComputedStyle(el).backgroundImage);
  const waits = ["Awaiting Gate reply", "Awaiting answer"];
  const work = ["Triage", "Plan", "Implement"];
  for (const phase of waits) await expect(bar(phase)).toHaveAccessibleName(/waiting on a human/);
  for (const phase of work) await expect(bar(phase)).not.toHaveAccessibleName(/waiting/);
  // Waits share one fill that no work bar has.
  const waitFills = new Set(await Promise.all(waits.map(fill)));
  const workFills = new Set(await Promise.all(work.map(fill)));
  expect(waitFills.size).toBe(1);
  expect(workFills.has([...waitFills][0]!)).toBe(false);
});

test("an escalated run ends its timeline with a marker carrying the reason", async ({ page }) => {
  const start = ago(4 * HOUR);
  const escalatedAt = after(start, 90 * MIN);
  const reason = "verification keeps failing (after 3 fix attempts)";
  const id = await seed.add({
    number: 141,
    title: "Port the CLI to Node 22",
    startedAt: start,
    fixAttempts: 3,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "plan", at: after(start, 5 * MIN) },
      { state: "implement", at: after(start, 15 * MIN), attempt: 1 },
      { state: "verify", at: after(start, 60 * MIN) },
      { state: "ESCALATED", at: escalatedAt, reason },
    ],
  });

  await openFromRunsList(page, "Port the CLI to Node 22", id);

  const timeline = page.getByRole("region", { name: "Timeline" });
  const end = timeline.getByRole("group", { name: "End" });
  await expect(end).toContainText("Escalated");
  await expect(end).toContainText(reason);
  // A terminal state is an end, not a phase.
  await expect(phases(page)).toHaveText([/^Queued/, /^Triage/, /^Plan/, /^Implement/, /^Verify/]);

  // The marker stands where the last bar ends: the moment the run escalated.
  const marker = end.getByRole("img", { name: "Escalated" });
  await expect(marker).toHaveAttribute("data-at", escalatedAt.toISOString());
  const last = (await bars(page).last().boundingBox())!;
  const at = (await marker.boundingBox())!;
  expect(at.x + at.width / 2).toBeCloseTo(last.x + last.width, 0);
});

test("a run still going has no end marker", async ({ page }) => {
  const start = ago(10 * MIN);
  const id = await seed.add({
    number: 142,
    title: "Tidy the README",
    startedAt: start,
    history: [{ state: "plan", at: after(start, 2 * MIN) }],
  });
  await openFromRunsList(page, "Tidy the README", id);
  await expect(phases(page)).toHaveCount(2);
  await expect(page.getByRole("region", { name: "Timeline" }).getByRole("group", { name: "End" })).toHaveCount(0);
});

test("hovering a bar shows its phase, duration, reason and attempt", async ({ page }) => {
  const start = ago(2 * HOUR);
  const id = await seed.add({
    number: 151,
    title: "Handle empty uploads",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "plan", at: after(start, 3 * MIN) },
      { state: "implement", at: after(start, 10 * MIN), reason: "plan ready", attempt: 1 },
      { state: "verify", at: after(start, 30 * MIN), reason: "candidate commit 0123456789ab" },
      { state: "implement", at: after(start, 40 * MIN), reason: "fix attempt 1: the upload test fails", attempt: 2 },
      { state: "verify", at: after(start, 52 * MIN + 15 * SEC), reason: "candidate commit ba9876543210" },
    ],
  });

  await openFromRunsList(page, "Handle empty uploads", id);

  const implement = page
    .getByRole("list", { name: "Phases" })
    .getByRole("listitem", { name: "Implement" })
    .locator("[data-start]");
  await implement.nth(1).hover();
  const tip = page.getByRole("tooltip");
  await expect(tip).toContainText("Implement");
  await expect(tip).toContainText("12m 15s");
  await expect(tip).toContainText("fix attempt 1: the upload test fails");
  await expect(tip).toContainText("Attempt 2");

  // Another bar shows its own: VERIFY records no attempt.
  await page
    .getByRole("list", { name: "Phases" })
    .getByRole("listitem", { name: "Verify" })
    .locator("[data-start]")
    .first()
    .hover();
  await expect(tip).toContainText("Verify");
  await expect(tip).toContainText("10m 0s");
  await expect(tip).toContainText("candidate commit 0123456789ab");
  await expect(tip).not.toContainText("Attempt");
});

test("a bar reached with the keyboard shows its tooltip, and Escape hides it", async ({ page }) => {
  const start = ago(1 * HOUR);
  const id = await seed.add({
    number: 155,
    title: "Retry the webhook",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN), reason: "labelled issue" },
      { state: "plan", at: after(start, 4 * MIN) },
    ],
  });

  await openFromRunsList(page, "Retry the webhook", id);

  const triage = page
    .getByRole("list", { name: "Phases" })
    .getByRole("listitem", { name: "Triage" })
    .locator("[data-start]");
  // From the Queued bar, Tab passes Triage's Rewind and Rerun buttons, which sit before its bar, then reaches the bar.
  await bars(page).first().focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Rewind to Triage" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Rerun from Triage" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(triage).toBeFocused();
  const tip = page.getByRole("tooltip");
  await expect(tip).toContainText("Triage");
  await expect(tip).toContainText("3m 0s");
  await expect(tip).toContainText("labelled issue");
  // The tooltip describes the bar it belongs to.
  await expect(triage).toHaveAccessibleDescription(/labelled issue/);

  await page.keyboard.press("Escape");
  await expect(tip).toBeHidden();
  await expect(triage).toBeFocused();
});

test("on a narrow screen the timeline scrolls sideways on its own, not the page", async ({ page }) => {
  const start = ago(2 * HOUR);
  const id = await seed.add({
    number: 161,
    title: "Trim the logs",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "REJECTED", at: after(start, 4 * MIN), reason: "out of scope" },
    ],
  });
  await page.setViewportSize({ width: 420, height: 900 });
  await openFromRunsList(page, "Trim the logs", id);

  const marker = page.getByRole("group", { name: "End" }).getByRole("img", { name: "Rejected" });
  await expect(marker).toBeAttached();
  const heading = page.getByRole("heading", { name: "Trim the logs" });
  const headingX = (await heading.boundingBox())!.x;
  expect((await marker.boundingBox())!.x).toBeGreaterThan(420);
  await marker.scrollIntoViewIfNeeded();
  expect((await marker.boundingBox())!.x).toBeLessThan(420);
  // Only the timeline moved: the rest of the page stays where it was.
  expect((await heading.boundingBox())!.x).toBe(headingX);
});

test("the time axis has readable ticks at round offsets from the start", async ({ page }) => {
  const start = ago(3 * HOUR);
  const id = await seed.add({
    number: 171,
    title: "Cache the avatars",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "ESCALATED", at: after(start, 90 * MIN), reason: "no plan fits" },
    ],
  });
  await openFromRunsList(page, "Cache the avatars", id);

  // A 90-minute run: a tick every quarter hour, from the start to the end.
  const ticks = page.getByRole("group", { name: "Time axis" }).getByRole("listitem");
  await expect(ticks).toHaveText(["0", "15m", "30m", "45m", "1h", "1h 15m", "1h 30m"]);
  const xs = await Promise.all((await ticks.all()).map(async (t) => (await t.boundingBox())!.x));
  for (let i = 1; i < xs.length; i++) expect(xs[i]!).toBeGreaterThan(xs[i - 1]!);
});

test("a secret in a recorded reason never reaches the browser", async ({ page }) => {
  // Shaped like a GitHub token: the definition's redaction policy matches it (its policies/redaction.yaml).
  const token = `ghp_${"A1b2C3d4E5".repeat(4)}`;
  const start = ago(1 * HOUR);
  const id = await seed.add({
    number: 181,
    title: "Rotate the deploy key",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN), reason: `labelled issue, see ${token}` },
      { state: "ESCALATED", at: after(start, 5 * MIN), reason: `push refused for ${token}` },
    ],
  });
  const bodies: Array<string> = [];
  page.on("response", async (r) => {
    if (r.url().includes(`/api/dashboard/runs/${id}`)) bodies.push(await r.text());
  });

  await openFromRunsList(page, "Rotate the deploy key", id);

  await expect(summary(page)).toContainText("push refused for [REDACTED]");
  await bars(page).nth(1).hover();
  await expect(page.getByRole("tooltip")).toContainText("labelled issue, see [REDACTED]");
  expect(bodies.length).toBeGreaterThan(0);
  for (const body of bodies) expect(body).not.toContain(token);
  expect(await page.content()).not.toContain(token);
});

test("phases follow the order the run first entered them, a wait among them", async ({ page }) => {
  const start = ago(2 * HOUR);
  const id = await seed.add({
    number: 191,
    title: "Split the settings page",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "plan", at: after(start, 3 * MIN) },
      // The planner asked a question: the blueprint fixes no order, so AWAIT_ANSWER stands where the run first entered it, after PLAN.
      { state: "AWAIT_ANSWER", at: after(start, 9 * MIN), reason: "which tabs stay?" },
      { state: "plan", at: after(start, 30 * MIN), reason: "the author answered" },
      { state: "implement", at: after(start, 40 * MIN), attempt: 1 },
    ],
  });
  await openFromRunsList(page, "Split the settings page", id);
  await expect(phases(page)).toHaveText([/^Queued/, /^Triage/, /^Plan/, /^Awaiting answer/, /^Implement/]);
});

test("each duration label sits on its bar: inside when it fits, right beside it when not", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const start = ago(5 * HOUR);
  const at = (m: number) => after(start, m * MIN);
  const id = await seed.add({
    number: 201,
    title: "Retry webhook deliveries",
    startedAt: start,
    history: [
      { state: "triage", at: at(2) },
      { state: "AWAIT_ANSWER", at: at(6) },
      { state: "triage", at: at(34) },
      { state: "plan", at: at(39) },
      { state: "AWAIT_GATE", at: at(52) },
      { state: "implement", at: at(84) },
      { state: "verify", at: at(122) },
      { state: "implement", at: at(134) },
      { state: "verify", at: at(160) },
      { state: "ESCALATED", at: at(203), reason: "still failing" },
    ],
  });
  await openFromRunsList(page, "Retry webhook deliveries", id);

  const expected = ["2m 0s", "4m 0s", "5m 0s", "28m 0s", "13m 0s", "32m 0s", "38m 0s", "26m 0s", "12m 0s", "43m 0s"];
  await expect(bars(page)).toHaveCount(expected.length);
  const inside: Array<string> = [];
  for (const [i, text] of expected.entries()) {
    const bar = bars(page).nth(i);
    const label = bar.getByText(text, { exact: true });
    const b = (await bar.boundingBox())!;
    const l = (await label.boundingBox())!;
    // Level with its bar.
    expect(l.y + l.height / 2, text).toBeGreaterThan(b.y);
    expect(l.y + l.height / 2, text).toBeLessThan(b.y + b.height);
    if (l.x >= b.x && l.x + l.width <= b.x + b.width) {
      inside.push(text);
      continue;
    }
    // Beside: starts right where the bar ends, because the bar is too narrow to hold it.
    expect(l.x - (b.x + b.width), `${text} sits right after its bar`).toBeGreaterThanOrEqual(0);
    expect(l.x - (b.x + b.width), `${text} sits right after its bar`).toBeLessThan(10);
    expect(b.width, `${text} would not fit in its bar`).toBeLessThan(l.width + 16);
  }
  // With the bundled Inter font at this width, the 13m bar and longer hold their labels;
  // 2m, 4m, 5m and 12m sit beside their bars.
  expect(inside).toEqual(["28m 0s", "13m 0s", "32m 0s", "38m 0s", "26m 0s", "43m 0s"]);
});

test("Stop and Continue controls stop an active run, render STOPPED state and reason, and resume it", async ({
  page,
}) => {
  const start = ago(10 * MIN);
  const id = await seed.add({
    number: 210,
    title: "Stop and resume run",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN), reason: "labelled issue" },
      { state: "implement", at: after(start, 3 * MIN), reason: "plan ready", attempt: 1 },
    ],
  });

  await openFromRunsList(page, "Stop and resume run", id);

  const header = summary(page);
  const stopBtn = header.getByRole("button", { name: "Stop", exact: true });
  const continueBtn = header.getByRole("button", { name: "Continue", exact: true });
  await expect(stopBtn).toBeEnabled();
  await expect(continueBtn).toBeDisabled();

  await stopBtn.click();

  await expect(header).toContainText("Stopped");
  await expect(header).toContainText("STOPPED");
  await expect(header.locator('[data-state-class="stopped"]')).toBeVisible();
  await expect(header).toContainText("stopped by operator");
  await expect(header).toContainText("Resume at implement");
  await expect(stopBtn).toBeDisabled();
  await expect(continueBtn).toBeEnabled();
  expect(await seed.issueComments(210)).toEqual([]);

  await continueBtn.click();

  await expect(header).toContainText("Running");
  await expect(header).toContainText("implement");
  await expect(stopBtn).toBeEnabled();
  await expect(continueBtn).toBeDisabled();
  expect(await seed.issueComments(210)).toEqual([]);
});

test("Continue resumes an ESCALATED run, and terminal runs disable both Stop and Continue", async ({ page }) => {
  const start = ago(30 * MIN);
  const escalatedId = await seed.add({
    number: 211,
    title: "Resume escalated run",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "verify", at: after(start, 5 * MIN) },
      { state: "ESCALATED", at: after(start, 10 * MIN), reason: "tests failed" },
    ],
  });
  const rejectedId = await seed.add({
    number: 212,
    title: "Rejected run controls",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "REJECTED", at: after(start, 2 * MIN), reason: "out of scope" },
    ],
  });
  const doneId = await seed.add({
    number: 213,
    title: "Done run controls",
    startedAt: start,
    prUrl: prUrl(213),
    done: true,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "OPEN_PR", at: after(start, 5 * MIN) },
    ],
  });

  await openFromRunsList(page, "Resume escalated run", escalatedId);
  const header = summary(page);
  await expect(header.getByRole("button", { name: "Stop", exact: true })).toBeDisabled();
  await expect(header.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();
  await header.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(header).toContainText("verify");
  await expect(header.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
  await expect(header.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();

  for (const id of [rejectedId, doneId]) {
    await page.goto(`/runs/${id}`);
    await expect(summary(page).getByRole("button", { name: "Stop", exact: true })).toBeDisabled();
    await expect(summary(page).getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
  }
});

test("Continue is disabled on ESCALATED and STOPPED runs when resumeState is null", async ({ page }) => {
  // state verification
  const start = ago(25 * MIN);
  const escalatedNoTarget = await seed.add({
    number: 215,
    title: "Escalated without resume target",
    startedAt: start,
    resumeState: null,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "AWAIT_ANSWER", at: after(start, 2 * MIN) },
      { state: "ESCALATED", at: after(start, 10 * MIN), reason: "AWAIT_ANSWER timed out" },
    ],
  });
  const stoppedNoTarget = await seed.add({
    number: 216,
    title: "Stopped without resume target",
    startedAt: start,
    resumeState: null,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "STOPPED", at: after(start, 4 * MIN), reason: "stopped without target" },
    ],
  });

  await openFromRunsList(page, "Escalated without resume target", escalatedNoTarget);
  await expect(summary(page).getByRole("button", { name: "Continue", exact: true })).toBeDisabled();

  await page.goto(`/runs/${stoppedNoTarget}`);
  await expect(summary(page).getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
});

test("clicking Stop after a concurrent state move surfaces inline conflict feedback and refreshes", async ({
  page,
}) => {
  const start = ago(15 * MIN);
  const id = await seed.add({
    number: 214,
    title: "Conflict on stop",
    startedAt: start,
    history: [{ state: "triage", at: after(start, 1 * MIN) }],
  });

  await openFromRunsList(page, "Conflict on stop", id);
  const header = summary(page);
  await expect(header).toContainText("triage");

  // Simulate a concurrent scheduler tick advancing the run before the click.
  await seed.move(id, "plan", "triage accepted");
  await header.getByRole("button", { name: "Stop", exact: true }).click();

  await expect(header.getByRole("alert")).toContainText("changed state");
  await expect(header).toContainText("plan");
});

test("Cancel permanently cancels an active run, renders CANCELLED badge and reason, and disables Cancel while keeping Restart enabled", async ({
  page,
}) => {
  const start = ago(10 * MIN);
  const id = await seed.add({
    number: 220,
    title: "Cancel active run",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN), reason: "labelled issue" },
      { state: "implement", at: after(start, 3 * MIN), reason: "plan ready", attempt: 1 },
    ],
  });

  await openFromRunsList(page, "Cancel active run", id);

  const header = summary(page);
  const cancelBtn = header.getByRole("button", { name: "Cancel", exact: true });
  const restartBtn = header.getByRole("button", { name: "Restart", exact: true });
  await expect(cancelBtn).toBeEnabled();
  await expect(restartBtn).toBeEnabled();

  await cancelBtn.click();

  await expect(header).toContainText("Cancelled");
  await expect(header).toContainText("CANCELLED");
  await expect(header.locator('[data-state-class="cancelled"]')).toBeVisible();
  await expect(header).toContainText("cancelled by operator");
  await expect(header.getByRole("button", { name: "Stop", exact: true })).toBeDisabled();
  await expect(header.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
  await expect(cancelBtn).toBeDisabled();
  await expect(restartBtn).toBeEnabled();
  expect(await seed.issueComments(220)).toEqual([]);
});

test("Restart navigates to a new TRIAGE run from an active or terminal run, and Cancel is disabled on CANCELLED, REJECTED, and DONE runs", async ({
  page,
}) => {
  const start = ago(20 * MIN);
  const activeId = await seed.add({
    number: 221,
    title: "Restart active run",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "plan", at: after(start, 4 * MIN) },
    ],
  });
  const rejectedId = await seed.add({
    number: 222,
    title: "Restart rejected run",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "REJECTED", at: after(start, 2 * MIN), reason: "out of scope" },
    ],
  });
  const doneId = await seed.add({
    number: 223,
    title: "Restart done run",
    startedAt: start,
    prUrl: prUrl(223),
    done: true,
    history: [
      { state: "triage", at: after(start, 1 * MIN) },
      { state: "OPEN_PR", at: after(start, 5 * MIN) },
    ],
  });

  await openFromRunsList(page, "Restart active run", activeId);
  await summary(page).getByRole("button", { name: "Restart", exact: true }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/runs/") && !url.pathname.endsWith(`/${activeId}`));
  await expect(summary(page)).toContainText("triage");
  await expect(summary(page)).toContainText("Restart active run");
  expect(await seed.issueComments(221)).toEqual([]);

  // The original active run is now CANCELLED with Cancel disabled and Restart enabled.
  await page.goto(`/runs/${activeId}`);
  await expect(summary(page).locator('[data-state-class="cancelled"]')).toBeVisible();
  await expect(summary(page).getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
  await expect(summary(page).getByRole("button", { name: "Restart", exact: true })).toBeEnabled();

  for (const id of [rejectedId, doneId]) {
    await page.goto(`/runs/${id}`);
    await expect(summary(page).getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    await expect(summary(page).getByRole("button", { name: "Restart", exact: true })).toBeEnabled();
  }

  // Restarting a DONE run also navigates to a fresh TRIAGE run.
  await summary(page).getByRole("button", { name: "Restart", exact: true }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/runs/") && !url.pathname.endsWith(`/${doneId}`));
  await expect(summary(page)).toContainText("triage");
  await expect(summary(page)).toContainText("Restart done run");
});

test("clicking Cancel after a concurrent state move surfaces inline conflict feedback and refreshes", async ({
  page,
}) => {
  const start = ago(15 * MIN);
  const id = await seed.add({
    number: 224,
    title: "Conflict on cancel",
    startedAt: start,
    history: [{ state: "triage", at: after(start, 1 * MIN) }],
  });

  await openFromRunsList(page, "Conflict on cancel", id);
  const header = summary(page);
  await expect(header).toContainText("triage");

  await seed.move(id, "plan", "triage accepted");
  await header.getByRole("button", { name: "Cancel", exact: true }).click();

  await expect(header.getByRole("alert")).toContainText("changed state");
  await expect(header).toContainText("plan");
});
