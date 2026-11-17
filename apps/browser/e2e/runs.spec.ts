import { expect, test, type Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });

const seed = new Seed(process.env.FACTORY_TEST_DATABASE_URL!);
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const ago = (ms: number) => new Date(Date.now() - ms);
const MIN = 60_000;
const HOUR = 60 * MIN;

async function openRuns(page: Page, path = "/runs") {
  await page.goto(path);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
}

const row = (page: Page, title: string) => page.getByRole("row").filter({ hasText: title });

test("runs appear newest first with issue, state, start time and duration", async ({ page }) => {
  const started = ago(3 * HOUR);
  await seed.add({ number: 11, title: "Oldest run", state: "OPEN_PR", done: true, prUrl: "https://github.com/prumod/factory-test/pull/21", startedAt: started, enteredAt: new Date(started.getTime() + 12 * MIN + 5000) });
  await seed.add({ number: 12, title: "Middle run", state: "REJECTED", startedAt: ago(2 * HOUR), enteredAt: ago(2 * HOUR - 90_000) });
  await seed.add({ number: 13, title: "Newest run", state: "IMPLEMENT", startedAt: ago(10 * MIN) });

  await openRuns(page);

  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Newest run");
  await expect(rows.nth(1)).toContainText("Middle run");
  await expect(rows.nth(2)).toContainText("Oldest run");

  const oldest = row(page, "Oldest run");
  await expect(oldest).toContainText("#11");
  await expect(oldest).toContainText("Succeeded");
  await expect(oldest.locator("time")).toHaveAttribute("datetime", started.toISOString());
  await expect(oldest.locator("time")).not.toBeEmpty();
  await expect(oldest).toContainText("12m 5s");
  await expect(row(page, "Middle run")).toContainText("1m 30s");
  // A run still going has been going since it started.
  await expect(row(page, "Newest run")).toContainText(/1\dm \d+s|\d+m/);
});

test("each state class is visually distinct and labelled", async ({ page }) => {
  const classes = [
    { title: "A running run", state: "IMPLEMENT", label: "Running" },
    { title: "A run awaiting an answer", state: "NEEDS_INFO", label: "Waiting on a human" },
    { title: "A run awaiting approval", state: "AWAIT_PLAN_APPROVAL", label: "Waiting on a human" },
    { title: "A succeeded run", state: "OPEN_PR", label: "Succeeded", done: true },
    { title: "A rejected run", state: "REJECTED", label: "Rejected" },
    { title: "An escalated run", state: "ESCALATED", label: "Escalated" },
  ];
  for (const [i, c] of classes.entries()) await seed.add({ number: 30 + i, title: c.title, state: c.state, done: c.done, prUrl: c.done ? "https://github.com/prumod/factory-test/pull/40" : undefined, startedAt: ago((i + 1) * HOUR) });

  await openRuns(page);

  // What the eye tells apart: the badge's icon and its colour.
  const looks = new Map<string, string>();
  for (const c of classes) {
    const badge = row(page, c.title).getByText(c.label, { exact: true });
    await expect(badge).toBeVisible();
    const look = await badge.evaluate((el) => `${el.querySelector("svg")!.getAttribute("class")!.match(/lucide-[a-z0-9-]+/)![0]} ${getComputedStyle(el).color}`);
    if (looks.has(c.label)) expect(look, c.title).toBe(looks.get(c.label));
    looks.set(c.label, look);
  }
  expect(new Set(looks.values()).size).toBe(5);
  expect(new Set([...looks.values()].map((l) => l.split(" ")[0])).size).toBe(5);
});

