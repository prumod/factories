import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED } from "./world";

async function open(page: Page, path = "/factories/e2e-factory/definition") {
  await page.goto(path);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: "Definition", exact: true, level: 1 })).toBeVisible();
}

test("an image-loaded definition shows its version and no folder link", async ({ page }) => {
  await open(page);
  // The version row renders only once the definition has loaded, so the folder row is decided by then too.
  await expect(page.getByText("Factory version")).toBeVisible();
  await expect(page.getByText("Folder on GitHub", { exact: true })).toHaveCount(0);
  await expect(page.locator("dl a")).toHaveCount(0);
});
