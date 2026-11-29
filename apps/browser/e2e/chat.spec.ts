/**
 * The chat from the operator's seat: asking about runs, and answering, approving or retrying one
 * from an approval card. The chat's model is the E2E backend's scripted agent
 * (apps/backend/test/e2e/fake-chat-agent.ts), so the replies are known. What the factory did shows
 * in the run's state (the dashboard API, as the Runs screens read it) and in the effects it recorded.
 * Edge cases of the cards: chat-approvals.spec.ts.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { RESUME_FAILS } from "../../backend/dist/test/e2e/fake-chat-agent.js";
import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, SECOND_FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const ago = (min: number) => new Date(Date.now() - min * 60_000);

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

interface ListedRun {
  id: string;
  state: string;
  issue: { number: number };
}
/** The runs as the Runs screen lists them. */
async function runsOf(page: Page): Promise<Array<ListedRun>> {
  const r = await page.request.get("/api/dashboard/runs");
  expect(r.ok()).toBe(true);
  return ((await r.json()) as { runs: Array<ListedRun> }).runs;
}
const stateOf = async (page: Page, id: string) => (await runsOf(page)).find((r) => r.id === id)?.state;

test("asking what needs me lists the waiting runs, with a link to each run's page", async ({ page }) => {
  const plan = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  const info = await seed.add({ number: 8, title: "Fix the date test", state: "NEEDS_INFO", startedAt: ago(20) });
  await seed.add({ number: 9, title: "Bump the linter", state: "OPEN_PR", startedAt: ago(10) });
  await openChat(page);

  await ask(page, "What needs me?");

  await expect(page.getByText("2 runs need you:")).toBeVisible();
  const reply = page.locator('[data-role="assistant"]');
  // The read tool's row says what the model looked up.
  await expect(reply.getByRole("button", { name: /runs/i }).first()).toBeVisible();
  await expect(reply.getByRole("link", { name: "#7 Add a health check" }).first()).toHaveAttribute(
    "href",
    `/runs/${plan}`,
  );
  await expect(reply.getByRole("link", { name: "#8 Fix the date test" }).first()).toHaveAttribute(
    "href",
    `/runs/${info}`,
  );
  await expect(reply.getByRole("link", { name: /Bump the linter/ })).toHaveCount(0);
  await expect(reply.getByText("waits in AWAIT_PLAN_APPROVAL: approve or request-changes it.")).toBeVisible();

  // The row says what the operator could do, each action as a word of its own.
  await reply.getByRole("button", { name: /runs/i }).first().click();
  const row = reply.getByRole("listitem").filter({ hasText: "Add a health check" }).first();
  await expect(row).toContainText("to approve or request-changes");
  await expect(row).not.toContainText("approverequest-changes");

  // The link opens the run.
  await reply.getByRole("link", { name: "#7 Add a health check" }).last().click();
  await expect(page).toHaveURL(`/runs/${plan}`);
});

test("the runs a read tool found name their factory, for every factory's runs", async ({ page }) => {
  await seed.add({ number: 7, title: "Add a health check", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(30) });
  await seed.add({
    number: 8,
    title: "Rename the CLI flag",
    factory: SECOND_FACTORY_NAME,
    state: "NEEDS_INFO",
    startedAt: ago(20),
  });
  await openChat(page);

  await ask(page, "What needs me?");

  await expect(page.getByText("2 runs need you:")).toBeVisible();
  const found = page.locator('[data-role="assistant"] [data-tool="list_runs"]');
  await found.getByRole("button").click();
  await expect(found.getByRole("listitem").filter({ hasText: "Add a health check" })).toContainText(FACTORY_NAME);
  await expect(found.getByRole("listitem").filter({ hasText: "Rename the CLI flag" })).toContainText(
    SECOND_FACTORY_NAME,
  );
});

test("asking why a run escalated explains it from the run's history", async ({ page }) => {
  const id = await seed.add({
    number: 12,
    title: "Add rate limiting",
    startedAt: ago(90),
    history: [
      { state: "implement", at: ago(80) },
      { state: "verify", at: ago(60) },
      { state: "ESCALATED", at: ago(10), reason: "the reviewer rejected the change 2 times" },
    ],
  });
  await openChat(page);

  await ask(page, "Why did the rate limiting run escalate?");

  const reply = page.locator('[data-role="assistant"]');
  await expect(reply.getByText("escalated in verify")).toBeVisible();
  await expect(reply.getByText("the reviewer rejected the change 2 times").first()).toBeVisible();
  await expect(reply.getByRole("link", { name: "#12 Add rate limiting" }).first()).toHaveAttribute(
    "href",
    `/runs/${id}`,
  );
});

