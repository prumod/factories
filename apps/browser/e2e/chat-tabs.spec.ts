/**
 * The chat in two tabs of one browser: they share local storage, so they show one conversation
 * (lib/chat.ts chatThreadId). Each tab follows what the other stores (lib/chat.ts onSavedElsewhere).
 * The chat's model is the E2E backend's scripted agent (apps/backend/test/e2e/fake-chat-agent.ts).
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });

const seed = new Seed({ factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const ago = (min: number) => new Date(Date.now() - min * 60_000);
const STAND_IN = "I am the E2E suite's stand-in for the chat model.";

/** Two tabs of one browser on the chat, signed in. */
async function twoTabs(context: BrowserContext): Promise<[Page, Page]> {
  const a = await context.newPage();
  await a.goto("/chat");
  await signInOnGitHub(a, ALLOWED.login);
  await expect(a.getByRole("textbox", { name: "Message" })).toBeVisible();
  const b = await context.newPage();
  await b.goto("/chat");
  await expect(b.getByRole("textbox", { name: "Message" })).toBeVisible();
  return [a, b];
}

async function ask(page: Page, text: string) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send" }).click();
}

const card = (page: Page, title: string) => page.getByRole("region", { name: title });
/** The operator's messages, in the order the page shows them. */
const asked = (page: Page) => page.locator('[data-role="user"]');

test("a message sent in one tab shows in the other, and either tab's next message follows the last one", async ({ context }) => {
  const [a, b] = await twoTabs(context);

  await ask(a, "hello from A");
  await expect(a.getByText(STAND_IN)).toHaveCount(1);
  // B shows it without a reload.
  await expect(asked(b)).toHaveText(["hello from A"]);
  await expect(b.getByText(STAND_IN)).toHaveCount(1);

  await ask(b, "hello from B");
  await expect(b.getByText(STAND_IN)).toHaveCount(2);
  await expect(asked(a)).toHaveText(["hello from A", "hello from B"]);
  await expect(a.getByText(STAND_IN)).toHaveCount(2);

  await ask(a, "hello again from A");
  await expect(a.getByText(STAND_IN)).toHaveCount(3);
  await expect(asked(b)).toHaveText(["hello from A", "hello from B", "hello again from A"]);

  // As stored: one line of messages, none lost or repeated.
  for (const tab of [a, b]) {
    await tab.reload();
    await expect(asked(tab)).toHaveText(["hello from A", "hello from B", "hello again from A"]);
    await expect(tab.getByText(STAND_IN)).toHaveCount(3);
  }
});

test("an approval card decided in one tab shows decided in the other, which cannot decide it again", async ({ context }) => {
  const id = await seed.add({ number: 7, title: "Add a health check", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(30) });
  const [a, b] = await twoTabs(context);

  await ask(a, "Approve the plan");
  await expect(card(a, "Approve the plan")).toBeVisible();
  // B shows the card waiting too.
  await expect(card(b, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();

  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await expect(a.getByText("Approved the plan of #7. It is now in IMPLEMENT.")).toBeVisible();

  // B shows A's decision: no card waits there, so nothing can decide the call again.
  await expect(card(b, "Plan approved")).toContainText("The run is now in IMPLEMENT.");
  await expect(b.getByText("Approved the plan of #7. It is now in IMPLEMENT.")).toBeVisible();
  await expect(b.locator("[data-pending-action]")).toHaveCount(0);
  expect((await (await b.request.get("/api/dashboard/runs")).json()).runs.find((r: { id: string }) => r.id === id).state).toBe("IMPLEMENT");

  // As stored: the approval, once.
  for (const tab of [a, b]) {
    await tab.reload();
    await expect(card(tab, "Plan approved")).toContainText("The run is now in IMPLEMENT.");
    await expect(tab.getByText("Approved the plan of #7. It is now in IMPLEMENT.")).toHaveCount(1);
    await expect(tab.getByRole("region", { name: "The factory refused to approve the plan" })).toHaveCount(0);
  }
});

test("a message sent in one tab while the other tab's reply runs is refused with an error, and the reply goes on", async ({ context }) => {
  const [a, b] = await twoTabs(context);
  await ask(b, "A long answer, please");
  await expect(b.getByText("Line 2 of a long answer")).toBeVisible();
  await expect(asked(a)).toHaveText(["A long answer, please"]);

  await ask(a, "hello from A");

  // The backend runs one reply of a conversation at a time.
  await expect(a.getByRole("alert").filter({ hasText: "Thread already running" })).toBeVisible();
  await expect(b.getByText("Line 6 of a long answer")).toBeVisible();
  await b.getByRole("button", { name: "Stop" }).click();
  await expect(b.getByText("Stopped", { exact: true })).toBeVisible();

  // Once the reply ends, A sends again.
  await expect(a.getByRole("button", { name: "Send" })).toBeVisible();
  await ask(a, "hello again from A");
  await expect(a.getByText(STAND_IN)).toHaveCount(1);
  await expect(asked(b)).toHaveText(["A long answer, please", "hello again from A"]);
});
