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