test("answering: the card shows the effect, Approve resumes the run, records the answer and the reply follows", async ({
  page,
}) => {
  const id = await seed.add({ number: 8, title: "Fix the date test", state: "NEEDS_INFO", startedAt: ago(20) });
  await openChat(page);

  await ask(page, "Answer: use the v2 endpoint");

  const answer = card(page, "Answer the run's questions");
  await expect(answer.getByRole("link", { name: "#8 Fix the date test" })).toBeVisible();
  await expect(answer.getByText(/goes back to the Stage that asked, with your answer/)).toBeVisible();
  await expect(answer.getByText("Nothing changes until you approve.")).toBeVisible();
  await expect(answer.getByRole("textbox", { name: "Answer" })).toHaveValue("use the v2 endpoint");
  // Nothing happened yet.
  expect(await stateOf(page, id)).toBe("NEEDS_INFO");

  await answer.getByRole("button", { name: "Approve" }).click();

  await expect(card(page, "Answer sent")).toContainText("The run is now in triage.");
  await expect(page.getByText("Answered the questions of #8. It is now in triage.")).toBeVisible();
  expect(await stateOf(page, id)).toBe("triage");
  // The answer is on the issue too, as GitHub's record; the card has no warning that posting failed.
  await expect(card(page, "Answer sent").getByRole("status")).toHaveCount(0);
  expect(await seed.issueComments(8)).toEqual([expect.stringContaining("use the v2 endpoint")]);
});

test("approving: Approve moves the plan's run to IMPLEMENT and the reply follows", async ({ page }) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  await openChat(page);

  await ask(page, "Approve the plan");

  const approval = card(page, "Approve the plan");
  await expect(approval.getByRole("link", { name: "#7 Add a health check" })).toBeVisible();
  await expect(approval.getByText(/The run moves on to the Stage its plan routed to/)).toBeVisible();
  expect(await stateOf(page, id)).toBe("AWAIT_PLAN_APPROVAL");

  await approval.getByRole("button", { name: "Approve" }).click();

  await expect(card(page, "Plan approved")).toContainText("The run is now in implement.");
  await expect(page.getByText("Approved the plan of #7. It is now in implement.")).toBeVisible();
  expect(await stateOf(page, id)).toBe("implement");
});

