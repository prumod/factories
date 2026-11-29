/**
 * The chat's approval cards: deciding an action call, and keeping the reply that holds it in the
 * chat's history. The chat's model is the E2E backend's scripted agent (apps/backend/test/e2e/fake-chat-agent.ts).
 */
import { expect, test } from "@playwright/test";
import type { Page, Request } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const ago = (ms: number) => new Date(Date.now() - ms * 60_000);

async function openChat(page: Page) {
  await page.goto("/chat");
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
}

async function ask(page: Page, text: string) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send" }).click();
}

const card = (page: Page, title: string) => page.getByRole("region", { name: title });
const historySaves = (r: Request) => r.method() === "POST" && r.url().includes("/api/dashboard/chat/history/");

test("while Approve's request runs, Reject cannot be pressed, and the call gets one result", async ({ page }) => {
  await seed.add({ number: 7, title: "Add a health check", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(30) });
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  await page.route("**/api/dashboard/runs/*/approve", async (route) => {
    await held;
    await route.continue();
  });
  await openChat(page);

  await ask(page, "Approve the plan");
  const approval = card(page, "Approve the plan");
  await approval.getByRole("button", { name: "Approve" }).click();
  await expect(approval.getByRole("button", { name: "Reject" })).toBeDisabled();
  await approval.getByRole("button", { name: "Reject" }).click({ force: true });
  release();

  await expect(page.getByRole("region", { name: "Plan approved" })).toBeVisible();
  await expect(page.getByRole("region", { name: "You chose not to approve the plan" })).toHaveCount(0);
});

test("a reply with two action calls stays paused until both are decided, across reloads", async ({ page }) => {
  await seed.add({ number: 7, title: "Add a health check", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(30) });
  await seed.add({ number: 8, title: "Fix the date test", state: "NEEDS_INFO", startedAt: ago(20) });
  await openChat(page);

  await ask(page, "Approve the plan, and answer: use the v2 endpoint");
  await card(page, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("region", { name: "Plan approved" })).toBeVisible();

  await page.reload();
  await expect(page.getByRole("region", { name: "Plan approved" })).toBeVisible();
  const answer = card(page, "Answer the run's questions");
  await expect(answer.getByRole("button", { name: "Approve" })).toBeEnabled();
  await answer.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("region", { name: "Answer sent" })).toBeVisible();
  // The model heard both results.
  await expect(page.getByText("Approved the plan of #7.")).toBeVisible();
  await expect(page.getByText("Answered the questions of #8.")).toBeVisible();

  await page.reload();
  await expect(page.getByRole("region", { name: "Plan approved" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Answer sent" })).toBeVisible();
  await expect(page.locator("[data-pending-action]")).toHaveCount(0);
});

test("opening the chat again saves nothing: a reply is saved only when its state changes", async ({ page }) => {
  await seed.add({ number: 7, title: "Add a health check", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(30) });
  await openChat(page);
  await ask(page, "Approve the plan");
  // The approval's reply is saved once it is written: wait for that save before reloading, so the
  // check below counts only saves that a reload causes.
  const approvedReplySaved = page.waitForResponse(
    (r) => historySaves(r.request()) && (r.request().postData() ?? "").includes("Approved the plan of #7."),
  );
  await card(page, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("Approved the plan of #7.")).toBeVisible();
  await approvedReplySaved;
  await page.waitForLoadState("networkidle");

  const saves: Array<string> = [];
  page.on("request", (r) => historySaves(r) && saves.push(r.url()));
  await page.reload();
  await expect(page.getByRole("region", { name: "Plan approved" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(saves).toEqual([]);
});

test("a reply the chat could not save says so under it", async ({ page }) => {
  await seed.add({ number: 7, title: "Add a health check", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(30) });
  await openChat(page);
  await page.route("**/api/dashboard/chat/history/*", (route) =>
    route.request().method() === "POST" ? route.fulfill({ status: 500, body: "{}" }) : route.continue(),
  );

  await ask(page, "Approve the plan");
  await expect(card(page, "Approve the plan")).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "could not save this reply" })).toBeVisible();
});

test("a card opened for one plan cannot approve a newer plan of the run: the factory refuses, and the run still waits", async ({
  page,
}) => {
  const id = await seed.add({ number: 9, title: "Add a retry", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(30) });
  await openChat(page);
  await ask(page, "Approve the plan");
  const approval = card(page, "Approve the plan");
  await expect(approval.getByRole("button", { name: "Approve" })).toBeEnabled();

  // The run goes back to the planner and returns to the gate with a new plan, while the card waits.
  await seed.move(id, "plan", "the operator asked for changes to the plan");
  await seed.move(id, "AWAIT_PLAN_APPROVAL", "high risk plan");
  await approval.getByRole("button", { name: "Approve" }).click();

  await expect(page.getByRole("region", { name: "The factory refused to approve the plan" })).toContainText(
    "plan changed",
  );
  const run = (await (await page.request.get(`/api/dashboard/runs/${id}`)).json()) as { state: string };
  expect(run.state).toBe("AWAIT_PLAN_APPROVAL");
});

test("after a chat card's action, the card's run is fetched again", async ({ page }) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  await openChat(page);
  await ask(page, "Approve the plan");
  const approval = card(page, "Approve the plan");
  await expect(approval.getByRole("button", { name: "Approve" })).toBeEnabled();

  const runReads: Array<string> = [];
  page.on(
    "request",
    (r) => r.method() === "GET" && r.url().endsWith(`/api/dashboard/runs/${id}`) && runReads.push(r.url()),
  );
  await approval.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("region", { name: "Plan approved" })).toBeVisible();

  await expect.poll(() => runReads.length).toBeGreaterThan(0);
});
