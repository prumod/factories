import { expect, test } from "@playwright/test";

import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, OTHER } from "./world";

test("visiting a page signed out leads to GitHub sign-in, and signing in as the allowed login returns to it", async ({
  page,
}) => {
  await page.goto("/runs?state=open");

  await signInOnGitHub(page, ALLOWED.login);

  await expect(page).toHaveURL(/\/runs\?state=open$/);
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
});

test("signing in as another login shows 'awaiting approval' and no data", async ({ page }) => {
  await page.goto("/runs");

  await signInOnGitHub(page, OTHER.login);

  await expect(page.getByRole("heading", { name: "Awaiting approval" })).toBeVisible();
  await expect(page.getByText(FACTORY_NAME)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Runs" })).toHaveCount(0);
  expect((await page.request.get("/api/dashboard/me")).status()).toBe(401);
});

for (const path of ["/", "/no/such/page"]) {
  test(`visiting ${path} signed out leads to GitHub sign-in`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Sign in to GitHub" })).toBeVisible();
  });
}