test("retrying with a note starts a new run of the issue and keeps the old one as it ended", async ({ page }) => {
  const id = await seed.add({ number: 12, title: "Add rate limiting", state: "ESCALATED", startedAt: ago(60) });
  await openChat(page);

  await ask(page, "Retry it");

  const retry = card(page, "Retry the run");
  await expect(retry.getByText(/Starts a new run of issue #12/)).toBeVisible();
  await expect(retry.getByRole("textbox", { name: "Note for the Workers" })).toHaveValue(
    "The reviewer wants a test for the empty input.",
  );
  expect(await runsOf(page)).toHaveLength(1);

  await retry.getByRole("button", { name: "Approve" }).click();

  await expect(card(page, "Retry started")).toBeVisible();
  await expect(page.getByText(/^Retried #12\./)).toBeVisible();
  const runs = await runsOf(page);
  expect(runs).toHaveLength(2);
  expect(runs.find((r) => r.id === id)?.state).toBe("ESCALATED");
  const fresh = runs.find((r) => r.id !== id)!;
  expect(fresh.issue.number).toBe(12);
  // The note is on the issue too.
  expect(await seed.issueComments(12)).toEqual([
    expect.stringContaining("The reviewer wants a test for the empty input."),
  ]);
  // The card links to the new run.
  await expect(card(page, "Retry started").getByRole("link", { name: "Open the run" })).toHaveAttribute(
    "href",
    `/runs/${fresh.id}`,
  );
});

test("rejecting leaves the run as it is, and the reply acknowledges it", async ({ page }) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  await openChat(page);
  await ask(page, "Approve the plan");

  await card(page, "Approve the plan").getByRole("button", { name: "Reject" }).click();

  await expect(card(page, "You chose not to approve the plan")).toContainText("Nothing changed.");
  await expect(page.getByText("Understood: I left the run as it is.")).toBeVisible();
  expect(await stateOf(page, id)).toBe("AWAIT_PLAN_APPROVAL");
  expect(await seed.issueComments(7)).toEqual([]);
});

test("a refusal is shown in the card and the run is unchanged", async ({ page }) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  await openChat(page);
  await ask(page, "Approve the plan");
  const approval = card(page, "Approve the plan");
  await expect(approval).toBeVisible();
  // The run moves on while the card waits: the factory takes the approval only in AWAIT_PLAN_APPROVAL.
  await seed.move(id, "implement");

  await approval.getByRole("button", { name: "Approve" }).click();

  const refused = card(page, "The factory refused to approve the plan");
  await expect(refused).toBeVisible();
  await expect(refused).toContainText("implement");
  await expect(page.getByText(/^The factory refused: /)).toBeVisible();
  expect(await stateOf(page, id)).toBe("implement");
});

test("Stop ends a streaming reply, and the next message works", async ({ page }) => {
  await openChat(page);

  await ask(page, "A long answer, please");
  await expect(page.getByText("Line 2 of a long answer")).toBeVisible();
  // The browser tells the server to stop: the fake agent also stops when the stream closes, so only the request shows it.
  const stop = page.waitForRequest(
    (r) =>
      r.method() === "POST" && /\/api\/dashboard\/chat\/agent\/[^/]+\/stop\/[^/]+$/.test(new URL(r.url()).pathname),
  );
  await page.getByRole("button", { name: "Stop" }).click();
  await stop;

  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  const seen = await page.getByText(/^Line \d+ of a long answer/).count();
  await page.waitForTimeout(500);
  expect(await page.getByText(/^Line \d+ of a long answer/).count()).toBe(seen);

  await ask(page, "hello");
  await expect(page.getByText("I am the E2E suite's stand-in for the chat model.")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a reply that cannot resume after an approval shows the error, and the next message works", async ({ page }) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  await openChat(page);
  await ask(page, "Approve the plan (resume fails)");

  await card(page, "Approve the plan").getByRole("button", { name: "Approve" }).click();

  // The action ran: the card shows its outcome, and the model's resumed reply failed.
  await expect(card(page, "Plan approved")).toContainText("The run is now in implement.");
  expect(await stateOf(page, id)).toBe("implement");
  await expect(page.getByRole("alert").filter({ hasText: RESUME_FAILS })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();

  await ask(page, "hello");
  const last = page.locator('[data-role="assistant"]').last();
  await expect(last.getByText("I am the E2E suite's stand-in for the chat model.")).toBeVisible();
  await expect(last.getByRole("alert")).toHaveCount(0);
  // The decided card stays decided: nothing waits on the operator, after a reload too.
  await expect(page.locator("[data-pending-action]")).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  await page.reload();
  await expect(card(page, "Plan approved")).toContainText("The run is now in implement.");
  await expect(page.getByText("I am the E2E suite's stand-in for the chat model.")).toBeVisible();
  await expect(page.locator("[data-pending-action]")).toHaveCount(0);
});

test("after a reload the conversation is still there, with the decided approval card", async ({ page }) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  await openChat(page);
  await ask(page, "Approve the plan");
  await card(page, "Approve the plan").getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("Approved the plan of #7. It is now in implement.")).toBeVisible();
  await page.waitForLoadState("networkidle");

  await page.reload();

  await expect(page.getByText("Approve the plan", { exact: true }).first()).toBeVisible();
  await expect(card(page, "Plan approved")).toContainText("The run is now in implement.");
  await expect(page.getByText("Approved the plan of #7. It is now in implement.")).toBeVisible();
  await expect(page.locator("[data-pending-action]")).toHaveCount(0);
  expect(await stateOf(page, id)).toBe("implement");
});

test("a reply with a code block shows formatted code, a list and a table", async ({ page }) => {
  await openChat(page);

  await ask(page, "Show me markdown");

  const reply = page.locator('[data-role="assistant"]');
  await expect(reply.getByRole("heading", { name: "Runs this week" })).toBeVisible();
  await expect(reply.getByRole("listitem")).toHaveCount(3);
  await expect(reply.getByRole("table")).toBeVisible();
  await expect(reply.getByRole("cell", { name: "OPEN_PR" }).first()).toBeVisible();
  const code = reply.locator("pre code").first();
  await expect(code).toContainText("export async function withRetry");
  // Highlighted by the syntax highlighter, not left as plain text: the code holds styled tokens.
  await expect(code.locator("span[style], span[class]").first()).toBeVisible();
  // The fences are not shown as text.
  await expect(reply.getByText("```")).toHaveCount(0);
});
