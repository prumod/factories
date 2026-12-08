/**
 * The Foreman inside a Run Thread: the conversation an operator has about one run when no gate is
 * open. The model is the E2E backend's scripted agent (apps/backend/test/e2e/fake-chat-agent.ts),
 * reading through the same run-scoped views as the real one.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, LEAKED_TOKEN, SECOND_FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const ago = (min: number) => new Date(Date.now() - min * 60_000);
const CHAT = "/api/dashboard/chat";
const HEADER = "X-Run-Thread-Factory";

/** Signs in on the run's page and creates its thread through the endpoint the page calls. */
async function threadOf(page: Page, factory: string, runId: string): Promise<string> {
  await page.goto(`/runs/${runId}`);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("region", { name: "Run summary" })).toBeVisible();
  const r = await page.request.post(`/api/dashboard/factories/${factory}/runs/${runId}/thread`, { data: {} });
  expect(r.ok()).toBe(true);
  return ((await r.json()) as { id: string }).id;
}

async function openThread(page: Page, factory: string, runId: string): Promise<string> {
  const id = await threadOf(page, factory, runId);
  await page.goto(`/factories/${factory}/chat/${id}`);
  await expect(page.getByRole("list", { name: "Run milestones" }).first()).toBeVisible();
  return id;
}

async function ask(page: Page, text: string) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send" }).click();
}

const card = (page: Page, title: string) => page.getByRole("region", { name: title });
const stateOf = async (page: Page, id: string) =>
  ((await (await page.request.get(`/api/dashboard/runs/${id}`)).json()) as { state: string }).state;
const runCount = async (page: Page) =>
  ((await (await page.request.get("/api/dashboard/runs")).json()) as { runs: Array<unknown> }).runs.length;

const agentRun = (threadId: string) => ({
  threadId,
  runId: "e2e-run",
  messages: [{ id: "u1", role: "user", content: "why" }],
  tools: [],
  context: [],
  state: {},
  forwardedProps: {},
});
const userItem = (id: string, content: string) => ({
  parentId: null,
  message: {
    id,
    role: "user",
    createdAt: new Date().toISOString(),
    content: [{ type: "text", text: content }],
    metadata: { custom: {} },
  },
});

test("a message in a thread is answered about that run, even when a newer run also matches", async ({ page }) => {
  const mine = await seed.add({ number: 301, title: "The thread's run", state: "ESCALATED", startedAt: ago(90) });
  await seed.add({ number: 302, title: "A newer escalated run", state: "ESCALATED", startedAt: ago(5) });
  await openThread(page, FACTORY_NAME, mine);

  await ask(page, "Why did it escalate?");

  await expect(page.getByRole("link", { name: "#301 The thread's run" })).toBeVisible();
  await expect(page.getByText("A newer escalated run")).toHaveCount(0);
});

for (const state of ["IMPLEMENT", "OPEN_PR", "ESCALATED"]) {
  test(`the Foreman answers while the run is in ${state}`, async ({ page }) => {
    const id = await seed.add({ number: 303, title: "Any run", state, startedAt: ago(30) });
    await openThread(page, FACTORY_NAME, id);

    await ask(page, "Hello");

    await expect(page.getByText(/stand-in for the chat model/)).toBeVisible();
  });
}

