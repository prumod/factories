import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, INSTALLATION_ID, SECOND_FACTORY_NAME } from "./world";

async function expectBothFactories(page: Page, url: string): Promise<void> {
  await page.goto(`${url}/runs`);
  await signInOnGitHub(page, ALLOWED.login);
  const nav = page.getByRole("complementary").getByRole("navigation");
  for (const factory of [FACTORY_NAME, SECOND_FACTORY_NAME])
    await expect(nav.getByRole("button", { name: factory })).toBeVisible();
}

test.describe("the installation-id file", () => {
  test.setTimeout(60_000);
  let deployment: Deployment;

  test.beforeEach(() => {
    deployment = new Deployment();
  });
  test.afterEach(async () => {
    await deployment.close();
  });

  test("a first start imports it as one connection, and a restart adds none and keeps the same installation's token", async ({
    page,
  }) => {
    await deployment.start();
    await expectBothFactories(page, deployment.url);
    const connections = await deployment.seed.connections();
    expect(connections).toEqual([
      expect.objectContaining({ kind: "github", installation_id: INSTALLATION_ID, account_name: "e2e-account" }),
    ]);
    await expect.poll(() => deployment.tokenInstallations()).toEqual([INSTALLATION_ID]);

    await deployment.stop();
    await deployment.start();

    expect(await deployment.seed.connections()).toEqual(connections);
    await expect.poll(() => deployment.tokenInstallations()).toEqual([INSTALLATION_ID, INSTALLATION_ID]);
  });

  test("without it, the factory starts, serves the dashboard and holds no connection", async ({ page }) => {
    await deployment.start({ installationFile: false });
    await expectBothFactories(page, deployment.url);
    expect(await deployment.seed.connections()).toEqual([]);
    expect(deployment.tokenInstallations()).toEqual([]);
  });

  test("a failed account-name lookup does not stop the start and leaves the name unset", async ({ page }) => {
    await deployment.start({ accountLookup: "fail" });
    await expectBothFactories(page, deployment.url);
    expect(await deployment.seed.connections()).toEqual([
      expect.objectContaining({ installation_id: INSTALLATION_ID, account_name: null }),
    ]);
    await expect.poll(() => deployment.tokenInstallations()).toEqual([INSTALLATION_ID]);
  });
});
