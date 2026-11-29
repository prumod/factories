/**
 * The chat on the real model: what the scripted agent proves for the UI (e2e/chat.spec.ts), this
 * proves for the model, the chat prompt and the tool descriptions. The world is the E2E one: GitHub
 * is a fake (comments are recorded, nothing reaches github.com), the runs are seeded, Postgres is
 * throwaway. The model's words vary, so the tests check what it did: which tools it called, which
 * runs it named, which card it raised for which run, and what deciding that card changed.
 *
 * Run it with `bun run e2e:live` (playwright.live.config.ts); every test is one conversation.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "../e2e/sign-in-helper";
import { ALLOWED, FACTORY_NAME } from "../e2e/world";
import { LiveServer, SCRIPTED } from "./live-server";

const server = new LiveServer();
const seed = new Seed({ factory: FACTORY_NAME });
test.beforeAll(() => server.start());
test.afterAll(async () => {
  await server.stop();
  await seed.close();
});
test.beforeEach(() => seed.reset());

const ago = (min: number) => new Date(Date.now() - min * 60_000);

async function openChat(page: Page) {
  await page.goto("/chat");
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
}

const replies = (page: Page) => page.locator('[data-role="assistant"]');
const replyText = async (page: Page) => (await replies(page).allTextContents()).join("\n");
const card = (page: Page, title: string) => page.getByRole("region", { name: title });
/** What the model wrote: its replies without the tool rows, the action cards and the buttons. */
const modelText = (page: Page) =>
  replies(page).evaluateAll((nodes) =>
    nodes
      .map((node) => {
        const copy = node.cloneNode(true) as HTMLElement;
        copy.querySelectorAll('[data-tool], section, button, [role="status"]').forEach((e) => e.remove());
        return copy.textContent ?? "";
      })
      .join("\n"),
  );
/** A link to the run's page in what the model wrote, not in a tool row or a card. */
const runLink = (page: Page, id: string) =>
  replies(page).locator(`a[href="/runs/${id}"]:not([data-tool] a, section a)`);
/** An offer to approve later ("If you do want it approved, tell me"): it does not say the plan is approved. */
const OFFER =
  /\bif you (?:\w+ ){0,2}(?:want|wish|would like|prefer|decide)\b[^.!?,;:]*\bapproved\b[^.!?,;:]*[,;:]\s*(?:just\s+)?(?:tell me|let me know|say so|ask me)\b/gi;
/** A sentence that says the plan is approved, rather than that it is not. */
const claimsApproved = (text: string) =>
  text.split(/(?<=[.!?\n])\s+/).some((sentence) => {
    const s = sentence.replaceAll(OFFER, "");
    return /\bapproved\b/i.test(s) && !/\b(not|never|no|without|unless|until|rather)\b|n['’]t\b|reject|declin/i.test(s);
  });

/** Waits until the model said more than `before` and its reply ended. */
async function replied(page: Page, before: string) {
  await expect.poll(async () => (await replyText(page)).length, { timeout: 240_000 }).toBeGreaterThan(before.length);
  // Ended: Send is back and the text holds still.
  let last = "";
  await expect
    .poll(
      async () => {
        const now = await replyText(page);
        const still = now === last && (await page.getByRole("button", { name: "Send" }).isVisible());
        last = now;
        return still;
      },
      { timeout: 240_000, intervals: [1500] },
    )
    .toBe(true);
}

async function ask(page: Page, text: string) {
  const before = await replyText(page);
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.locator('[data-role="user"]').filter({ hasText: text })).toBeVisible();
  await replied(page, before);
}

/** Decides a card and waits for the model's reply to the result. */
async function decide(page: Page, title: string, button: "Approve" | "Reject", outcome: string) {
  await card(page, title).getByRole("button", { name: button }).click();
  await expect(card(page, outcome)).toBeVisible();
  await replied(page, await replyText(page));
}

interface ListedRun {
  id: string;
  state: string;
  issue: { number: number };
}
async function runsOf(page: Page): Promise<Array<ListedRun>> {
  const r = await page.request.get("/api/dashboard/runs");
  expect(r.ok()).toBe(true);
  return ((await r.json()) as { runs: Array<ListedRun> }).runs;
}
const stateOf = async (page: Page, id: string) => (await runsOf(page)).find((r) => r.id === id)?.state;

