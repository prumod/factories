/**
 * Answering a Worker's Question (AWAIT_ANSWER, spec #178 ticket #189) from its Run Thread: the thread shows the redacted
 * Question with one button per choice and a free-text box, an answer returns the run to the asking Stage, a stale answer
 * is refused, and a run that escalated at a Stage's Rework limit after an answer shows why. Real backend, real Postgres,
 * the compiled dashboard. The suite owns the runs' state (seed.ts): the engine never runs their steps, so the Worker's
 * route-back after an answer is seeded; the engine's own round trip is tested in question-waits.test.ts.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, LEAKED_TOKEN, workerBaseUrl, workerDatabaseUrl } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });
test.use({ timezoneId: "UTC", locale: "en-US" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const MIN = 60_000;
const START = new Date("2026-03-04T09:00:00Z");
const after = (ms: number) => new Date(START.getTime() + ms);

const question = (choices?: Array<string>) => ({
  skill: "question",
  prompt: `Which API version should the change target? The old key was ${LEAKED_TOKEN}.`,
  ...(choices ? { choices } : {}),
});

/** A run whose triage Worker asked a Question and waits in AWAIT_ANSWER. */
const questionRun = (number: number, title: string, choices?: Array<string>) => ({
  number,
  title,
  startedAt: START,
  history: [
    {
      state: "triage",
      at: after(1 * MIN),
      reason: "picked from the queue",
      tries: [
        {
          status: "succeeded" as const,
          startedAt: after(1 * MIN),
          finishedAt: after(2 * MIN),
          outcome: question(choices),
        },
      ],
    },
    { state: "AWAIT_ANSWER", at: after(3 * MIN), reason: "triage asked: Which API version should the change target?" },
  ],
});

/** Signs in and opens the thread the engine opened for the run; returns the thread's id. */
async function openThread(page: Page, runId: string): Promise<string> {
  await page.goto("/runs");
  await signInOnGitHub(page, ALLOWED.login);
  let id = "";
  await expect
    .poll(
      async () => {
        id = await page.evaluate(
          async ({ factory, runId }) =>
            (
              (await (await fetch(`/api/dashboard/factories/${factory}/runs/${runId}/thread`)).json()) as {
                thread: { id: string } | null;
              }
            ).thread?.id ?? "",
          { factory: FACTORY_NAME, runId },
        );
        return id;
      },
      { timeout: 30_000, message: "the run's thread was never created" },
    )
    .not.toBe("");
  await page.goto(`/factories/${FACTORY_NAME}/threads/${id}`);
  return id;
}

const milestones = (page: Page) => page.getByRole("list", { name: "Run milestones" }).getByRole("listitem");
const prompt = (page: Page) => page.getByRole("region", { name: "Prompt" });
const answerBox = (page: Page) => page.getByRole("region", { name: "Answer the question" });
const stateOf = async (page: Page, id: string) =>
  ((await (await page.request.get(`/api/dashboard/runs/${id}`)).json()) as { state: string }).state;
const seqOf = async (page: Page, id: string) =>
  ((await (await page.request.get(`/api/dashboard/runs/${id}`)).json()) as { stateSeq: number }).stateSeq;
const actionUrl = (threadId: string, runId: string) =>
  `/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}/runs/${runId}/answer`;

test("a Question with choices shows its redacted prompt and a button per choice; choosing one answers it and the run returns to the asking Stage", async ({
  page,
}) => {
  const id = await seed.add(questionRun(601, "Pick a version", ["v1", "v2"]));
  await openThread(page, id);
  await expect(prompt(page)).toContainText("A question for you");
  await expect(prompt(page)).toContainText("Which API version should the change target? The old key was [REDACTED].");
  const box = answerBox(page);
  await expect(box.getByRole("button", { name: "v1" })).toBeEnabled();
  await expect(box.getByRole("button", { name: "Send answer" })).toBeDisabled(); // nothing typed yet

  await box.getByRole("button", { name: "v2" }).click();

  await expect(milestones(page).last()).toHaveText(/AWAIT_ANSWER → triage.*the operator answered: v2/, {
    timeout: 15_000,
  });
  await expect(answerBox(page)).toHaveCount(0);
  expect(await stateOf(page, id)).toBe("triage");
  await expect(page.locator("body")).not.toContainText(LEAKED_TOKEN);
});

