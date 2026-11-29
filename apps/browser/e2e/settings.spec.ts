import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, GITHUB_APP } from "./world";

async function open(page: Page) {
  await page.goto("/factories/e2e-factory/settings");
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: "Settings", exact: true, level: 1 })).toBeVisible();
}

const field = (page: Page, section: string, term: string) =>
  page
    .getByRole("region", { name: section })
    .getByRole("listitem")
    .filter({ has: page.getByRole("term").filter({ hasText: new RegExp(`^${term}$`) }) })
    .getByRole("definition");

test("Settings shows the factory's own settings from the definition", async ({ page }) => {
  await open(page);

  await expect(field(page, "Repository", "Target repository")).toHaveText("example-org/example-repo");
  await expect(field(page, "Repository", "Base branch")).toHaveText("main");

  await expect(field(page, "Runs", "Concurrent runs")).toHaveText("1");
  await expect(field(page, "Runs", "Fix attempts")).toHaveText("2");
  await expect(field(page, "Runs", "Step retries")).toHaveText("1");
  await expect(field(page, "Runs", "Poll interval")).toHaveText("20 s");
  await expect(field(page, "Runs", "Wait for CI checks")).toHaveText("Yes");

  const timeouts = page.getByRole("region", { name: "Timeouts" }).getByRole("listitem");
  await expect(timeouts).toHaveCount(10);
  await expect(field(page, "Timeouts", "triage")).toHaveText("15 min");
  await expect(field(page, "Timeouts", "implement")).toHaveText("40 min");
  await expect(field(page, "Timeouts", "NEEDS_INFO")).toHaveText("7 d");

  await expect(field(page, "Plan approval", "Plan risks that wait for approval")).toHaveText("None");

  await expect(field(page, "Repository", "Protected paths")).toContainText(".github/workflows/**");
  await expect(field(page, "Repository", "Protected paths")).toContainText(".github/CODEOWNERS");
  await expect(field(page, "Repository", "Protected paths").getByText(".github/CODEOWNERS")).toHaveCount(1);

  await expect(field(page, "Verification", "Test command")).toContainText("npm test");

  await expect(field(page, "Git author", "Name")).toHaveText("e2e-author");
  await expect(field(page, "Git author", "Email")).toHaveText("e2e-author@example.com");

  await expect(field(page, "Notifications", "Adapter")).toHaveText("slack");
  await expect(field(page, "Notifications", "Events")).toHaveText("ESCALATED, NEEDS_INFO");
});

test("Settings shows the GitHub App's id and the allowed login", async ({ page }) => {
  await open(page);

  await expect(field(page, "GitHub App", "App id")).toHaveText(GITHUB_APP.id);
  await expect(
    page.getByRole("region", { name: "GitHub App" }).getByRole("link", { name: "GitHub App settings" }),
  ).toHaveAttribute("href", /\/settings\/apps$/);
  await expect(field(page, "Sign-in", "Allowed login")).toHaveText(ALLOWED.login);
});

test("Settings says whether notifications are configured, without the webhook", async ({ page }) => {
  await open(page);
  await expect(field(page, "Notifications", "Webhook")).toHaveText("Configured");
});
