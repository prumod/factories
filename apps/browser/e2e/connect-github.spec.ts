import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, OTHER } from "./world";

/** Installations on the GitHub fake: `acme` and `globex`, each with the repositories its owner allowed. */
const ACME = 1001;
const GLOBEX = 1002;

test.describe("connecting a GitHub account from the dashboard", () => {
  test.setTimeout(60_000);
  let deployment: Deployment;

  test.beforeEach(async () => {
    deployment = new Deployment();
    // No installation-id file: the owner connects from the dashboard.
    await deployment.start({ installationFile: false });
  });
  test.afterEach(async () => {
    await deployment.close();
  });

  const sidebar = (page: Page) => page.getByRole("complementary");

  const signIn = async (page: Page) => {
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, ALLOWED.login);
    await expect(sidebar(page)).toBeVisible();
  };

  const openDialog = async (page: Page) => {
    await sidebar(page).getByText("Factories", { exact: true }).hover();
    await sidebar(page).getByRole("button", { name: "Add a factory" }).click();
    return page.getByRole("dialog", { name: "Add a factory" });
  };

  /** From the dialog's Connect GitHub to the dialog reopened: choose `account` on GitHub's install page, then confirm who you are. */
  const connect = async (page: Page, dialog: ReturnType<Page["getByRole"]>, account: string) => {
    await dialog.getByRole("button", { name: /^Connect/ }).click();
    await expect(page.getByRole("heading", { name: "Install the factory's GitHub App" })).toBeVisible();
    await page.getByLabel("Account").selectOption({ label: account });
    await page.getByRole("button", { name: "Install" }).click();
    // The dashboard checks who returned: GitHub's sign-in page, as the owner.
    await signInOnGitHub(page, ALLOWED.login);
  };

  test("with no connection, Connect GitHub leads to GitHub's install page, and returning reopens the dialog with the repositories the owner allowed", async ({
    page,
  }) => {
    deployment.setGitHub({
      installations: { [ACME]: ["acme/api", "acme/web"] },
      accounts: { [ACME]: { name: "acme" } },
    });
    await signIn(page);
    const dialog = await openDialog(page);
    await expect(dialog.getByRole("option")).toHaveCount(0);

    await connect(page, dialog, "acme");

    const reopened = page.getByRole("dialog", { name: "Add a factory" });
    await expect(reopened).toBeVisible();
    await expect(reopened.getByRole("option")).toHaveText(["acme/api", "acme/web"]);
    expect(await deployment.seed.connections()).toEqual([
      expect.objectContaining({ kind: "github", installation_id: ACME, account_name: "acme" }),
    ]);
  });

  test("the install URL carries only the draft's opaque id as state: no login, name or other value", async ({
    page,
  }) => {
    deployment.setGitHub({ installations: { [ACME]: ["acme/api"] }, accounts: { [ACME]: { name: "acme" } } });
    const installPages: Array<string> = [];
    page.on("request", (request) => {
      if (request.url().includes("/installations/new")) installPages.push(request.url());
    });
    await signIn(page);
    await connect(page, await openDialog(page), "acme");

    expect(installPages).toHaveLength(1);
    const url = new URL(installPages[0]!);
    expect([...url.searchParams.keys()]).toEqual(["state"]);
    const state = url.searchParams.get("state")!;
    expect(state).toMatch(/^[A-Za-z0-9_-]{32}$/);
    for (const secret of [ALLOWED.login, ALLOWED.name, "acme"])
      expect(installPages[0]).not.toContain(encodeURIComponent(secret));
    // The factory keeps the draft only until the owner returns.
    expect(await deployment.seed.drafts()).toEqual([]);
  });

  test("allowing all repositories lists all of them", async ({ page }) => {
    const all = ["acme/api", "acme/docs", "acme/infra", "acme/site", "acme/web"];
    deployment.setGitHub({ installations: { [ACME]: all }, accounts: { [ACME]: { name: "acme" } } });
    await signIn(page);
    await connect(page, await openDialog(page), "acme");
    await expect(page.getByRole("dialog", { name: "Add a factory" }).getByRole("option")).toHaveText(all);
  });

  test("allowing two repositories lists only those two", async ({ page }) => {
    deployment.setGitHub({
      installations: { [ACME]: ["acme/api", "acme/web"] },
      accounts: { [ACME]: { name: "acme" } },
    });
    await signIn(page);
    await connect(page, await openDialog(page), "acme");
    await expect(page.getByRole("dialog", { name: "Add a factory" }).getByRole("option")).toHaveText([
      "acme/api",
      "acme/web",
    ]);
  });

  test("two connected accounts list the repositories of both", async ({ page }) => {
    deployment.setGitHub({
      installations: { [ACME]: ["acme/api", "acme/web"], [GLOBEX]: ["globex/site"] },
      accounts: { [ACME]: { name: "acme" }, [GLOBEX]: { name: "globex" } },
    });
    await signIn(page);
    await connect(page, await openDialog(page), "acme");
    const dialog = page.getByRole("dialog", { name: "Add a factory" });
    await expect(dialog.getByRole("option")).toHaveText(["acme/api", "acme/web"]);

    await connect(page, dialog, "globex");
    await expect(dialog.getByRole("option")).toHaveText(["acme/api", "acme/web", "globex/site"]);
    expect((await deployment.seed.connections()).map((c) => [c.installation_id, c.account_name])).toEqual([
      [ACME, "acme"],
      [GLOBEX, "globex"],
    ]);
  });

  test("a forged installation_id for an installation the signed-in owner does not own is refused, and nothing is stored", async ({
    page,
  }) => {
    deployment.setGitHub({
      installations: { [ACME]: ["acme/api"], [GLOBEX]: ["globex/secret"] },
      accounts: { [ACME]: { name: "acme" }, [GLOBEX]: { name: "globex", owners: ["mallory"] } },
    });
    await signIn(page);
    // A real draft of the owner's, but the return names someone else's installation.
    const started = await page.request.post(`${deployment.url}/api/dashboard/connections`, {
      headers: { Origin: deployment.url },
    });
    expect(started.status()).toBe(201);
    const state = new URL((await started.json()).url).searchParams.get("state")!;

    await page.goto(
      `${deployment.url}/auth/github-app/setup?installation_id=${GLOBEX}&setup_action=install&state=${state}`,
    );
    await signInOnGitHub(page, ALLOWED.login);

    const dialog = page.getByRole("dialog", { name: "Add a factory" });
    await expect(dialog.getByRole("alert")).toContainText("cannot connect this factory, so nothing was connected");
    await expect(dialog.getByRole("option")).toHaveCount(0);
    expect(await deployment.seed.connections()).toEqual([]);
    // The draft is single-use: replaying the same return finds nothing.
    expect(await deployment.seed.drafts()).toEqual([]);
  });

  test("an unknown or expired draft shows a clear message and stores nothing", async ({ page }) => {
    deployment.setGitHub({ installations: { [ACME]: ["acme/api"] }, accounts: { [ACME]: { name: "acme" } } });
    await deployment.seed.addDraft("expired-draft", ALLOWED.login, new Date(Date.now() - 60_000));
    await signIn(page);
    const dialog = page.getByRole("dialog", { name: "Add a factory" });

    for (const state of ["unknown-draft", "expired-draft"]) {
      await page.goto(
        `${deployment.url}/auth/github-app/setup?installation_id=${ACME}&setup_action=install&state=${state}`,
      );
      await expect(dialog.getByRole("alert")).toContainText("expired or is unknown");
      await expect(dialog.getByRole("alert")).toContainText("Connect GitHub to start again");
      await dialog.getByRole("button", { name: "Close" }).click();
    }
    expect(await deployment.seed.connections()).toEqual([]);
  });

  test("a GitHub outage while checking the return shows an error in the dialog, stores nothing and leaves the sidebar working", async ({
    page,
  }) => {
    deployment.setGitHub({
      installations: { [ACME]: ["acme/api"] },
      accounts: { [ACME]: { name: "acme" } },
      userInstallationsFail: true,
    });
    await signIn(page);
    await connect(page, await openDialog(page), "acme");

    const dialog = page.getByRole("dialog", { name: "Add a factory" });
    await expect(dialog.getByRole("alert")).toContainText("GitHub could not confirm the installation");
    expect(await deployment.seed.connections()).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(sidebar(page).getByRole("link", { name: "Runs", exact: true })).toBeVisible();

    // The same flow works once GitHub answers again.
    deployment.setGitHub({ installations: { [ACME]: ["acme/api"] }, accounts: { [ACME]: { name: "acme" } } });
    await connect(page, await openDialog(page), "acme");
    await expect(page.getByRole("dialog", { name: "Add a factory" }).getByRole("option")).toHaveText(["acme/api"]);
  });

  test("an unapproved login gets 401 and a signed-in member gets 403 when starting a connect, and no draft is kept", async ({
    browser,
    page,
  }) => {
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, OTHER.login);
    await expect(page).toHaveURL(/\/awaiting-approval$/);
    expect(
      (
        await page.request.post(`${deployment.url}/api/dashboard/connections`, { headers: { Origin: deployment.url } })
      ).status(),
    ).toBe(401);
    expect(
      (
        await page.request.post(`${deployment.url}/api/dashboard/connections/sync`, {
          headers: { Origin: deployment.url },
        })
      ).status(),
    ).toBe(401);

    const owner = await (await browser.newContext()).newPage();
    await owner.goto(`${deployment.url}/access`);
    await signInOnGitHub(owner, ALLOWED.login);
    await owner.getByRole("listitem").filter({ hasText: OTHER.login }).getByRole("button", { name: "Approve" }).click();
    await expect(owner.getByRole("region", { name: "Approved" })).toContainText(OTHER.login);
    await owner.context().close();

    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, OTHER.login);
    await expect(page).toHaveURL(/\/runs$/);
    expect(
      (
        await page.request.post(`${deployment.url}/api/dashboard/connections`, { headers: { Origin: deployment.url } })
      ).status(),
    ).toBe(403);
    expect(
      (
        await page.request.post(`${deployment.url}/api/dashboard/connections/sync`, {
          headers: { Origin: deployment.url },
        })
      ).status(),
    ).toBe(403);
    expect(await deployment.seed.drafts()).toEqual([]);
  });

  test("Sync from GitHub connects accounts where the App is already installed without visiting the install page", async ({
    page,
  }) => {
    deployment.setGitHub({
      installations: { [ACME]: ["acme/api", "acme/web"], [GLOBEX]: ["globex/secret"] },
      accounts: { [ACME]: { name: "acme" }, [GLOBEX]: { name: "globex", owners: ["mallory"] } },
    });
    const installPages: Array<string> = [];
    page.on("request", (request) => {
      if (request.url().includes("/installations/new")) installPages.push(request.url());
    });
    await signIn(page);
    const dialog = await openDialog(page);
    await expect(dialog.getByRole("option")).toHaveCount(0);

    await dialog.getByRole("button", { name: "Sync from GitHub" }).click();
    await signInOnGitHub(page, ALLOWED.login);

    const reopened = page.getByRole("dialog", { name: "Add a factory" });
    await expect(reopened).toBeVisible();
    await expect(reopened.getByRole("status")).toContainText("GitHub is connected.");
    await expect(reopened.getByRole("option")).toHaveText(["acme/api", "acme/web"]);
    expect(installPages).toEqual([]);
    expect(await deployment.seed.connections()).toEqual([
      expect.objectContaining({ kind: "github", installation_id: ACME, account_name: "acme" }),
    ]);
    expect(await deployment.seed.drafts()).toEqual([]);
  });

  test("Sync from GitHub when the owner has no installation shows a clear message and stores nothing", async ({
    page,
  }) => {
    deployment.setGitHub({
      installations: { [GLOBEX]: ["globex/secret"] },
      accounts: { [GLOBEX]: { name: "globex", owners: ["mallory"] } },
    });
    await signIn(page);
    const dialog = await openDialog(page);

    await dialog.getByRole("button", { name: "Sync from GitHub" }).click();
    await signInOnGitHub(page, ALLOWED.login);

    const reopened = page.getByRole("dialog", { name: "Add a factory" });
    await expect(reopened.getByRole("alert")).toContainText("lists no installation");
    expect(await deployment.seed.connections()).toEqual([]);
    expect(await deployment.seed.drafts()).toEqual([]);
  });

  test("an unknown sync draft shows a clear message and stores nothing", async ({ page }) => {
    deployment.setGitHub({ installations: { [ACME]: ["acme/api"] }, accounts: { [ACME]: { name: "acme" } } });
    await signIn(page);

    await page.goto(`${deployment.url}/auth/github-app/sync?state=unknown-draft`);

    const dialog = page.getByRole("dialog", { name: "Add a factory" });
    await expect(dialog.getByRole("alert")).toContainText("expired or is unknown");
    expect(await deployment.seed.connections()).toEqual([]);
  });
});
