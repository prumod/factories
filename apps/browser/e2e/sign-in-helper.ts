import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

/** On the GitHub fake's sign-in page: sign in as `login` and authorize the factory. */
export async function signInOnGitHub(page: Page, login: string): Promise<void> {
  await expect(page.getByRole("heading", { name: "Sign in to GitHub" })).toBeVisible();
  await page.getByLabel("Username").fill(login);
  await page.getByRole("button", { name: "Authorize" }).click();
}
