import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import {
  folderWithoutFactory,
  INVALID_FIRST_REASON,
  invalidFactoryFolder,
  validFactoryFolder,
} from "../../backend/dist/test/e2e/factory-folder.js";
import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, INSTALLATION_ID, OTHER } from "./world";

const API = "/api/dashboard";

test.describe("registering a repository", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(60_000);
  let deployment: Deployment;

  test.beforeAll(async () => {
    deployment = new Deployment();
    await deployment.start();
  });
  test.afterAll(async () => {
    await deployment.close();
  });
  test.beforeEach(async () => {
    await deployment.seed.clearRegistrations();
    await deployment.seed.clearAccessRequests();
    deployment.setGitHub({ installations: { [INSTALLATION_ID]: ["acme/api", "acme/web"] } });
  });

  test("an unapproved login gets 401 and a signed-in member gets 403 from the registration and repository-list endpoints, and nothing is registered", async ({
    browser,
    page,
  }) => {
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, OTHER.login);
    await expect(page).toHaveURL(/\/awaiting-approval$/);

    const origin = { Origin: deployment.url };
    expect((await page.request.get(`${deployment.url}${API}/repositories`)).status()).toBe(401);
    expect(
      (
        await page.request.post(`${deployment.url}${API}/repositories`, { data: { repo: "acme/api" }, headers: origin })
      ).status(),
    ).toBe(401);

    // Owner approves OTHER, who then signs in as a member and gets 403.
    const owner = await (await browser.newContext()).newPage();
    await owner.goto(`${deployment.url}/access`);
    await signInOnGitHub(owner, ALLOWED.login);
    await owner.getByRole("listitem").filter({ hasText: OTHER.login }).getByRole("button", { name: "Approve" }).click();
    await expect(owner.getByRole("region", { name: "Approved" })).toContainText(OTHER.login);
    await owner.context().close();

    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, OTHER.login);
    await expect(page).toHaveURL(/\/runs$/);
    expect((await page.request.get(`${deployment.url}${API}/repositories`)).status()).toBe(403);
    expect(
      (
        await page.request.post(`${deployment.url}${API}/repositories`, { data: { repo: "acme/api" }, headers: origin })
      ).status(),
    ).toBe(403);
    expect(await deployment.seed.registrations()).toEqual([]);
  });

  test("the owner's repository list is exactly what GitHub says the installation can see, and registering one writes nothing to it", async ({
    page,
  }) => {
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, ALLOWED.login);

    const listing = await page.request.get(`${deployment.url}${API}/repositories`);
    expect(listing.status()).toBe(200);
    expect(await listing.json()).toEqual({
      connections: 1,
      repositories: [
        { repo: "acme/api", registered: false },
        { repo: "acme/web", registered: false },
      ],
    });

    const registered = await page.request.post(`${deployment.url}${API}/repositories`, {
      data: { repo: "acme/api" },
      headers: { Origin: deployment.url },
    });
    expect(registered.status()).toBe(201);
    expect(await deployment.seed.registrations()).toEqual([expect.objectContaining({ repo: "acme/api" })]);
    expect((await (await page.request.get(`${deployment.url}${API}/repositories`)).json()).repositories).toEqual([
      { repo: "acme/api", registered: true },
      { repo: "acme/web", registered: false },
    ]);
    expect(deployment.repositoryWrites()).toEqual([]);
  });

  test("the status of each registered repository follows its default branch's factory folder", async ({ page }) => {
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/api", "acme/web", "acme/docs", "acme/site"] },
      repos: {
        "acme/api": { files: { "README.md": "an api" } },
        "acme/web": { files: invalidFactoryFolder() },
        "acme/docs": { files: validFactoryFolder() },
        "acme/site": { files: folderWithoutFactory() },
      },
    });
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, ALLOWED.login);
    for (const repo of ["acme/api", "acme/web", "acme/docs", "acme/site"]) {
      expect(
        (
          await page.request.post(`${deployment.url}${API}/repositories`, {
            data: { repo },
            headers: { Origin: deployment.url },
          })
        ).status(),
      ).toBe(201);
    }

    const { registrations } = await (await page.request.get(`${deployment.url}${API}/factories`)).json();
    expect(registrations).toEqual([
      { repo: "acme/api", status: "no_configuration", reason: null },
      { repo: "acme/web", status: "invalid_configuration", reason: INVALID_FIRST_REASON },
      { repo: "acme/docs", status: "running", reason: null },
      { repo: "acme/site", status: "no_configuration", reason: null },
    ]);
    expect(deployment.repositoryWrites()).toEqual([]);
  });

  const signIn = async (page: Page) => {
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, ALLOWED.login);
    await expect(page.getByRole("complementary")).toBeVisible();
  };
  const sidebar = (page: Page) => page.getByRole("complementary");

  test("the add button is hidden until the pointer is over the Factories row, and visible when it has keyboard focus", async ({
    page,
  }) => {
    await signIn(page);
    const add = sidebar(page).getByRole("button", { name: "Add a factory" });
    await expect(add).toHaveCSS("opacity", "0");

    await sidebar(page).getByText("Factories", { exact: true }).hover();
    await expect(add).toHaveCSS("opacity", "1");
    await page.mouse.move(700, 300);
    await expect(add).toHaveCSS("opacity", "0");

    // The Runs link comes just before the button in tab order.
    await sidebar(page).getByRole("link", { name: "Runs", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(add).toBeFocused();
    await expect(add).toHaveCSS("opacity", "1");
    // It sits at the right of the heading's text, on the same row.
    const heading = (await sidebar(page).getByText("Factories", { exact: true }).boundingBox())!;
    const button = (await add.boundingBox())!;
    expect(button.x).toBeGreaterThan(heading.x + heading.width);
    expect(Math.abs(button.y + button.height / 2 - (heading.y + heading.height / 2))).toBeLessThan(heading.height);
  });

  const openDialog = async (page: Page) => {
    await sidebar(page).getByText("Factories", { exact: true }).hover();
    await sidebar(page).getByRole("button", { name: "Add a factory" }).click();
    return page.getByRole("dialog", { name: "Add a factory" });
  };

  test("the picker lists the repositories GitHub says the installation can see, and registered ones are greyed out and cannot be chosen", async ({
    page,
  }) => {
    await signIn(page);
    expect(
      (
        await page.request.post(`${deployment.url}${API}/repositories`, {
          data: { repo: "acme/web" },
          headers: { Origin: deployment.url },
        })
      ).status(),
    ).toBe(201);
    await page.reload();

    const dialog = await openDialog(page);
    const options = dialog.getByRole("option");
    await expect(options).toHaveText(["acme/api", /^acme\/web\s*registered$/]);
    await expect(options.nth(0)).toBeEnabled();
    await expect(options.nth(1)).toHaveAttribute("aria-disabled", "true");

    // A repository the owner stops allowing on GitHub is gone the next time the dialog opens.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    deployment.setGitHub({ installations: { [INSTALLATION_ID]: ["acme/web"] } });
    await openDialog(page);
    await expect(dialog.getByRole("option")).toHaveText([/^acme\/web\s*registered$/]);

    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toBeHidden();
    expect(await deployment.seed.registrations()).toEqual([expect.objectContaining({ repo: "acme/web" })]);
  });

  test("choosing a repository registers it, and the sidebar shows its status", async ({ page }) => {
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/api", "acme/web"] },
      repos: { "acme/api": { files: { "README.md": "an api" } }, "acme/web": { files: invalidFactoryFolder() } },
    });
    await signIn(page);
    const registered = sidebar(page).getByRole("list", { name: "Registered repositories" });
    await expect(registered).toHaveCount(0);

    for (const repo of ["acme/api", "acme/web"]) {
      const dialog = await openDialog(page);
      await dialog.getByRole("option", { name: repo }).click();
      await expect(dialog).toBeHidden();
    }

    await expect(registered.getByRole("listitem")).toHaveCount(2);
    await expect(registered.getByRole("listitem").filter({ hasText: "acme/api" })).toContainText("no configuration");
    const invalid = registered.getByRole("listitem").filter({ hasText: "acme/web" });
    await expect(invalid).toContainText("invalid configuration");
    await expect(invalid).toContainText(INVALID_FIRST_REASON);
    expect(await deployment.seed.registrations()).toEqual([
      expect.objectContaining({ repo: "acme/api" }),
      expect.objectContaining({ repo: "acme/web" }),
    ]);
    expect(deployment.repositoryWrites()).toEqual([]);
  });

  test("a failed repository listing shows an error in the dialog and leaves the sidebar working", async ({ page }) => {
    deployment.setGitHub({ installations: { [INSTALLATION_ID]: ["acme/api"] }, listingFails: true });
    await signIn(page);
    const dialog = await openDialog(page);
    await expect(dialog.getByRole("alert")).toContainText("GitHub could not list the repositories of e2e-account");
    await expect(dialog.getByRole("option")).toHaveCount(0);

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await sidebar(page).getByRole("link", { name: "Runs", exact: true }).click();
    await expect(page).toHaveURL(/\/runs$/);
    await expect(sidebar(page).getByRole("button", { name: FACTORY_NAME })).toBeVisible();

    // The same dialog works once GitHub answers again.
    deployment.setGitHub({ installations: { [INSTALLATION_ID]: ["acme/api"] } });
    await expect((await openDialog(page)).getByRole("option")).toHaveText(["acme/api"]);
  });

  test.describe("on a touch screen", () => {
    test.use({ hasTouch: true, isMobile: true });

    test("the add button is always visible", async ({ page }) => {
      await signIn(page);
      await expect(sidebar(page).getByRole("button", { name: "Add a factory" })).toHaveCSS("opacity", "1");
    });
  });
});