test("a free-text answer is sent redacted, and the run returns to the asking Stage", async ({ page }) => {
  const id = await seed.add(questionRun(602, "Free text"));
  await openThread(page, id);
  const box = answerBox(page);
  await expect(box.getByRole("button")).toHaveText(["Send answer"]); // no choices: free text only

  await box.getByRole("textbox", { name: "Reply" }).fill(`Use v2, and keep the v1 route working with ${LEAKED_TOKEN}`);
  await box.getByRole("button", { name: "Send answer" }).click();

  await expect(milestones(page).last()).toHaveText(
    /AWAIT_ANSWER → triage.*the operator answered: Use v2, and keep the v1 route working with \[REDACTED\]/,
    { timeout: 15_000 },
  );
  expect(await stateOf(page, id)).toBe("triage");
  await page.reload();
  await expect(milestones(page).last()).toHaveText(/AWAIT_ANSWER → triage/);
  await expect(answerBox(page)).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(LEAKED_TOKEN);
});

test("a double click on Send answer posts one answer and closes the Question", async ({ page }) => {
  const id = await seed.add(questionRun(605, "Double submit"));
  const threadId = await openThread(page, id);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let posts = 0;
  await page.route(`**${actionUrl(threadId, id)}`, async (route) => {
    posts++;
    await held;
    await route.continue();
  });
  const reply = answerBox(page);
  await reply.getByRole("textbox", { name: "Reply" }).fill("Use v2");
  const send = reply.getByRole("button", { name: "Send answer" });

  try {
    await send.evaluate((button) => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await expect(send).toBeDisabled();
  } finally {
    release();
  }

  const answers = milestones(page).filter({ hasText: /AWAIT_ANSWER → triage.*the operator answered: Use v2/ });
  await expect(answers).toHaveCount(1, { timeout: 15_000 });
  await expect(reply).toHaveCount(0);
  expect(posts).toBe(1);
});

test("an answer from a tab that saw an older stateSeq is refused and the run keeps waiting", async ({ page }) => {
  const id = await seed.add(questionRun(603, "Stale answer", ["v1", "v2"]));
  const threadId = await openThread(page, id);
  const box = answerBox(page);
  await expect(box.getByRole("button", { name: "v2" })).toBeEnabled();
  const seen = await seqOf(page, id);
  // The page keeps showing the Question it already has, while the run waits on a newer one.
  await page.route(`**/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}`, (route) => route.abort());
  await seed.move(id, "AWAIT_ANSWER", "triage asked again");

  await box.getByRole("button", { name: "v2" }).click();

  await expect(box.getByRole("alert")).toContainText("changed state");
  expect(await stateOf(page, id)).toBe("AWAIT_ANSWER");
  const stale = await page.request.post(actionUrl(threadId, id), { data: { answer: "v1", stateSeq: seen } });
  expect(stale.status()).toBe(409);
  expect(await stateOf(page, id)).toBe("AWAIT_ANSWER");
  // An answer must name the state it answers.
  expect((await page.request.post(actionUrl(threadId, id), { data: { answer: "v1" } })).status()).toBe(400);
  expect(await stateOf(page, id)).toBe("AWAIT_ANSWER");
});

test("a run that escalated at a Stage's Rework limit after an answer shows why, and offers no answer controls", async ({
  page,
}) => {
  const id = await seed.add({
    number: 604,
    title: "Rework limit",
    startedAt: START,
    history: [
      {
        state: "plan",
        at: after(1 * MIN),
        reason: "triage accepted",
        tries: [
          {
            status: "succeeded" as const,
            startedAt: after(1 * MIN),
            finishedAt: after(2 * MIN),
            outcome: question(["v1", "v2"]),
          },
        ],
      },
      { state: "AWAIT_ANSWER", at: after(3 * MIN), reason: "plan asked: Which API version should the change target?" },
      { state: "plan", at: after(4 * MIN), reason: "the operator answered: v1" },
      {
        state: "ESCALATED",
        at: after(6 * MIN),
        reason: "plan sent the work back to plan: Rework (plan reached its rework limit of 1)",
      },
    ],
  });
  await openThread(page, id);

  await expect(prompt(page)).toContainText("Why the run escalated");
  await expect(prompt(page)).toContainText("plan reached its rework limit of 1");
  await expect(milestones(page)).toHaveText([
    /^RECEIVED/,
    /^RECEIVED → plan/,
    /^plan → AWAIT_ANSWER/,
    /^AWAIT_ANSWER → plan.*the operator answered: v1/,
    /^plan → ESCALATED/,
  ]);
  await expect(answerBox(page)).toHaveCount(0);
});
