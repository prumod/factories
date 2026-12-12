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

/** The questions TRIAGE asked, as its step's result is stored. */
const asked = {
  decision: "needs_info",
  summary: "unclear",
  questions: ["Which endpoint should it use?", `Is ${LEAKED_TOKEN} the key?`],
};
const plan = {
  skill: "plan",
  summary: `Add the route with key ${LEAKED_TOKEN}`,
  steps: ["write the handler", "cover it with a test"],
  files: ["src/route.ts"],
  tests: ["test/route.test.ts"],
  risk: "high",
  risk_reason: "touches auth",
};

/** A run waiting for answers, as the engine leaves it when TRIAGE asks. */
const needsInfoRun = (number: number, title: string) => ({
  number,
  title,
  startedAt: START,
  history: [
    {
      state: "triage",
      at: after(1 * MIN),
      reason: "picked from the queue",
      tries: [{ status: "succeeded", startedAt: after(1 * MIN), finishedAt: after(2 * MIN), outcome: asked }],
    },
    { state: "NEEDS_INFO", at: after(3 * MIN), reason: "unclear" },
  ],
});

async function signIn(page: Page, path: string) {
  await page.goto(path);
  await signInOnGitHub(page, ALLOWED.login);
}

/** The thread of a run, polled until the factory's engine has opened it: nobody asked for it. */
async function threadOf(page: Page, runId: string): Promise<string> {
  let id = "";
  await expect
    .poll(
      async () => {
        const found = await page.evaluate(
          async ({ factory, runId }) =>
            (
              (await (await fetch(`/api/dashboard/factories/${factory}/runs/${runId}/thread`)).json()) as {
                thread: { id: string } | null;
              }
            ).thread?.id ?? "",
          { factory: FACTORY_NAME, runId },
        );
        id = found;
        return found;
      },
      { timeout: 30_000, message: "the run's thread was never created" },
    )
    .not.toBe("");
  return id;
}

const milestones = (page: Page) => page.getByRole("list", { name: "Run milestones" }).getByRole("listitem");
const prompt = (page: Page) => page.getByRole("region", { name: "Prompt" });

test("a run that asks for information gets a thread with its milestones and questions, in its factory's thread list", async ({
  page,
}) => {
  const id = await seed.add(needsInfoRun(301, "Which endpoint?"));
  await signIn(page, "/runs");
  const threadId = await threadOf(page, id);

  await page.goto(`/factories/${FACTORY_NAME}/threads`);
  await expect(page.getByRole("list", { name: "Run Threads" }).getByRole("listitem")).toHaveText([/Which endpoint\?/]);
  await page.getByRole("link", { name: /Which endpoint\?/ }).click();

  await expect(page).toHaveURL(`/factories/${FACTORY_NAME}/threads/${threadId}`);
  await expect(milestones(page)).toHaveText([/^RECEIVED/, /^RECEIVED → triage/, /^triage → NEEDS_INFO.*unclear/]);
  await expect(prompt(page)).toContainText("Which endpoint should it use?");
  await expect(prompt(page)).toContainText("[REDACTED]");
  await expect(page.locator("body")).not.toContainText(LEAKED_TOKEN);
});

test("a run that waits for plan approval gets a thread with its plan", async ({ page }) => {
  const id = await seed.add({
    number: 302,
    title: "Add the route",
    startedAt: START,
    plan,
    history: [
      { state: "plan", at: after(1 * MIN), reason: "triage accepted" },
      { state: "AWAIT_PLAN_APPROVAL", at: after(2 * MIN), reason: "high risk plan" },
    ],
  });
  await signIn(page, "/runs");
  const threadId = await threadOf(page, id);

  await page.goto(`/factories/${FACTORY_NAME}/threads/${threadId}`);
  await expect(milestones(page)).toHaveText([
    /^RECEIVED/,
    /^RECEIVED → plan/,
    /^plan → AWAIT_PLAN_APPROVAL.*high risk plan/,
  ]);
  await expect(prompt(page)).toContainText("Add the route with key [REDACTED]");
  await expect(prompt(page)).toContainText("write the handler");
  await expect(prompt(page)).toContainText("src/route.ts");
  await expect(prompt(page)).toContainText("touches auth");
  await expect(page.locator("body")).not.toContainText(LEAKED_TOKEN);
});