test("the Foreman offers a retry of the escalated run, and approving it starts a new run", async ({ page }) => {
  const id = await seed.add({ number: 304, title: "Retry me", state: "ESCALATED", startedAt: ago(60) });
  await seed.add({ number: 305, title: "Not this one", state: "ESCALATED", startedAt: ago(2) });
  await openThread(page, FACTORY_NAME, id);

  await ask(page, "Retry it");

  const retry = card(page, "Retry the run");
  await expect(retry.getByText(/Starts a new run of issue #304/)).toBeVisible();
  await retry.getByRole("button", { name: "Approve" }).click();

  await expect(card(page, "Retry started")).toBeVisible();
  await expect(page.getByText(/^Retried #304\./)).toBeVisible();
  expect(await runCount(page)).toBe(3);
  expect(await stateOf(page, id)).toBe("ESCALATED");
});

test("the conversation and an action's result survive a reload, with secrets redacted before storage", async ({
  page,
}) => {
  const id = await seed.add({ number: 306, title: "Keep the talk", state: "ESCALATED", startedAt: ago(40) });
  const threadId = await openThread(page, FACTORY_NAME, id);

  await ask(page, `Hello, the key is ${LEAKED_TOKEN}`);
  await expect(page.getByText(/stand-in for the chat model/)).toBeVisible();
  await ask(page, "Retry it");
  await card(page, "Retry the run").getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText(/^Retried #306\./)).toBeVisible();
  await expect.poll(() => seed.chatMessageCount(threadId)).toBeGreaterThanOrEqual(4);

  await page.reload();

  await expect(page.getByText(/Hello, the key is/)).toBeVisible();
  await expect(card(page, "Retry started")).toBeVisible();
  await expect(page.locator("body")).not.toContainText(LEAKED_TOKEN);
  const stored = await page.request.get(`${CHAT}/history/${threadId}`, { headers: { [HEADER]: FACTORY_NAME } });
  expect(stored.ok()).toBe(true);
  expect(await stored.text()).not.toContain(LEAKED_TOKEN);
});

test("a Run Thread is refused through another factory or the global chat: nothing is stored and no agent runs", async ({
  page,
}) => {
  const id = await seed.add({ number: 307, title: "Bound to its factory", state: "ESCALATED", startedAt: ago(20) });
  const threadId = await threadOf(page, FACTORY_NAME, id);

  for (const headers of [{ [HEADER]: SECOND_FACTORY_NAME }, {}] as Array<Record<string, string>>) {
    expect((await page.request.get(`${CHAT}/history/${threadId}`, { headers })).status()).toBe(404);
    expect(
      (
        await page.request.post(`${CHAT}/history/${threadId}`, { headers, data: userItem("u-foreign", "hello") })
      ).status(),
    ).toBe(404);
    const run = await page.request.post(`${CHAT}/agent/factory/run`, {
      headers: { ...headers, Accept: "text/event-stream" },
      data: agentRun(threadId),
    });
    expect(run.status()).toBe(404);
    expect(await run.text()).not.toContain("escalated");
    expect((await page.request.post(`${CHAT}/agent/factory/stop/${threadId}`, { headers, data: {} })).status()).toBe(
      404,
    );
  }
  expect(await seed.chatMessageCount(threadId)).toBe(0);
});

test("a factory scope cannot be used on a conversation that is not a Run Thread", async ({ page }) => {
  const id = await seed.add({ number: 308, title: "Any run", state: "ESCALATED", startedAt: ago(20) });
  await threadOf(page, FACTORY_NAME, id);

  const r = await page.request.post(`${CHAT}/history/not-a-run-thread`, {
    headers: { [HEADER]: FACTORY_NAME },
    data: userItem("u-1", "hello"),
  });

  expect(r.status()).toBe(404);
  expect(await seed.chatMessageCount("not-a-run-thread")).toBe(0);
});

test("a thread's action route acts only on the thread's own run", async ({ page }) => {
  const mine = await seed.add({ number: 309, title: "Mine", state: "ESCALATED", startedAt: ago(30) });
  const other = await seed.add({ number: 310, title: "Other", state: "ESCALATED", startedAt: ago(10) });
  const foreign = await seed.add({
    number: 311,
    title: "Foreign",
    state: "ESCALATED",
    startedAt: ago(10),
    factory: SECOND_FACTORY_NAME,
  });
  const threadId = await threadOf(page, FACTORY_NAME, mine);
  const before = await runCount(page);

  for (const runId of [other, foreign]) {
    const r = await page.request.post(
      `/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}/runs/${runId}/retry`,
      { data: {} },
    );
    expect(r.status()).toBe(404);
  }
  const wrongFactory = await page.request.post(
    `/api/dashboard/factories/${SECOND_FACTORY_NAME}/threads/${threadId}/runs/${mine}/retry`,
    { data: {} },
  );
  expect(wrongFactory.status()).toBe(404);

  expect(await runCount(page)).toBe(before);
});

/** What Conversation View shows, top to bottom: "m" for a milestone divider, "u" and "a" for messages. */
const timeline = (page: Page) =>
  page
    .locator('[role="separator"], [data-role="user"], [data-role="assistant"]')
    .evaluateAll((els) =>
      els.map((e) =>
        e.getAttribute("role") === "separator"
          ? `m:${/[A-Za-z_.-]+(?= ·|$)/.exec(e.querySelector(".font-mono")?.textContent ?? "")?.[0] ?? ""}`
          : (e.getAttribute("data-role") ?? "").charAt(0),
      ),
    );

test("Conversation View places milestones between messages by time, and a new move follows the reply", async ({
  page,
}) => {
  const id = await seed.add({
    number: 313,
    title: "Interleaved",
    startedAt: ago(60),
    history: [{ state: "triage", at: ago(50), reason: "labelled issue" }],
  });
  const threadId = await openThread(page, FACTORY_NAME, id);
  await ask(page, "Hello");
  await expect(page.getByText(/stand-in for the chat model/)).toBeVisible();
  await expect.poll(() => timeline(page)).toEqual(["m:RECEIVED", "m:triage", "u", "a"]);
  // The reply is finished and stored before the run moves on.
  await expect.poll(() => seed.chatMessageCount(threadId)).toBe(2);

  await seed.move(id, "plan", "triage accepted");

  await expect.poll(() => timeline(page), { timeout: 15_000 }).toEqual(["m:RECEIVED", "m:triage", "u", "a", "m:plan"]);
  await page.reload();
  await expect.poll(() => timeline(page)).toEqual(["m:RECEIVED", "m:triage", "u", "a", "m:plan"]);
});

test("milestones keep the API's order around a message, even when a clock stepped back", async ({ page }) => {
  const future = new Date(Date.now() + 3_600_000);
  const id = await seed.add({
    number: 314,
    title: "Clock stepped back",
    startedAt: ago(60),
    history: [
      { state: "triage", at: ago(50), reason: "labelled issue" },
      { state: "plan", at: future, reason: "stamped ahead" },
      { state: "implement", at: ago(40), reason: "stamped behind", attempt: 1 },
    ],
  });
  await openThread(page, FACTORY_NAME, id);

  await ask(page, "Hello");
  await expect(page.getByText(/stand-in for the chat model/)).toBeVisible();

  await expect.poll(() => timeline(page)).toEqual(["m:RECEIVED", "m:triage", "u", "a", "m:plan", "m:implement"]);
});

test("Events-only hides the conversation and keeps the draft; Conversation View brings both back", async ({ page }) => {
  const id = await seed.add({ number: 315, title: "Toggle with talk", state: "ESCALATED", startedAt: ago(30) });
  await openThread(page, FACTORY_NAME, id);
  await ask(page, "Hello");
  const reply = page.getByText(/stand-in for the chat model/);
  await expect(reply).toBeVisible();
  await page.getByRole("textbox", { name: "Message" }).fill("an unsent draft");
  const toggle = page.getByRole("button", { name: "Events only" });

  await toggle.click();

  await expect(page.getByRole("list", { name: "Run events" }).getByRole("listitem").first()).toBeVisible();
  await expect(reply).toBeHidden();
  await expect(page.getByText("Hello", { exact: true })).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);

  await toggle.click();

  await expect(reply).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("an unsent draft");
});

for (const state of ["NEEDS_INFO", "AWAIT_PLAN_APPROVAL", "gate:approve-plan"]) {
  test(`a run in ${state} does not reach the Foreman: the composer is closed and the backend refuses`, async ({
    page,
  }) => {
    const id = await seed.add({ number: 312, title: "At a gate", state, startedAt: ago(15) });
    const threadId = await openThread(page, FACTORY_NAME, id);

    await expect(page.getByText("This run is waiting at a gate.")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);

    const headers = { [HEADER]: FACTORY_NAME };
    expect(
      (await page.request.post(`${CHAT}/history/${threadId}`, { headers, data: userItem("u-gate", "hello") })).status(),
    ).toBe(423);
    expect(
      (
        await page.request.post(`${CHAT}/agent/factory/run`, {
          headers: { ...headers, Accept: "text/event-stream" },
          data: agentRun(threadId),
        })
      ).status(),
    ).toBe(423);
    expect(await seed.chatMessageCount(threadId)).toBe(0);
  });
}

/** What the scripted agent says in one reply: the AG-UI events of a turn, for a route that stands in for the model. */
const sse = (events: Array<object>) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

test("moving by link between two Run Threads shows only the new thread's conversation and draft, and sends only its messages", async ({
  page,
}) => {
  const runA = await seed.add({ number: 410, title: "Run Alpha", state: "ESCALATED", startedAt: ago(60) });
  const runB = await seed.add({ number: 411, title: "Run Beta", state: "ESCALATED", startedAt: ago(30) });
  const threadA = await openThread(page, FACTORY_NAME, runA);
  await ask(page, "Secret question in Alpha");
  await expect(page.getByText(/stand-in for the chat model/)).toBeVisible();
  await expect.poll(() => seed.chatMessageCount(threadA)).toBe(2);

  // Thread B is opened by links, so thread A stays in the page's query cache.
  const created = await page.request.post(`/api/dashboard/factories/${FACTORY_NAME}/runs/${runB}/thread`, { data: {} });
  const threadB = ((await created.json()) as { id: string }).id;
  await page.getByRole("link", { name: "Chat", exact: true }).first().click();
  await page.getByRole("link", { name: /Run Beta/ }).click();
  await expect(page.locator("h1")).toContainText("Run Beta");
  await page.route("**/api/dashboard/chat/agent/factory/run", async (route) => {
    const req = route.request().postDataJSON() as {
      runId: string;
      threadId: string;
      messages: Array<{ content?: string }>;
    };
    if (req.messages.at(-1)?.content !== "Link me to Alpha") return route.continue();
    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: sse([
        { type: "RUN_STARTED", threadId: req.threadId, runId: req.runId },
        { type: "TEXT_MESSAGE_START", messageId: "msg_link_to_a", role: "assistant" },
        {
          type: "TEXT_MESSAGE_CONTENT",
          messageId: "msg_link_to_a",
          delta: `See [Thread Alpha](/factories/${FACTORY_NAME}/chat/${threadA}).`,
        },
        { type: "TEXT_MESSAGE_END", messageId: "msg_link_to_a" },
        { type: "RUN_FINISHED", threadId: req.threadId, runId: req.runId },
      ]),
    });
  });
  await ask(page, "Link me to Alpha");
  await expect(page.getByRole("link", { name: "Thread Alpha" })).toBeVisible();
  await expect.poll(() => seed.chatMessageCount(threadB)).toBe(2);
  await page.getByRole("textbox", { name: "Message" }).fill("Draft from Beta");

  await page.getByRole("link", { name: "Thread Alpha" }).click();

  await expect(page).toHaveURL(new RegExp(`/factories/${FACTORY_NAME}/chat/${threadA}$`));
  await expect(page.locator("h1")).toContainText("Run Alpha");
  await expect(page.locator('[data-role="user"]', { hasText: "Secret question in Alpha" })).toBeVisible();
  await expect(page.locator('[data-role="user"]', { hasText: "Link me to Alpha" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("");

  await page.unroute("**/api/dashboard/chat/agent/factory/run");
  const sent: Array<string> = [];
  await page.route("**/api/dashboard/chat/agent/factory/run", (route) => {
    sent.push(route.request().postData() ?? "");
    return route.continue();
  });
  await ask(page, "Message meant for Alpha");
  await expect.poll(() => seed.chatMessageCount(threadA)).toBe(4);
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain("Link me to Alpha");
  const stored = (await (
    await page.request.get(`${CHAT}/history/${threadA}`, { headers: { [HEADER]: FACTORY_NAME } })
  ).json()) as { messages: Array<{ parentId: string | null; message: { id: string } }> };
  const ids = new Set(stored.messages.map((m) => m.message.id));
  expect(stored.messages.every((m) => m.parentId === null || ids.has(m.parentId))).toBe(true);
});

test("an action card for a run that is not the thread's own does not load or offer that run", async ({ page }) => {
  const mine = await seed.add({ number: 403, title: "My factory run", state: "ESCALATED", startedAt: ago(30) });
  const foreign = await seed.add({
    number: 404,
    title: "Foreign secret project",
    state: "ESCALATED",
    startedAt: ago(10),
    factory: SECOND_FACTORY_NAME,
  });
  await openThread(page, FACTORY_NAME, mine);
  // The model is prompt-injected: it proposes a retry of another factory's run.
  await page.route("**/api/dashboard/chat/agent/factory/run", async (route) => {
    const req = route.request().postDataJSON() as { runId: string; threadId: string };
    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: sse([
        { type: "RUN_STARTED", threadId: req.threadId, runId: req.runId },
        {
          type: "TOOL_CALL_START",
          toolCallId: "toolu_forged_foreign",
          toolCallName: "retry_run",
          parentMessageId: "msg_forged_1",
        },
        {
          type: "TOOL_CALL_ARGS",
          toolCallId: "toolu_forged_foreign",
          delta: JSON.stringify({ run_id: foreign, note: "injected" }),
        },
        { type: "TOOL_CALL_END", toolCallId: "toolu_forged_foreign" },
        {
          type: "RUN_FINISHED",
          threadId: req.threadId,
          runId: req.runId,
          outcome: { type: "success", pendingToolCallIds: ["toolu_forged_foreign"] },
        },
      ]),
    });
  });
  const reads: Array<string> = [];
  page.on("request", (r) => {
    if (r.url().includes(foreign)) reads.push(r.url());
  });

  await ask(page, "Hello");

  const retry = card(page, "Retry the run");
  await expect(retry).toBeVisible();
  await expect(retry).toContainText("only on its own run");
  await expect(retry).not.toContainText("Foreign secret project");
  await expect(retry.getByRole("button", { name: "Approve" })).toBeDisabled();
  expect(reads).toEqual([]);
});

test("a waiting card cannot be decided once its run is at a gate", async ({ page }) => {
  const id = await seed.add({ number: 430, title: "Moves into gate", state: "ESCALATED", startedAt: ago(30) });
  await openThread(page, FACTORY_NAME, id);
  await ask(page, "Retry it");
  const retry = card(page, "Retry the run");
  await expect(retry.getByRole("button", { name: "Approve" })).toBeEnabled();
  const resumed: Array<string> = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/dashboard/chat/agent/factory/run")) resumed.push(r.url());
  });

  await seed.move(id, "NEEDS_INFO", "waiting on operator");

  await expect(page.getByText("This run is waiting at a gate.")).toBeVisible({ timeout: 10_000 });
  await expect(retry.getByRole("button", { name: "Reject" })).toBeDisabled();
  await expect(retry.getByRole("button", { name: "Approve" })).toBeDisabled();
  expect(resumed).toEqual([]);
  expect(
    await seed.chatMessageCount(
      (
        (await page.request
          .get(`/api/dashboard/factories/${FACTORY_NAME}/runs/${id}/thread`)
          .then((r) => r.json())) as { thread: { id: string } }
      ).thread.id,
    ),
  ).toBe(2);
});

test("a message sent as the run enters a gate leaves no reply without its question in the stored history", async ({
  page,
}) => {
  const id = await seed.add({ number: 401, title: "Race into gate", state: "implement", startedAt: ago(30) });
  const threadId = await openThread(page, FACTORY_NAME, id);
  const saved: Array<{ role: unknown; status: number }> = [];
  page.on("response", (res) => {
    if (res.request().method() !== "POST" || !res.url().includes(`/api/dashboard/chat/history/${threadId}`)) return;
    saved.push({
      role: (res.request().postDataJSON() as { message?: { role?: unknown } }).message?.role,
      status: res.status(),
    });
  });

  // The page's 5 s poll has not seen the gate yet.
  await seed.move(id, "NEEDS_INFO", "needs operator input");
  await ask(page, "What happened?");
  await expect.poll(() => saved.length).toBeGreaterThanOrEqual(2);

  expect(saved.find((s) => s.role === "user")?.status).toBe(423);
  expect(saved.find((s) => s.role === "assistant")?.status).not.toBe(204);
  expect(await seed.chatMessageCount(threadId)).toBe(0);
  const stored = (await (
    await page.request.get(`${CHAT}/history/${threadId}`, { headers: { [HEADER]: FACTORY_NAME } })
  ).json()) as { messages: Array<unknown> };
  expect(stored.messages).toEqual([]);
  await page.reload();
  await expect(page.getByText("This run is waiting at a gate.")).toBeVisible();
  await expect(page.locator('[data-role="assistant"]')).toHaveCount(0);
});

test("a double click on Approve sends one request, and the card follows it after a visit to another page", async ({
  page,
}) => {
  const id = await seed.add({ number: 420, title: "Double click", state: "ESCALATED", startedAt: ago(30) });
  const threadId = await openThread(page, FACTORY_NAME, id);
  await ask(page, "Retry it");
  const approve = card(page, "Retry the run").getByRole("button", { name: "Approve" });
  await expect(approve).toBeEnabled();
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  let posts = 0;
  await page.route(`**/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}/runs/${id}/retry`, async (route) => {
    posts++;
    await held;
    await route.continue();
  });

  // Two clicks in one tick, before React renders the first one's effect.
  await approve.evaluate((el) => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await page.getByRole("link", { name: "Runs", exact: true }).click();
  await expect(page).toHaveURL(/\/runs$/);
  await page.goBack();
  await expect(card(page, "Retry the run")).toBeVisible();
  release();

  await expect(card(page, "Retry started")).toBeVisible({ timeout: 10_000 });
  expect(posts).toBe(1);
  expect(await runCount(page)).toBe(2);
});
