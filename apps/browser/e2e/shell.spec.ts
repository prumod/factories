import { expect, test } from "@playwright/test";

import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, SECOND_FACTORY_NAME } from "./world";

const WORKSPACE = ["New Chat", "Inbox", "Runs", "MCPs", "Secrets"];
const FACTORY_SCREENS = [
  "Chat",
  "Workers",
  "Automations",
  "Stakes",
  "Scorers",
  "Self-improvement",
  "Benchmarks",
  "Definition",
  "Settings",
];
const BUILT = new Set(["New Chat", "Runs", "Chat", "Workers", "Automations", "Stakes", "Definition", "Settings"]);
/** The path of each built factory screen, below /factories/<name>. */
const SCREEN_PATH: Record<string, string> = {
  Chat: "chat",
  Workers: "workers",
  Automations: "automations",
  Stakes: "stakes",
  Definition: "definition",
  Settings: "settings",
};

test("the sidebar shows every item, only built ones are clickable, and the user's name and avatar are bottom-left", async ({
  page,
}) => {
  await page.goto("/runs");
  await signInOnGitHub(page, ALLOWED.login);

  const sidebar = page.getByRole("complementary");
  const nav = sidebar.getByRole("navigation");
  for (const item of WORKSPACE) {
    await expect(nav.getByText(item, { exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: item, exact: true })).toHaveCount(BUILT.has(item) ? 1 : 0);
  }
  // Every factory the process runs is a group of its own screens.
  for (const factory of [FACTORY_NAME, SECOND_FACTORY_NAME]) {
    await expect(nav.getByRole("button", { name: factory })).toBeVisible();
    const screens = nav.getByRole("list", { name: factory });
    for (const item of FACTORY_SCREENS) {
      await expect(screens.getByText(item, { exact: true })).toBeVisible();
      const link = screens.getByRole("link", { name: item, exact: true });
      if (BUILT.has(item)) await expect(link).toHaveAttribute("href", `/factories/${factory}/${SCREEN_PATH[item]}`);
      else await expect(link).toHaveCount(0);
    }
  }

  // Greyed-out items are marked disabled for assistive technology too.
  for (const item of [...WORKSPACE, ...FACTORY_SCREENS].filter((i) => !BUILT.has(i))) {
    for (const greyed of await nav.getByText(item, { exact: true }).all())
      await expect(greyed).toHaveAttribute("aria-disabled", "true");
  }

  const avatar = sidebar.getByRole("img", { name: ALLOWED.name });
  await expect(avatar).toBeVisible();
  await expect(sidebar.getByText(ALLOWED.name, { exact: true })).toBeVisible();
  // Bottom-left: below the navigation (it scrolls when the factories do not fit), left of the page's content.
  const user = (await avatar.boundingBox())!;
  const navBox = (await nav.boundingBox())!;
  const content = (await page.getByRole("main").boundingBox())!;
  expect(user.y).toBeGreaterThanOrEqual(navBox.y + navBox.height);
  expect(user.x + user.width).toBeLessThanOrEqual(content.x);
});

test("a factory screen names its factory in the header", async ({ page }) => {
  await page.goto(`/factories/${SECOND_FACTORY_NAME}/workers`);
  await signInOnGitHub(page, ALLOWED.login);
  const header = page.getByRole("main").locator("header");
  await expect(header.getByRole("heading", { name: "Workers" })).toBeVisible();
  await expect(header.getByText(SECOND_FACTORY_NAME, { exact: true })).toBeVisible();
});

test("each factory is a collapsible group of its screens, as in the reference dashboard", async ({ page }) => {
  await page.goto("/runs");
  await signInOnGitHub(page, ALLOWED.login);

  const nav = page.getByRole("complementary").getByRole("navigation");
  const factory = nav.getByRole("button", { name: FACTORY_NAME });
  const screens = nav.getByRole("list", { name: FACTORY_NAME });
  const other = nav.getByRole("list", { name: SECOND_FACTORY_NAME });
  await expect(factory).toHaveAttribute("aria-expanded", "true");
  await expect(screens.getByText("Workers", { exact: true })).toBeVisible();

  await factory.click();
  await expect(factory).toHaveAttribute("aria-expanded", "false");
  await expect(screens.getByText("Workers", { exact: true })).toBeHidden();
  // The other factory's group stays open.
  await expect(other.getByText("Workers", { exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Runs", exact: true })).toBeVisible();

  await factory.click();
  await expect(screens.getByText("Settings", { exact: true })).toBeVisible();
});

test("the factory group opens and closes from the keyboard", async ({ page }) => {
  await page.goto("/runs");
  await signInOnGitHub(page, ALLOWED.login);

  const nav = page.getByRole("complementary").getByRole("navigation");
  const factory = nav.getByRole("button", { name: FACTORY_NAME });
  const screens = nav.getByRole("list", { name: FACTORY_NAME });
  await factory.focus();
  await page.keyboard.press("Enter");
  await expect(factory).toHaveAttribute("aria-expanded", "false");
  await expect(screens.getByText("Workers", { exact: true })).toBeHidden();
  await expect(factory).toBeFocused();

  await page.keyboard.press("Space");
  await expect(factory).toHaveAttribute("aria-expanded", "true");
  await expect(screens.getByText("Workers", { exact: true })).toBeVisible();
});
