import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

export async function signInOnGitHub(page: Page, login: string): Promise<void> {
  await expect(page.getByRole("heading", { name: "Sign in to GitHub" })).toBeVisible();
  await page.getByLabel("Username").fill(login);
  await page.getByRole("button", { name: "Authorize" }).click();
}
