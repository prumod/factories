/**
 * The chat in two tabs of one browser: they share local storage, so they show one conversation
 * (lib/chat.ts chatThreadId). Each tab follows what the other stores (lib/chat.ts onSavedElsewhere).
 * The chat's model is the E2E backend's scripted agent (apps/backend/test/e2e/fake-chat-agent.ts).
 */
import { expect, test } from "@playwright/test";
import type { BrowserContext, Page, Request } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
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

test("a message sent in one tab shows in the other, and either tab's next message follows the last one", async ({
  context,
}) => {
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

test("an approval card decided in one tab shows decided in the other, which cannot decide it again", async ({
  context,
}) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  const [a, b] = await twoTabs(context);

  await ask(a, "Approve the plan");
  await expect(card(a, "Approve the plan")).toBeVisible();
  // B shows the card waiting too.
  await expect(card(b, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();

  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await expect(a.getByText("Approved the plan of #7. It is now in implement.")).toBeVisible();

  // B shows A's decision: no card waits there, so nothing can decide the call again.
  await expect(card(b, "Plan approved")).toContainText("The run is now in implement.");
  await expect(b.getByText("Approved the plan of #7. It is now in implement.")).toBeVisible();
  await expect(b.locator("[data-pending-action]")).toHaveCount(0);
  expect(
    (await (await b.request.get("/api/dashboard/runs")).json()).runs.find((r: { id: string }) => r.id === id).state,
  ).toBe("implement");

  // As stored: the approval, once.
  for (const tab of [a, b]) {
    await tab.reload();
    await expect(card(tab, "Plan approved")).toContainText("The run is now in implement.");
    await expect(tab.getByText("Approved the plan of #7. It is now in implement.")).toHaveCount(1);
    await expect(tab.getByRole("region", { name: "The factory refused to approve the plan" })).toHaveCount(0);
  }
});

test("a message sent in one tab while the other tab's reply runs is refused with an error, and the reply goes on", async ({
  context,
}) => {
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

/** Lets a save another tab just made reach this tab, and any reload it causes begin. */
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((r) => {
        setTimeout(r, 600);
      }),
  );
/** Requests that start a model run, from any tab. */
const modelRuns = (r: Request) => r.method() === "POST" && /\/api\/dashboard\/chat\/agent\/[^/]+\/run$/.test(r.url());

test("an answer edited in one tab survives another tab's save, and Approve posts the edit", async ({ context }) => {
  await seed.add({ number: 7, title: "Add a health check", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(30) });
  await seed.add({ number: 8, title: "Fix the date test", state: "NEEDS_INFO", startedAt: ago(20) });
  const [a, b] = await twoTabs(context);
  await ask(a, "Approve the plan, and answer: the model's answer");
  await expect(card(b, "Answer the run's questions").getByRole("textbox", { name: "Answer" })).toHaveValue(
    "the model's answer",
  );
  await card(b, "Answer the run's questions").getByRole("textbox", { name: "Answer" }).fill("the operator's edit");

  // A decides the other card: its save reaches B, which holds an edit.
  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await expect(card(a, "Plan approved")).toBeVisible();
  await settle(b);
  await expect(card(b, "Answer the run's questions").getByRole("textbox", { name: "Answer" })).toHaveValue(
    "the operator's edit",
  );

  // B's first Approve only catches up with A's decision: the edit stays and nothing is posted yet.
  await card(b, "Answer the run's questions").getByRole("button", { name: "Approve" }).click();
  await expect(card(b, "Plan approved")).toBeVisible();
  await expect(card(b, "Answer the run's questions").getByRole("textbox", { name: "Answer" })).toHaveValue(
    "the operator's edit",
  );
  expect(await seed.issueComments(8)).toEqual([]);

  await card(b, "Answer the run's questions").getByRole("button", { name: "Approve" }).click();
  await expect(card(b, "Answer sent")).toBeVisible();
  await expect(b.getByText("Answered the questions of #8.")).toBeVisible();
  expect(await seed.issueComments(8)).toEqual([expect.stringContaining("the operator's edit")]);
  expect((await seed.issueComments(8)).join()).not.toContain("the model's answer");
});

test("a tab holding an edit cannot overwrite the decision another tab made on the same card", async ({ context }) => {
  const id = await seed.add({ number: 8, title: "Fix the date test", state: "NEEDS_INFO", startedAt: ago(20) });
  const [a, b] = await twoTabs(context);
  await ask(a, "answer: the model's answer");
  await card(b, "Answer the run's questions").getByRole("textbox", { name: "Answer" }).fill("the operator's edit");

  await card(a, "Answer the run's questions").getByRole("button", { name: "Approve" }).click();
  await expect(a.getByText("Answered the questions of #8.")).toBeVisible();
  await settle(b);

  await card(b, "Answer the run's questions").getByRole("button", { name: "Reject" }).click();

  await expect(card(b, "Answer sent")).toBeVisible();
  await expect(b.getByRole("region", { name: "You chose not to answer the run's questions" })).toHaveCount(0);
  await b.reload();
  await expect(card(b, "Answer sent")).toBeVisible();
  await expect(b.getByText("Understood: I left the run as it is.")).toHaveCount(0);
  expect(
    (await (await b.request.get("/api/dashboard/runs")).json()).runs.find((r: { id: string }) => r.id === id).state,
  ).toBe("triage");
});

test("another tab's save during Approve's request does not lose the result, and the model resumes once", async ({
  context,
}) => {
  await seed.add({ number: 7, title: "Add a health check", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(30) });
  await seed.add({ number: 8, title: "Fix the date test", state: "NEEDS_INFO", startedAt: ago(20) });
  const [a, b] = await twoTabs(context);
  await ask(a, "Approve the plan, and answer: use the v2 endpoint");
  await expect(card(b, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  await b.route("**/api/dashboard/runs/*/approve", async (route) => {
    await held;
    await route.continue();
  });
  const runs: Array<string> = [];
  context.on("request", (r) => modelRuns(r) && runs.push(r.url()));

  await card(b, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await expect(card(b, "Approve the plan").getByRole("button", { name: "Reject" })).toBeDisabled();
  // A decides the other card while B's request is on its way.
  await card(a, "Answer the run's questions").getByRole("button", { name: "Approve" }).click();
  await expect(card(a, "Answer sent")).toBeVisible();
  await settle(b);
  // B has not reloaded under its own decision.
  await expect(card(b, "Approve the plan").getByRole("button", { name: "Reject" })).toBeDisabled();
  release();

  await expect(card(b, "Plan approved")).toContainText("The run is now in implement.");
  await expect(card(b, "Answer sent")).toBeVisible();
  await expect(b.getByText("Approved the plan of #7.")).toHaveCount(1);
  await expect(b.getByText("Answered the questions of #8.")).toHaveCount(1);
  await expect(a.getByText("Approved the plan of #7.")).toHaveCount(1);
  expect(runs).toHaveLength(1);

  await b.reload();
  await expect(card(b, "Plan approved")).toBeVisible();
  await expect(card(b, "Answer sent")).toBeVisible();
  await expect(b.locator("[data-pending-action]")).toHaveCount(0);
});

test("a decision that returns after the chat was left starts no model run until the chat is open again", async ({
  context,
}) => {
  await seed.add({ number: 7, title: "Add a health check", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(30) });
  const [a] = await twoTabs(context);
  await ask(a, "Approve the plan");
  await expect(card(a, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  let answered!: () => void;
  const responded = new Promise<void>((r) => {
    answered = r;
  });
  await a.route("**/api/dashboard/runs/*/approve", async (route) => {
    await held;
    await route.continue();
    answered();
  });
  const runs: Array<string> = [];
  context.on("request", (r) => modelRuns(r) && runs.push(r.url()));

  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await a.getByRole("link", { name: "Runs", exact: true }).click();
  await expect(a).toHaveURL(/\/runs$/);
  release();
  await responded;
  await settle(a);
  expect(runs).toEqual([]);

  await a.getByRole("link", { name: "New Chat", exact: true }).click();
  await expect(card(a, "Plan approved")).toContainText("The run is now in implement.");
  await expect(a.getByText("Approved the plan of #7.")).toHaveCount(1);
  expect(runs).toHaveLength(1);
});

/** Holds `page`'s action requests until `release`; `responded` settles once the factory's response is back. */
async function holdActions(page: Page, action: "approve" | "answer") {
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  let answered!: () => void;
  const responded = new Promise<void>((r) => {
    answered = r;
  });
  await page.route(`**/api/dashboard/runs/*/${action}`, async (route) => {
    await held;
    await route.continue().catch(() => undefined);
    answered();
  });
  return { release, responded };
}

const runState = async (page: Page, id: string) =>
  (await (await page.request.get("/api/dashboard/runs")).json()).runs.find((r: { id: string }) => r.id === id).state;

test("a tab behind another tab's decision cannot send over it: it loads the latest, keeps the draft, then sends", async ({
  context,
}) => {
  const id = await seed.add({ number: 8, title: "Fix the date test", state: "NEEDS_INFO", startedAt: ago(20) });
  const [a, b] = await twoTabs(context);
  await ask(a, "answer: the model's answer");
  await card(b, "Answer the run's questions").getByRole("textbox", { name: "Answer" }).fill("the operator's edit");

  // A decides the card B holds an edit of, so B does not load it.
  await card(a, "Answer the run's questions").getByRole("button", { name: "Approve" }).click();
  await expect(a.getByText("Answered the questions of #8.")).toBeVisible();
  await settle(b);

  const message = b.getByRole("textbox", { name: "Message" });
  await message.fill("a later question");
  await message.press("Enter");
  await settle(b);

  // The factory acted: no tab may say otherwise, as shown or as stored.
  await a.reload();
  await expect(card(a, "Answer sent")).toBeVisible();
  await expect(a.getByRole("region", { name: /^Not done/ })).toHaveCount(0);
  expect(await runState(a, id)).toBe("triage");

  await expect(b.getByRole("button", { name: "Send" })).toBeDisabled();
  await expect(message).toHaveValue("a later question");
  await expect(asked(a)).toHaveText(["answer: the model's answer"]);

  await b.getByRole("button", { name: "Load latest" }).click();
  await expect(card(b, "Answer sent")).toBeVisible();
  await expect(message).toHaveValue("a later question");
  await message.press("Enter");
  await expect(asked(b)).toHaveText(["answer: the model's answer", "a later question"]);
  await expect(card(b, "Answer sent")).toBeVisible();
});

test("a message cannot be sent while Approve's request is on its way, and the card shows what the factory did", async ({
  context,
}) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  const [a] = await twoTabs(context);
  await ask(a, "Approve the plan");
  await expect(card(a, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();
  const { release } = await holdActions(a, "approve");

  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await expect(card(a, "Approve the plan").getByRole("button", { name: "Reject" })).toBeDisabled();
  const message = a.getByRole("textbox", { name: "Message" });
  await message.fill("sent during the decision");
  await message.press("Enter");
  await settle(a);
  release();

  await expect(card(a, "Plan approved")).toContainText("The run is now in implement.");
  await expect(a.getByText("Approved the plan of #7.")).toHaveCount(1);
  expect(await runState(a, id)).toBe("implement");
  await expect(message).toHaveValue("sent during the decision");
  await a.reload();
  await expect(card(a, "Plan approved")).toBeVisible();
  await expect(a.getByRole("region", { name: /^Not done/ })).toHaveCount(0);
});

test("a card left during Approve's request and reopened before the response shows it deciding, then what the factory did", async ({
  context,
}) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  const [a] = await twoTabs(context);
  await ask(a, "Approve the plan");
  await expect(card(a, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();
  const { release, responded } = await holdActions(a, "approve");
  const runs: Array<string> = [];
  context.on("request", (r) => modelRuns(r) && runs.push(r.url()));

  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await a.getByRole("link", { name: "Runs", exact: true }).click();
  await expect(a).toHaveURL(/\/runs$/);
  await a.getByRole("link", { name: "New Chat", exact: true }).click();
  const reject = card(a, "Approve the plan").getByRole("button", { name: "Reject" });
  await expect(reject).toBeVisible();
  await expect.soft(reject).toBeDisabled({ timeout: 2000 });
  await expect
    .soft(card(a, "Approve the plan").getByRole("button", { name: "Approve" }))
    .toBeDisabled({ timeout: 2000 });

  release();
  await responded;
  await settle(a);
  // The operator's Reject after the factory answered must not undo what it did.
  if ((await reject.count()) > 0 && (await reject.isEnabled())) await reject.click();

  await expect(card(a, "Plan approved")).toContainText("The run is now in implement.");
  await expect(a.getByRole("region", { name: "You chose not to approve the plan" })).toHaveCount(0);
  await expect(a.getByText("Approved the plan of #7.")).toHaveCount(1);
  expect(runs).toHaveLength(1);
  expect(await runState(a, id)).toBe("implement");
});

test("a message cannot be sent while a returning chat loads over a decision, and the model never hears it cancelled", async ({
  context,
}) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  const [a] = await twoTabs(context);
  await ask(a, "Approve the plan");
  await expect(card(a, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();
  const { release, responded } = await holdActions(a, "approve");
  const sent: Array<string> = [];
  context.on("request", (r) => modelRuns(r) && sent.push(r.postData() ?? ""));

  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await a.getByRole("link", { name: "Runs", exact: true }).click();
  await expect(a).toHaveURL(/\/runs$/);
  // The conversation does not load until the test lets it.
  let loadHistory!: () => void;
  const historyHeld = new Promise<void>((r) => {
    loadHistory = r;
  });
  await a.route("**/api/dashboard/chat/history/*", async (route) => {
    if (route.request().method() === "GET") await historyHeld;
    await route.continue().catch(() => undefined);
  });
  await a.getByRole("link", { name: "New Chat", exact: true }).click();

  // Refused while the request is on its way.
  const message = a.getByRole("textbox", { name: "Message" });
  await message.fill("sent while the chat loads");
  await message.press("Enter");
  await settle(a);
  await expect(message).toHaveValue("sent while the chat loads");
  // Still refused once the factory answered, until the card that takes the answer is back.
  release();
  await responded;
  await settle(a);
  await expect.soft(a.getByRole("button", { name: "Send" })).toBeDisabled();
  await message.press("Enter");
  await settle(a);
  loadHistory();

  await expect(card(a, "Plan approved")).toContainText("The run is now in implement.");
  await expect(a.getByRole("region", { name: /^Not done/ })).toHaveCount(0);
  await expect(a.getByText("Approved the plan of #7.")).toHaveCount(1);
  await expect(message).toHaveValue("sent while the chat loads");
  await expect(asked(a)).toHaveText(["Approve the plan"]);
  expect(sent.join()).not.toContain("cancelled");
  expect(await runState(a, id)).toBe("implement");
  await a.reload();
  await expect(card(a, "Plan approved")).toBeVisible();
  await expect(a.getByRole("region", { name: /^Not done/ })).toHaveCount(0);
});

test("without Web Locks the chat opens and a card still decides, in each tab", async ({ context }) => {
  // Browsers offer Web Locks only on a secure origin: this is the dashboard on plain http.
  await context.addInitScript(() => {
    delete (Navigator.prototype as { locks?: unknown }).locks;
  });
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  const [a, b] = await twoTabs(context);

  await ask(a, "Approve the plan");
  await expect(card(b, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();
  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();

  for (const tab of [a, b]) await expect(card(tab, "Plan approved")).toContainText("The run is now in implement.");
  expect(await runState(a, id)).toBe("implement");
});

test("a card reopened just as Approve's request ends gets its buttons back", async ({ context }) => {
  // A real failure could not be made to land between a returning card's render and its effect.
  // This ends the kept request at that point: the first read of it once the card is in the page
  // (its effect's) finds the request over, as when it just failed.
  await context.addInitScript(() => {
    const armed = window as unknown as { endFlightInEffect?: boolean };
    const get = Map.prototype.get;
    Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
      const value = get.call(this, key) as Record<string, unknown> | undefined;
      if (
        !armed.endFlightInEffect ||
        typeof key !== "string" ||
        !key.startsWith("toolu_") ||
        !value?.flight ||
        !document.querySelector("[data-pending-action]")
      )
        return value;
      armed.endFlightInEffect = false;
      const { flight: _ended, ...rest } = value;
      this.set(key, rest);
      return rest;
    };
  });
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  const [a] = await twoTabs(context);
  await ask(a, "Approve the plan");
  await expect(card(a, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();
  await holdActions(a, "approve");

  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await a.getByRole("link", { name: "Runs", exact: true }).click();
  await expect(a).toHaveURL(/\/runs$/);
  await a.evaluate(() => {
    (window as unknown as { endFlightInEffect?: boolean }).endFlightInEffect = true;
  });
  await a.getByRole("link", { name: "New Chat", exact: true }).click();

  await expect(card(a, "Approve the plan").getByRole("button", { name: "Reject" })).toBeEnabled();
  await expect(card(a, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();
  await expect(card(a, "Approve the plan").getByText("Approving")).toHaveCount(0);
  expect(await runState(a, id)).toBe("AWAIT_PLAN_APPROVAL");
});

test("while one tab's Approve is on its way another tab cannot reject that card, and what the factory did stands", async ({
  context,
}) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  const [a, b] = await twoTabs(context);
  await ask(a, "Approve the plan");
  await expect(card(b, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();
  const { release, responded } = await holdActions(a, "approve");

  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await expect(card(a, "Approve the plan").getByRole("button", { name: "Reject" })).toBeDisabled();
  const rejectB = card(b, "Approve the plan").getByRole("button", { name: "Reject" });
  await expect.soft(rejectB).toBeDisabled({ timeout: 2000 });
  if (await rejectB.isEnabled()) await rejectB.click();
  await settle(b);

  release();
  await responded;
  for (const tab of [a, b]) {
    await expect(card(tab, "Plan approved")).toContainText("The run is now in implement.");
    await tab.reload();
    await expect(card(tab, "Plan approved")).toContainText("The run is now in implement.");
    await expect(tab.getByRole("region", { name: "You chose not to approve the plan" })).toHaveCount(0);
  }
  expect(await runState(a, id)).toBe("implement");
});

test("a Reject whose save lands after another tab's Approve loses to what the factory did, as shown and as stored", async ({
  context,
}) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  const [a, b] = await twoTabs(context);
  await ask(a, "Approve the plan");
  await expect(card(b, "Approve the plan").getByRole("button", { name: "Reject" })).toBeEnabled();
  // B's save is still on its way when A decides, so A has not heard of B's Reject.
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  await b.route("**/api/dashboard/chat/history/*", async (route) => {
    if (route.request().method() === "POST") await held;
    await route.continue().catch(() => undefined);
  });

  await card(b, "Approve the plan").getByRole("button", { name: "Reject" }).click();
  await expect(card(b, "You chose not to approve the plan")).toBeVisible();
  await expect(card(a, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();
  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await expect(card(a, "Plan approved")).toContainText("The run is now in implement.");
  // A's reply and its saves are over: B's old copy is the last thing the backend receives.
  await expect(a.getByText("Approved the plan of #7.")).toBeVisible();
  await expect(a.getByRole("button", { name: "Send" })).toBeVisible();
  await settle(a);
  const staleSave = b.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/chat/history/"));
  release();
  await staleSave;
  await settle(b);

  await expect(card(b, "Plan approved")).toContainText("The run is now in implement.");
  for (const tab of [a, b]) {
    await tab.reload();
    await expect(card(tab, "Plan approved")).toContainText("The run is now in implement.");
    await expect(tab.getByRole("region", { name: "You chose not to approve the plan" })).toHaveCount(0);
  }
  expect(await runState(a, id)).toBe("implement");
});

test("a tab closed during Approve's request gives the card back to the other tabs", async ({ context }) => {
  await seed.add({ number: 7, title: "Add a health check", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(30) });
  const [a, b] = await twoTabs(context);
  await ask(a, "Approve the plan");
  await expect(card(b, "Approve the plan").getByRole("button", { name: "Approve" })).toBeEnabled();
  await holdActions(a, "approve");

  await card(a, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  const rejectB = card(b, "Approve the plan").getByRole("button", { name: "Reject" });
  await expect(rejectB).toBeDisabled();
  await expect(
    card(b, "Approve the plan").getByRole("status").filter({ hasText: "Another tab is deciding this card." }),
  ).toBeVisible();
  await expect(b.getByRole("button", { name: "Send" })).toBeDisabled();

  await a.close();

  await expect(rejectB).toBeEnabled();
  await expect(
    card(b, "Approve the plan").getByRole("status").filter({ hasText: "Another tab is deciding this card." }),
  ).toHaveCount(0);
  await rejectB.click();
  await expect(card(b, "You chose not to approve the plan")).toBeVisible();
});

test("a tab that was running when another tab saved catches up when its run ends, and its next message follows the reply", async ({
  context,
}) => {
  const [a, b] = await twoTabs(context);
  let fail!: () => void;
  const held = new Promise<void>((r) => {
    fail = r;
  });
  await a.route("**/api/dashboard/chat/agent/*/run", async (route) => {
    await held;
    await route.abort();
  });

  await ask(a, "first from A");
  await expect(asked(b)).toHaveText(["first from A"]);
  // A's run is still open when B's message and reply are stored.
  await ask(b, "hello from B");
  await expect(b.getByText(STAND_IN)).toHaveCount(1);
  await settle(a);
  fail();

  await expect(asked(a)).toHaveText(["first from A", "hello from B"]);
  await expect(a.getByText(STAND_IN)).toHaveCount(1);
  await a.unroute("**/api/dashboard/chat/agent/*/run");

  await expect(a.getByRole("button", { name: "Send" })).toBeVisible();
  await ask(a, "next from A");
  await expect(a.getByText(STAND_IN)).toHaveCount(2);
  for (const tab of [a, b]) {
    await tab.reload();
    await expect(asked(tab)).toHaveText(["first from A", "hello from B", "next from A"]);
    await expect(tab.getByText(STAND_IN)).toHaveCount(2);
  }
});
