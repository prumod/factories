import { expect, test } from "@playwright/test";

import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME } from "./world";

const ITEMS = ["New Chat", "Inbox", "Runs", "MCPs", "Secrets", "Agents", "Automations", "Scorers", "Self-improvement", "Benchmarks", "Definition", "Settings"];
const BUILT = ["New Chat", "Runs", "Agents", "Automations", "Definition", "Settings"];

test("the sidebar shows every item, only built ones are clickable, and the user's name and avatar are bottom-left", async ({ page }) => {
  await page.goto("/runs");
  await signInOnGitHub(page, ALLOWED.login);

  const sidebar = page.getByRole("complementary");
  await expect(sidebar.getByText(FACTORY_NAME)).toBeVisible();
  const nav = sidebar.getByRole("navigation");
  for (const item of ITEMS) {
    await expect(nav.getByText(item, { exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: item, exact: true })).toHaveCount(BUILT.includes(item) ? 1 : 0);
  }

  // Greyed-out items are marked disabled for assistive technology too.
  for (const item of ITEMS.filter((i) => !BUILT.includes(i))) {
    await expect(nav.getByText(item, { exact: true })).toHaveAttribute("aria-disabled", "true");
  }

  const avatar = sidebar.getByRole("img", { name: ALLOWED.name });
  await expect(avatar).toBeVisible();
  await expect(sidebar.getByText(ALLOWED.name, { exact: true })).toBeVisible();
  // Bottom-left: below the last sidebar item, left of the page's content.
  const user = (await avatar.boundingBox())!;
  const lastItem = (await nav.getByText("Settings", { exact: true }).boundingBox())!;
  const content = (await page.getByRole("main").boundingBox())!;
  expect(user.y).toBeGreaterThan(lastItem.y + lastItem.height);
  expect(user.x + user.width).toBeLessThanOrEqual(content.x);
});

test("the factory is a collapsible group of its screens, as in Warp", async ({ page }) => {
  await page.goto("/runs");
  await signInOnGitHub(page, ALLOWED.login);

  const nav = page.getByRole("complementary").getByRole("navigation");
  const factory = nav.getByRole("button", { name: FACTORY_NAME });
  await expect(factory).toHaveAttribute("aria-expanded", "true");
  await expect(nav.getByText("Agents", { exact: true })).toBeVisible();

  await factory.click();
  await expect(factory).toHaveAttribute("aria-expanded", "false");
  await expect(nav.getByText("Agents", { exact: true })).toBeHidden();
  await expect(nav.getByRole("link", { name: "Runs", exact: true })).toBeVisible();

  await factory.click();
  await expect(nav.getByText("Settings", { exact: true })).toBeVisible();
});

test("the factory group opens and closes from the keyboard", async ({ page }) => {
  await page.goto("/runs");
  await signInOnGitHub(page, ALLOWED.login);

  const nav = page.getByRole("complementary").getByRole("navigation");
  const factory = nav.getByRole("button", { name: FACTORY_NAME });
  await factory.focus();
  await page.keyboard.press("Enter");
  await expect(factory).toHaveAttribute("aria-expanded", "false");
  await expect(nav.getByText("Agents", { exact: true })).toBeHidden();
  await expect(factory).toBeFocused();

  await page.keyboard.press("Space");
  await expect(factory).toHaveAttribute("aria-expanded", "true");
  await expect(nav.getByText("Agents", { exact: true })).toBeVisible();
});