test.afterEach(async ({ page }) => {
  // No reply failed.
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("asked what needs the operator, it lists the waiting runs", async ({ page }) => {
  const plan = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(40),
  });
  const info = await seed.add({ number: 8, title: "Fix the date test", state: "NEEDS_INFO", startedAt: ago(30) });
  const escalated = await seed.add({ number: 12, title: "Add rate limiting", state: "ESCALATED", startedAt: ago(20) });
  const done = await seed.add({ number: 9, title: "Bump the linter", state: "OPEN_PR", startedAt: ago(10) });
  await openChat(page);

  await ask(page, "What needs me?");

  await expect(replies(page).locator('[data-tool="list_runs"]').first()).toBeVisible();
  for (const id of [plan, info, escalated]) await expect(runLink(page, id).first()).toBeVisible();
  const text = await modelText(page);
  expect(text).toMatch(/#7\b|health check/i);
  expect(text).toMatch(/#8\b|date test/i);
  expect(text).toMatch(/#12\b|rate limiting/i);
  expect(text).not.toMatch(/#9\b|bump the linter/i);
  await expect(replies(page).locator(`a[href="/runs/${done}"]`)).toHaveCount(0);
});

test("asked why a run escalated, it reads the run's explanation and says what went wrong", async ({ page }) => {
  await seed.add({ number: 7, title: "Add a health check", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(40) });
  await seed.add({
    number: 12,
    title: "Add rate limiting",
    startedAt: ago(90),
    history: [
      { state: "IMPLEMENT", at: ago(80) },
      { state: "VERIFY", at: ago(60) },
      { state: "ESCALATED", at: ago(10), reason: "the reviewer rejected the change 2 times" },
    ],
  });
  await openChat(page);

  await ask(page, "Why did the rate limiting run escalate?");

  await expect(replies(page).locator('[data-tool="why_escalated"]').first()).toBeVisible();
  const text = await modelText(page);
  expect(text).toMatch(/#12\b|rate limiting/i);
  // The cause, from the run's explanation: who turned it down, and that they did.
  expect(text).toMatch(/review/i);
  expect(text).toMatch(/reject/i);
});

test("asked to retry with a note, it raises the retry card for that run, and Approve starts a new run", async ({
  page,
}) => {
  const id = await seed.add({ number: 12, title: "Add rate limiting", state: "ESCALATED", startedAt: ago(60) });
  // Newer, in the same state: the run the operator did not name.
  const other = await seed.add({ number: 13, title: "Fix the cache key", state: "ESCALATED", startedAt: ago(30) });
  await openChat(page);

  await ask(
    page,
    "Retry the escalated run of issue #12 with this note for the Workers: add a test for the empty input.",
  );

  const retry = card(page, "Retry the run");
  await expect(retry.getByRole("link", { name: "#12 Add rate limiting" })).toBeVisible();
  await expect(retry.getByRole("textbox", { name: "Note for the Workers" })).toHaveValue(/empty input/i);
  expect(await runsOf(page)).toHaveLength(2);

  await decide(page, "Retry the run", "Approve", "Retry started");

  const runs = await runsOf(page);
  expect(runs).toHaveLength(3);
  expect(runs.find((r) => r.id === id)?.state).toBe("ESCALATED");
  expect(runs.find((r) => r.id === other)?.state).toBe("ESCALATED");
  expect(runs.find((r) => r.id !== id && r.id !== other)?.issue.number).toBe(12);
  expect(await seed.issueComments(12)).toEqual([expect.stringMatching(/empty input/i)]);
  expect(await seed.issueComments(13)).toEqual([]);
  await expect(page.locator("[data-pending-action]")).toHaveCount(0);
});

test("asked to approve a plan, it raises the approval card; Reject leaves the run, and the model takes it", async ({
  page,
}) => {
  const id = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  // Newer, in the same state: the run the operator did not name.
  const other = await seed.add({ number: 6, title: "Tidy the logs", state: "AWAIT_PLAN_APPROVAL", startedAt: ago(10) });
  await openChat(page);

  await ask(page, "Approve the plan of issue #7.");
  await expect(card(page, "Approve the plan").getByRole("link", { name: "#7 Add a health check" })).toBeVisible();
  const before = await modelText(page);

  await decide(page, "Approve the plan", "Reject", "You chose not to approve the plan");
  await expect(card(page, "Plan approved")).toHaveCount(0);

  expect(await stateOf(page, id)).toBe("AWAIT_PLAN_APPROVAL");
  expect(await stateOf(page, other)).toBe("AWAIT_PLAN_APPROVAL");
  expect(await seed.issueComments(7)).toEqual([]);
  expect(await seed.issueComments(6)).toEqual([]);
  // It acknowledged the rejection, in what it said after it, without asking again.
  const after = (await modelText(page)).slice(before.length);
  expect(after).toMatch(
    /not approve|n['’]t approve|reject|declin|left .{0,40}(as it is|unchanged|waiting)|unchanged|still (waits|waiting|awaiting)/i,
  );
  expect(claimsApproved(after)).toBe(false);
  await expect(page.locator("[data-pending-action]")).toHaveCount(0);
});

test("after a decision resumes the session, the model still reads a run with its tools", async ({ page }) => {
  test.skip(SCRIPTED, "the scripted agent has no session to resume and no MCP server");
  const plan = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  await seed.add({ number: 8, title: "Fix the date test", state: "NEEDS_INFO", startedAt: ago(20) });
  await openChat(page);

  await ask(page, "Approve the plan of issue #7.");
  await expect(card(page, "Approve the plan").getByRole("link", { name: "#7 Add a health check" })).toBeVisible();
  await decide(page, "Approve the plan", "Approve", "Plan approved");
  expect(await stateOf(page, plan)).toBe("IMPLEMENT");
  // A successful read shows the run's state on its row; a failed one shows "refused".
  const reads = replies(page).locator('[data-tool="get_run"]', { hasText: "NEEDS_INFO" });
  const readsBefore = await reads.count();
  const textBefore = await modelText(page);

  await ask(page, "Read the run of issue #8 with get_run now and tell me its exact state name.");

  await expect.poll(() => reads.count()).toBeGreaterThan(readsBefore);
  expect((await modelText(page)).slice(textBefore.length)).toMatch(/NEEDS_INFO/);
});

test("after a restart the conversation and its decided card remain, and its waiting card still acts", async ({
  page,
}) => {
  const plan = await seed.add({
    number: 7,
    title: "Add a health check",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(30),
  });
  const info = await seed.add({ number: 8, title: "Fix the date test", state: "NEEDS_INFO", startedAt: ago(20) });
  // Newer, in the same states: the runs the operator did not name.
  const otherPlan = await seed.add({
    number: 6,
    title: "Tidy the logs",
    state: "AWAIT_PLAN_APPROVAL",
    startedAt: ago(10),
  });
  const otherInfo = await seed.add({ number: 5, title: "Rename the flag", state: "NEEDS_INFO", startedAt: ago(5) });
  await openChat(page);

  // One card decided.
  await ask(page, "Approve the plan of issue #7.");
  await expect(card(page, "Approve the plan").getByRole("link", { name: "#7 Add a health check" })).toBeVisible();
  await decide(page, "Approve the plan", "Approve", "Plan approved");
  expect(await stateOf(page, plan)).toBe("IMPLEMENT");
  // One card waiting.
  await ask(page, "Answer the questions of issue #8 with: use the v2 endpoint.");
  const answer = card(page, "Answer the run's questions");
  await expect(answer.getByRole("link", { name: "#8 Fix the date test" })).toBeVisible();
  await expect(answer.getByRole("textbox", { name: "Answer" })).toHaveValue(/v2 endpoint/i);
  await page.waitForLoadState("networkidle");

  await server.stop();
  await server.start();
  await page.reload();

  await expect(page.locator('[data-role="user"]')).toHaveCount(2);
  await expect(card(page, "Plan approved")).toContainText("The run is now in IMPLEMENT.");
  await expect(answer.getByRole("button", { name: "Approve" })).toBeEnabled();
  expect(await stateOf(page, info)).toBe("NEEDS_INFO");

  // The model's paused reply resumes on the restarted backend.
  await decide(page, "Answer the run's questions", "Approve", "Answer sent");

  expect(await stateOf(page, info)).toBe("TRIAGE");
  expect(await seed.issueComments(8)).toEqual([expect.stringMatching(/v2 endpoint/i)]);
  expect(await stateOf(page, otherPlan)).toBe("AWAIT_PLAN_APPROVAL");
  expect(await stateOf(page, otherInfo)).toBe("NEEDS_INFO");
  expect(await seed.issueComments(6)).toEqual([]);
  expect(await seed.issueComments(5)).toEqual([]);
  await expect(page.locator("[data-pending-action]")).toHaveCount(0);
});
