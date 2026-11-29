import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import {
  FACTORY_FOLDER,
  folderWithoutFactory,
  INVALID_FIRST_REASON,
  invalidFactoryFolder,
  validFactoryFolder,
} from "../../backend/dist/test/e2e/factory-folder.js";
import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, INSTALLATION_ID, SECOND_FACTORY_NAME } from "./world";

const API = "/api/dashboard";

/** A registered repository starts as a factory in the running process, with no restart and no click. */
test.describe("a registered repository becomes a running factory", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(90_000);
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
  });

  const sidebar = (page: Page) => page.getByRole("complementary");
  const factoryButton = (page: Page, name: string) =>
    sidebar(page).getByRole("navigation").getByRole("button", { name, exact: true });
  const registration = (page: Page, repo: string) =>
    sidebar(page)
      .getByRole("list", { name: "Registered repositories" })
      .getByRole("listitem")
      .filter({ hasText: repo });

  const signIn = async (page: Page) => {
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, ALLOWED.login);
    await expect(sidebar(page)).toBeVisible();
  };
  const register = async (page: Page, repo: string) => {
    const r = await page.request.post(`${deployment.url}${API}/repositories`, {
      data: { repo },
      headers: { Origin: deployment.url },
    });
    expect(r.status()).toBe(201);
  };

  test("a valid folder starts its factory without a restart, a reload or an interruption of a step in progress", async ({
    page,
  }) => {
    const running = await deployment.seed.add({
      number: 41,
      title: "A step in progress",
      state: "implement",
      startedAt: new Date(),
      history: [{ state: "implement", at: new Date(), tries: [{ status: "running", startedAt: new Date() }] }],
    });
    expect(await deployment.seed.stepStatuses()).toEqual(["running"]);
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/api"] },
      repos: { "acme/api": { files: validFactoryFolder({ name: "acme-api" }) } },
    });
    await signIn(page);
    await expect(factoryButton(page, FACTORY_NAME)).toBeVisible();
    await expect(factoryButton(page, "acme-api")).toHaveCount(0);

    await register(page, "acme/api");

    // The sidebar learns of it without a reload.
    await expect(factoryButton(page, "acme-api")).toBeVisible({ timeout: 20_000 });
    await expect(registration(page, "acme/api")).toContainText("running");
    for (const factory of [FACTORY_NAME, SECOND_FACTORY_NAME]) await expect(factoryButton(page, factory)).toBeVisible();
    expect((await page.request.get(`${deployment.url}${API}/factories/acme-api/settings`)).status()).toBe(200);
    expect(
      (await (await page.request.get(`${deployment.url}${API}/factories`)).json()).factories.map(
        (f: { name: string }) => f.name,
      ),
    ).toContain("acme-api");
    // The same process, and the other factory's step still runs (a restart would have interrupted it).
    expect(deployment.alive()).toBe(true);
    expect(await deployment.seed.stepStatuses()).toEqual(["running"]);
    expect(running).toBeTruthy();
    expect(deployment.repositoryWrites()).toEqual([]);
  });

  test("a repository that gains a valid folder later starts without any click", async ({ page }) => {
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/late"] },
      repos: { "acme/late": { files: folderWithoutFactory() } },
    });
    await signIn(page);
    await register(page, "acme/late");
    await page.reload();
    await expect(registration(page, "acme/late")).toContainText("no configuration");
    await expect(factoryButton(page, "acme-late")).toHaveCount(0);

    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/late"] },
      repos: { "acme/late": { files: validFactoryFolder({ name: "acme-late" }) } },
    });

    await expect(factoryButton(page, "acme-late")).toBeVisible({ timeout: 20_000 });
    await expect(registration(page, "acme/late")).toContainText("running");
    expect(deployment.alive()).toBe(true);
  });

  test("a new factory with a clashing name shows invalid configuration naming the clash, and the running factory is unaffected", async ({
    page,
  }) => {
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/twin"] },
      repos: { "acme/twin": { files: validFactoryFolder({ name: SECOND_FACTORY_NAME }) } },
    });
    await signIn(page);
    await register(page, "acme/twin");
    await page.reload();

    const clash = registration(page, "acme/twin");
    await expect(clash).toContainText("invalid configuration");
    await expect(clash).toContainText(SECOND_FACTORY_NAME);
    await expect(clash).toContainText("already used");
    // Still one factory of that name, the one that was running.
    await expect(factoryButton(page, SECOND_FACTORY_NAME)).toHaveCount(1);
    await expect(factoryButton(page, FACTORY_NAME)).toBeVisible();
    expect(deployment.alive()).toBe(true);
  });

  test("a new factory that sets chat: true while another already does shows invalid configuration naming the clash", async ({
    page,
  }) => {
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/chatty"] },
      repos: { "acme/chatty": { files: validFactoryFolder({ name: "acme-chatty", chat: true }) } },
    });
    await signIn(page);
    await register(page, "acme/chatty");
    await page.reload();

    const clash = registration(page, "acme/chatty");
    await expect(clash).toContainText("invalid configuration");
    await expect(clash).toContainText("chat: true");
    await expect(clash).toContainText(FACTORY_NAME);
    await expect(factoryButton(page, "acme-chatty")).toHaveCount(0);
    await expect(factoryButton(page, FACTORY_NAME)).toBeVisible();
    expect(deployment.alive()).toBe(true);
  });

  test("a broken push to a running factory keeps its last good configuration running", async ({ page }) => {
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/steady"] },
      repos: { "acme/steady": { files: validFactoryFolder({ name: "acme-steady" }) } },
    });
    await signIn(page);
    await register(page, "acme/steady");
    await expect(factoryButton(page, "acme-steady")).toBeVisible({ timeout: 20_000 });

    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/steady"] },
      repos: { "acme/steady": { files: invalidFactoryFolder() } },
    });
    // Several polls pass (the harness polls every second).
    await page.waitForTimeout(4000);
    await page.reload();

    // The broken folder is shown, and the factory keeps running on its last good commit (no restart).
    await expect(factoryButton(page, "acme-steady")).toBeVisible();
    await expect(registration(page, "acme/steady")).toContainText("invalid configuration");
    await expect(registration(page, "acme/steady")).toContainText(INVALID_FIRST_REASON);
    expect(deployment.alive()).toBe(true);
  });

  test("an unreachable registration shows as unreachable, and the other factories still run", async ({ page }) => {
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/gone", "acme/other"] },
      repos: {
        "acme/gone": { files: validFactoryFolder({ name: "acme-gone" }) },
        "acme/other": { files: validFactoryFolder({ name: "acme-other" }) },
      },
    });
    await signIn(page);
    await register(page, "acme/gone");
    await expect(factoryButton(page, "acme-gone")).toBeVisible({ timeout: 20_000 });
    // The App can no longer see it.
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/other"] },
      repos: {
        "acme/gone": { files: validFactoryFolder({ name: "acme-gone" }) },
        "acme/other": { files: validFactoryFolder({ name: "acme-other" }) },
      },
    });
    await register(page, "acme/other");

    await expect(registration(page, "acme/gone")).toContainText("unreachable", { timeout: 20_000 });
    await expect(factoryButton(page, "acme-other")).toBeVisible({ timeout: 20_000 });
    await expect(registration(page, "acme/other")).toContainText("running");
    await expect(factoryButton(page, FACTORY_NAME)).toBeVisible();
    expect(deployment.alive()).toBe(true);
  });
});