test("an escalated run gets a thread with the reason it escalated", async ({ page }) => {
  const id = await seed.add({
    number: 303,
    title: "Flaky build",
    startedAt: START,
    history: [
      { state: "triage", at: after(1 * MIN), reason: "picked from the queue" },
      { state: "ESCALATED", at: after(9 * MIN), reason: `VERIFY step failed: ${LEAKED_TOKEN} expired` },
    ],
  });
  await signIn(page, "/runs");
  const threadId = await threadOf(page, id);

  await page.goto(`/factories/${FACTORY_NAME}/threads/${threadId}`);
  await expect(milestones(page)).toHaveText([/^RECEIVED/, /^RECEIVED → triage/, /^triage → ESCALATED/]);
  await expect(prompt(page)).toContainText("VERIFY step failed: [REDACTED] expired");
  await expect(page.locator("body")).not.toContainText(LEAKED_TOKEN);
});

test("runs that move on without a person get no thread", async ({ page }) => {
  const working = await seed.add({
    number: 304,
    title: "Still working",
    startedAt: START,
    history: [{ state: "implement", at: after(1 * MIN), reason: "plan ready", attempt: 1 }],
  });
  const waiting = await seed.add(needsInfoRun(305, "Needs an answer"));
  await signIn(page, "/runs");
  await threadOf(page, waiting); // the engine has swept this factory's runs

  const lookup = await page.evaluate(
    async ({ factory, runId }) =>
      (await (await fetch(`/api/dashboard/factories/${factory}/runs/${runId}/thread`)).json()) as { thread: unknown },
    { factory: FACTORY_NAME, runId: working },
  );
  expect(lookup.thread).toBeNull();
  await page.goto(`/factories/${FACTORY_NAME}/threads`);
  await expect(page.getByRole("list", { name: "Run Threads" }).getByRole("listitem")).toHaveText([/Needs an answer/]);
  await page.goto(`/runs/${working}`);
  await expect(page.getByRole("button", { name: "Create Thread" })).toBeVisible();
});

test("a run that already has a thread shows its next gate in that thread, without a second one", async ({ page }) => {
  const id = await seed.add({
    number: 306,
    title: "Opened early",
    startedAt: START,
    history: [
      {
        state: "triage",
        at: after(1 * MIN),
        reason: "picked from the queue",
        tries: [{ status: "succeeded", startedAt: after(1 * MIN), finishedAt: after(2 * MIN), outcome: asked }],
      },
    ],
  });
  await signIn(page, `/runs/${id}`);
  await page.getByRole("button", { name: "Create Thread" }).click();
  await expect(page).toHaveURL(/\/threads\/[A-Za-z0-9_-]+$/);
  const threadUrl = page.url();
  await expect(milestones(page)).toHaveText([/^RECEIVED/, /^RECEIVED → triage/]);
  await expect(prompt(page)).toHaveCount(0);

  await seed.move(id, "NEEDS_INFO", "unclear");

  await expect(milestones(page)).toHaveText([/^RECEIVED/, /^RECEIVED → triage/, /^triage → NEEDS_INFO.*unclear/], {
    timeout: 30_000,
  });
  await expect(prompt(page)).toContainText("Which endpoint should it use?");
  await page.goto(`/factories/${FACTORY_NAME}/threads`);
  await expect(page.getByRole("list", { name: "Run Threads" }).getByRole("listitem")).toHaveCount(1);
  await page.goto(threadUrl);
  await expect(prompt(page)).toContainText("Which endpoint should it use?");
});
