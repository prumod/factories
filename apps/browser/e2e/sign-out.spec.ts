import { expect, test } from "@playwright/test";

import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED } from "./world";

test("sign-out ends the session", async ({ page }) => {
  await page.goto("/runs");
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();

  await expect(page.getByRole("heading", { name: "Signed out" })).toBeVisible();
  expect((await page.request.get("/api/dashboard/me")).status()).toBe(401);
  await page.goto("/runs");
  await expect(page.getByRole("heading", { name: "Sign in to GitHub" })).toBeVisible();
});