test("filtering by state shows only matching runs, and the filter is in the URL", async ({ page }) => {
  await seed.add({ number: 51, title: "Busy run", state: "VERIFY", startedAt: ago(1 * HOUR) });
  await seed.add({ number: 52, title: "Asking run", state: "NEEDS_INFO", startedAt: ago(2 * HOUR) });
  await seed.add({ number: 53, title: "Approval run", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(3 * HOUR) });
  await seed.add({ number: 54, title: "Failed run", state: "ESCALATED", startedAt: ago(4 * HOUR) });
  await openRuns(page);
  await expect(page.getByRole("row").filter({ has: page.getByRole("cell") })).toHaveCount(4);

  await page.getByLabel("Filter by state").selectOption({ label: "Waiting on a human" });
  await expect(page.getByRole("row").filter({ has: page.getByRole("cell") })).toHaveCount(2);
  await expect(row(page, "Asking run")).toBeVisible();
  await expect(row(page, "Approval run")).toBeVisible();
  await expect(row(page, "Busy run")).toHaveCount(0);
  await expect(page).toHaveURL(/\/runs\?state=waiting$/);

  // The URL is the filter: a reload keeps it.
  await page.reload();
  await expect(row(page, "Asking run")).toBeVisible();
  await expect(row(page, "Failed run")).toHaveCount(0);

  await page.getByLabel("Filter by state").selectOption({ label: "All states" });
  await expect(page.getByRole("row").filter({ has: page.getByRole("cell") })).toHaveCount(4);
});

test("issue and PR links point at GitHub", async ({ page }) => {
  await seed.add({ number: 61, title: "Run with a PR", state: "OPEN_PR", prUrl: "https://github.com/prumod/factory-test/pull/72", startedAt: ago(1 * HOUR) });
  await seed.add({ number: 62, title: "Run without a PR", state: "PLAN", startedAt: ago(2 * HOUR) });
  await openRuns(page);

  const withPr = row(page, "Run with a PR");
  await expect(withPr.getByRole("link", { name: "Issue #61" })).toHaveAttribute("href", "https://github.com/prumod/factory-test/issues/61");
  await expect(withPr.getByRole("link", { name: "PR #72" })).toHaveAttribute("href", "https://github.com/prumod/factory-test/pull/72");

  const without = row(page, "Run without a PR");
  await expect(without.getByRole("link", { name: "Issue #62" })).toHaveAttribute("href", "https://github.com/prumod/factory-test/issues/62");
  await expect(without.getByRole("link", { name: /^PR/ })).toHaveCount(0);
});

test("a run that changes state in the database updates on screen without a reload", async ({ page }) => {
  const id = await seed.add({ number: 71, title: "Moving run", state: "NEEDS_INFO", startedAt: ago(1 * HOUR) });
  await openRuns(page);
  await expect(row(page, "Moving run")).toContainText("Waiting on a human");
  // Anything set on the page is gone after a reload.
  await page.evaluate(() => ((window as any).loadedOnce = true));

  await seed.move(id, "TRIAGE", "the author answered");
  await expect(row(page, "Moving run")).toContainText("Running", { timeout: 15_000 });
  await expect(row(page, "Moving run")).not.toContainText("Waiting on a human");

  await seed.add({ number: 72, title: "Arriving run", state: "RECEIVED", startedAt: ago(1000) });
  await expect(row(page, "Arriving run")).toBeVisible({ timeout: 15_000 });
  expect(await page.evaluate(() => (window as any).loadedOnce)).toBe(true);
});

test("fix attempts show on runs that looped between IMPLEMENT and VERIFY", async ({ page }) => {
  await seed.add({ number: 81, title: "Struggling run", state: "IMPLEMENT", fixAttempts: 2, startedAt: ago(1 * HOUR) });
  await seed.add({ number: 82, title: "Smooth run", state: "IMPLEMENT", startedAt: ago(2 * HOUR) });
  await openRuns(page);
  await expect(row(page, "Struggling run")).toContainText("2 fix attempts");
  await expect(row(page, "Smooth run")).not.toContainText("fix attempt");
});

test("no runs shows the empty state", async ({ page }) => {
  await openRuns(page);
  await expect(page.getByText("No runs yet")).toBeVisible();
  await expect(page.getByRole("row").filter({ has: page.getByRole("cell") })).toHaveCount(0);
});

test("clicking a row opens the run's page", async ({ page }) => {
  const id = await seed.add({ number: 91, title: "Clickable run", state: "PLAN", startedAt: ago(1 * HOUR) });
  await openRuns(page);
  await row(page, "Clickable run").getByText("Clickable run").click();
  await expect(page).toHaveURL(`/runs/${id}`);
});
