import { expect, test } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";

import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, INSTALLATION_ID, OTHER, SECOND_FACTORY_NAME } from "./world";

const API = "/api/dashboard";
const BOB = "bob";
const CAROL = "carol";

test.describe("dashboard access approval", () => {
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
    await deployment.seed.reset();
    await deployment.seed.clearAccessRequests();
    deployment.setGitHub({ installations: { [INSTALLATION_ID]: ["acme/api"] } });
  });

  async function signInFresh(browser: Browser, login: string, path = "/runs"): Promise<Page> {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${deployment.url}${path}`);
    await signInOnGitHub(page, login);
    return page;
  }

  test("a new login becomes a pending request, sees awaiting approval and no data, and signing in again creates no second request", async ({
    browser,
  }) => {
    const bob = await signInFresh(browser, BOB);
    await expect(bob).toHaveURL(/\/awaiting-approval$/);
    await expect(bob.getByRole("heading", { name: "Awaiting approval" })).toBeVisible();
    await expect(bob.getByText(FACTORY_NAME)).toHaveCount(0);
    await expect(bob.getByRole("heading", { name: "Runs" })).toHaveCount(0);
    for (const path of ["/me", "/factories", "/runs", "/access-requests", "/repositories"]) {
      expect((await bob.request.get(`${deployment.url}${API}${path}`)).status(), path).toBe(401);
    }

    // Signing in again keeps one pending request.
    await bob.goto(`${deployment.url}/runs`);
    await signInOnGitHub(bob, BOB);
    await expect(bob).toHaveURL(/\/awaiting-approval$/);
    expect(await deployment.seed.accessRequests()).toEqual([
      expect.objectContaining({ login: BOB, status: "pending" }),
    ]);
    await bob.context().close();
  });

  test("the owner sees pending, approved and denied people, approves one and denies another, and can still sign in afterwards", async ({
    browser,
  }) => {
    // Two pending requests sign in.
    const bob = await signInFresh(browser, BOB);
    await expect(bob).toHaveURL(/\/awaiting-approval$/);
    const carol = await signInFresh(browser, CAROL);
    await expect(carol).toHaveURL(/\/awaiting-approval$/);

    // Owner signs in and opens Access from the sidebar.
    const owner = await signInFresh(browser, ALLOWED.login);
    await expect(owner).toHaveURL(/\/runs$/);
    await owner.getByRole("complementary").getByRole("link", { name: "Access", exact: true }).click();
    await expect(owner).toHaveURL(/\/access$/);
    await expect(owner.getByRole("heading", { name: "Access", exact: true })).toBeVisible();

    const pending = owner.getByRole("region", { name: "Pending" });
    const approved = owner.getByRole("region", { name: "Approved" });
    const denied = owner.getByRole("region", { name: "Denied" });
    await expect(pending.getByRole("listitem")).toHaveCount(2);
    await expect(pending).toContainText(BOB);
    await expect(pending).toContainText(CAROL);

    // Approve bob.
    await pending.getByRole("listitem").filter({ hasText: BOB }).getByRole("button", { name: "Approve" }).click();
    await expect(approved).toContainText(BOB);
    await expect(pending.getByRole("listitem").filter({ hasText: BOB })).toHaveCount(0);

    // Deny carol.
    await pending.getByRole("listitem").filter({ hasText: CAROL }).getByRole("button", { name: "Deny" }).click();
    await expect(denied).toContainText(CAROL);
    await expect(pending.getByRole("listitem")).toHaveCount(0);

    // Reloading still shows approved and denied lists.
    await owner.reload();
    await expect(approved).toContainText(BOB);
    await expect(denied).toContainText(CAROL);

    // Carol (denied) signs in again: sees Not allowed, no data, and 401 on dashboard endpoints.
    await carol.goto(`${deployment.url}/runs`);
    await signInOnGitHub(carol, CAROL);
    await expect(carol).toHaveURL(/\/not-allowed$/);
    await expect(carol.getByRole("heading", { name: "Not allowed" })).toBeVisible();
    await expect(carol.getByText(FACTORY_NAME)).toHaveCount(0);
    expect((await carol.request.get(`${deployment.url}${API}/runs`)).status()).toBe(401);
    await carol.context().close();

    // Bob (approved member) signs in: sees the sidebar, factories and runs.
    await deployment.seed.add({
      number: 101,
      title: "Member visible run",
      state: "implement",
      startedAt: new Date("2026-11-23T10:00:00Z"),
    });
    await bob.goto(`${deployment.url}/runs`);
    await signInOnGitHub(bob, BOB);
    await expect(bob).toHaveURL(/\/runs$/);
    const sidebar = bob.getByRole("complementary");
    await expect(sidebar.getByRole("button", { name: FACTORY_NAME })).toBeVisible();
    await expect(sidebar.getByRole("button", { name: SECOND_FACTORY_NAME })).toBeVisible();
    await expect(bob.getByRole("link", { name: "Member visible run" })).toBeVisible();
    // Owner-only admin controls are hidden from members.
    await expect(sidebar.getByRole("link", { name: "Access", exact: true })).toHaveCount(0);
    await expect(sidebar.getByRole("button", { name: "Add a factory" })).toHaveCount(0);
    await bob.context().close();

    // Owner can still sign in fresh after approvals and denials.
    await owner.context().close();
    const ownerAgain = await signInFresh(browser, ALLOWED.login);
    await expect(ownerAgain).toHaveURL(/\/runs$/);
    await expect(
      ownerAgain.getByRole("complementary").getByRole("link", { name: "Access", exact: true }),
    ).toBeVisible();
    await ownerAgain.context().close();
  });

  test("a member can use a run action, and gets 403 on owner-only endpoints", async ({ browser }) => {
    // Seed a pending request for OTHER and approve via owner, plus a run awaiting plan approval.
    const pendingPage = await signInFresh(browser, OTHER.login);
    await expect(pendingPage).toHaveURL(/\/awaiting-approval$/);
    const secondPending = await signInFresh(browser, CAROL);
    await expect(secondPending).toHaveURL(/\/awaiting-approval$/);
    await secondPending.context().close();

    const owner = await signInFresh(browser, ALLOWED.login, "/access");
    await owner.getByRole("listitem").filter({ hasText: OTHER.login }).getByRole("button", { name: "Approve" }).click();
    await expect(owner.getByRole("region", { name: "Approved" })).toContainText(OTHER.login);
    await owner.context().close();

    const runId = await deployment.seed.add({
      number: 202,
      title: "Member replies to a Gate",
      state: "AWAIT_GATE",
      startedAt: new Date("2026-11-23T10:00:00Z"),
      plan: {
        summary: "Plan",
        steps: ["step 1"],
        files: ["a.ts"],
        tests: ["a.test.ts"],
        risk: "high",
        risk_reason: "auth",
      },
    });

    await pendingPage.goto(`${deployment.url}/runs/${runId}`);
    await signInOnGitHub(pendingPage, OTHER.login);
    const thread = await pendingPage.request.post(
      `${deployment.url}${API}/factories/${FACTORY_NAME}/runs/${runId}/thread`,
      { data: {} },
    );
    const threadId: unknown = (await thread.json()).id;
    if (typeof threadId !== "string") throw new Error("Member could not open the Run Thread.");
    await pendingPage.goto(`${deployment.url}/factories/${FACTORY_NAME}/threads/${threadId}`);
    const gate = pendingPage.getByRole("region", { name: "Decide at Review" });
    await gate.getByRole("textbox", { name: "Reply" }).fill("Ready to proceed.");
    await gate.getByRole("button", { name: "Send reply" }).click();
    await expect(gate).toHaveCount(0);

    const runResp = await pendingPage.request.get(`${deployment.url}${API}/runs/${runId}`);
    expect((await runResp.json()).state).toBe("implement");

    // Member can Stop, Continue, Cancel and Restart the run on /runs/:runId.
    await pendingPage.goto(`${deployment.url}/runs/${runId}`);
    const runHeader = pendingPage.getByRole("region", { name: "Run summary" });
    await runHeader.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(runHeader).toContainText("STOPPED");
    await runHeader.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(runHeader).toContainText("implement");
    await runHeader.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(runHeader).toContainText("CANCELLED");
    await expect(runHeader.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    await runHeader.getByRole("button", { name: "Restart", exact: true }).click();
    await pendingPage.waitForURL((url) => url.pathname.startsWith("/runs/") && !url.pathname.endsWith(`/${runId}`));
    await expect(runHeader).toContainText("triage");
    await expect(runHeader).toContainText("Member replies to a Gate");

    // Member gets 403 on registering a repository, connecting GitHub, and listing/approving/denying access requests.
    const origin = { Origin: deployment.url };
    expect((await pendingPage.request.get(`${deployment.url}${API}/repositories`)).status()).toBe(403);
    expect(
      (
        await pendingPage.request.post(`${deployment.url}${API}/repositories`, {
          data: { repo: "acme/api" },
          headers: origin,
        })
      ).status(),
    ).toBe(403);
    expect((await pendingPage.request.post(`${deployment.url}${API}/connections`, { headers: origin })).status()).toBe(
      403,
    );
    expect((await pendingPage.request.get(`${deployment.url}${API}/access-requests`)).status()).toBe(403);
    expect(
      (
        await pendingPage.request.post(`${deployment.url}${API}/access-requests/${CAROL}/approve`, { headers: origin })
      ).status(),
    ).toBe(403);
    expect(
      (
        await pendingPage.request.post(`${deployment.url}${API}/access-requests/${CAROL}/deny`, { headers: origin })
      ).status(),
    ).toBe(403);
    await pendingPage.context().close();
  });
});