test.describe("a factory that starts with nothing registered", () => {
  test.setTimeout(90_000);
  let deployment: Deployment;

  test.beforeEach(async () => {
    deployment = new Deployment();
    await deployment.start({ factories: false });
  });
  test.afterEach(async () => {
    await deployment.close();
  });

  test("runs only the dashboard, with an empty Factories list and the add button, and its first factory starts live with the chat", async ({
    page,
  }) => {
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/first"] },
      repos: { "acme/first": { files: validFactoryFolder({ name: "acme-first", chat: true }) } },
    });
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, ALLOWED.login);
    const sidebar = page.getByRole("complementary");
    await expect(sidebar.getByText("Factories", { exact: true })).toBeVisible();
    await expect(sidebar.getByRole("navigation").getByRole("button")).toHaveCount(1); // only the add button's row holds a button
    await expect(sidebar.getByRole("button", { name: "Add a factory" })).toHaveCount(1);
    expect(await (await page.request.get(`${deployment.url}${API}/factories`)).json()).toEqual({
      factories: [],
      registrations: [],
    });
    // No factory, so no chat yet.
    expect((await page.request.get(`${deployment.url}${API}/chat/history/t1`)).status()).toBe(404);

    await sidebar.getByText("Factories", { exact: true }).hover();
    await sidebar.getByRole("button", { name: "Add a factory" }).click();
    await page.getByRole("dialog", { name: "Add a factory" }).getByRole("option", { name: "acme/first" }).click();

    await expect(sidebar.getByRole("navigation").getByRole("button", { name: "acme-first", exact: true })).toBeVisible({
      timeout: 20_000,
    });
    expect((await page.request.get(`${deployment.url}${API}/chat/history/t1`)).status()).toBe(200);
    expect(deployment.alive()).toBe(true);
  });
});

test.describe("a changed definition of a running registered factory", () => {
  test.setTimeout(90_000);
  let deployment: Deployment;

  test.beforeEach(async () => {
    deployment = new Deployment();
    await deployment.start();
  });
  test.afterEach(async () => {
    await deployment.close();
  });

  test("restarts the factory on the new commit, as before", async ({ page }) => {
    const folder = validFactoryFolder({ name: "acme-moving" });
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/moving"] },
      repos: { "acme/moving": { files: folder } },
    });
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, ALLOWED.login);
    expect(
      (
        await page.request.post(`${deployment.url}${API}/repositories`, {
          data: { repo: "acme/moving" },
          headers: { Origin: deployment.url },
        })
      ).status(),
    ).toBe(201);
    await expect(
      page.getByRole("complementary").getByRole("navigation").getByRole("button", { name: "acme-moving", exact: true }),
    ).toBeVisible({ timeout: 20_000 });
    expect(deployment.exitCode()).toBeNull();

    const yaml = `${FACTORY_FOLDER}/factory.yaml`;
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/moving"] },
      repos: {
        "acme/moving": { files: { ...folder, [yaml]: `${folder[yaml]!.trimEnd()}\n# a changed definition\n` } },
      },
    });

    // serve exits with the restart code (75): the container restarts and loads the new commit.
    await expect.poll(() => deployment.exitCode(), { timeout: 20_000 }).toBe(75);
  });
});
