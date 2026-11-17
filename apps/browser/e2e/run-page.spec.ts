import { expect, test, type Page } from "@playwright/test";

import { issueUrl, prUrl, REPO, Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });

const seed = new Seed();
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
  const start = ago(3 * HOUR);
  const id = await seed.add({
    number: 101,
    title: "Add a health check",
    startedAt: start,
    branch: "factory/101-health-check",
    prUrl: prUrl(140),
    fixAttempts: 2,
    history: [
      { state: "TRIAGE", at: after(start, 1 * MIN), reason: "labelled issue" },
      { state: "PLAN", at: after(start, 3 * MIN), reason: "triage accepted" },
      { state: "IMPLEMENT", at: after(start, 10 * MIN), reason: "plan ready", attempt: 1 },
      { state: "VERIFY", at: after(start, 30 * MIN), reason: "candidate commit 0123456789ab" },
      { state: "ESCALATED", at: after(start, 47 * MIN + 30 * SEC), reason: "tests still fail (after 2 fix attempts)" },
    ],
  });

  await openFromRunsList(page, "Add a health check", id);

  await expect(page.getByRole("heading", { name: "Add a health check" })).toBeVisible();
  const header = summary(page);
  await expect(header).toContainText(REPO);
  await expect(header).toContainText("Escalated");
  await expect(header).toContainText("ESCALATED");
  await expect(header.locator("time")).toHaveAttribute("datetime", start.toISOString());
  await expect(header.locator("time")).not.toBeEmpty();
  // Ended when it escalated: the duration no longer grows.
  await expect(header).toContainText("47m 30s");
  await expect(header).toContainText("2 fix attempts");
  await expect(header).toContainText("tests still fail (after 2 fix attempts)");
  await expect(header.getByRole("link", { name: "Issue #101" })).toHaveAttribute("href", issueUrl(101));
  await expect(header.getByRole("link", { name: "Branch factory/101-health-check" })).toHaveAttribute("href", `https://github.com/${REPO}/tree/factory/101-health-check`);
  await expect(header.getByRole("link", { name: "PR #140" })).toHaveAttribute("href", prUrl(140));
});

test("a run still going has a growing duration, no reason and no PR link yet", async ({ page }) => {
  const start = ago(5 * MIN);
  const id = await seed.add({ number: 102, title: "Fix the login page", startedAt: start, history: [{ state: "TRIAGE", at: after(start, 1 * MIN), reason: "labelled issue" }] });

  await openFromRunsList(page, "Fix the login page", id);

  const header = summary(page);
  await expect(header).toContainText("Running");
  await expect(header).toContainText("TRIAGE");
  await expect(header).toContainText(/5m \d+s/);
  await expect(header).toContainText("No fix attempts");
  await expect(header.getByRole("link", { name: "Issue #102" })).toBeVisible();
  await expect(header.getByRole("link", { name: /^PR/ })).toHaveCount(0);
  await expect(header.getByRole("link", { name: /^Branch/ })).toHaveCount(0);
  const before = await header.getByLabel("Total duration").textContent();
  await expect(header.getByLabel("Total duration")).not.toHaveText(before!, { timeout: 5_000 });
});
