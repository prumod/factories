import { expect, test, type Page } from "@playwright/test";

import { ALLOWED, FACTORY_NAME, OTHER } from "./world";

/** On the GitHub fake's sign-in page: sign in as `login` and authorize the factory. */
async function signInOnGitHub(page: Page, login: string): Promise<void> {
  await expect(page.getByRole("heading", { name: "Sign in to GitHub" })).toBeVisible();
  await page.getByLabel("Username").fill(login);
  await page.getByRole("button", { name: "Authorize" }).click();
}

test("visiting a page signed out leads to GitHub sign-in, and signing in as the allowed login returns to it", async ({ page }) => {
  await page.goto("/runs?state=open");

  await signInOnGitHub(page, ALLOWED.login);

  await expect(page).toHaveURL(/\/runs\?state=open$/);
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
});

test("signing in as another login shows 'not allowed' and no data", async ({ page }) => {
  await page.goto("/runs");

  await signInOnGitHub(page, OTHER.login);

  await expect(page.getByRole("heading", { name: "Not allowed" })).toBeVisible();
  await expect(page.getByText(FACTORY_NAME)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Runs" })).toHaveCount(0);
  expect((await page.request.get("/api/dashboard/me")).status()).toBe(401);
});
