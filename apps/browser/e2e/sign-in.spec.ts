import { expect, test } from "@playwright/test";

import { ALLOWED } from "./world";

test("visiting a page signed out leads to GitHub sign-in, and signing in as the allowed login returns to it", async ({ page }) => {
  await page.goto("/runs?state=open");

  await expect(page.getByRole("heading", { name: "Sign in to GitHub" })).toBeVisible();
  await page.getByLabel("Username").fill(ALLOWED.login);
  await page.getByRole("button", { name: "Authorize" }).click();

  await expect(page).toHaveURL(/\/runs\?state=open$/);
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
});
