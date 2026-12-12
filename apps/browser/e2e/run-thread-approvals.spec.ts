/**
 * Approving and declining a Worker's Approval request (AWAIT_APPROVAL, spec #178 ticket #187) from its Run Thread:
 * the thread shows the redacted approval request with Approve and Decline controls, approving moves the run on,
 * declining with a note redacts the note and returns the run to the asking Stage, stale stateSeq is refused (409),
 * and an escalated run at Rework limit shows why without approval controls.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, LEAKED_TOKEN, workerBaseUrl, workerDatabaseUrl } from "./world";

test.describe.configure({ mode: "serial" });
test.use({ timezoneId: "UTC", locale: "en-US" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const MIN = 60_000;
const START = new Date("2026-03-04T09:00:00Z");
const after = (ms: number) => new Date(START.getTime() + ms);

const approvalRequest = (kind = "content") => ({
  skill: "approval",
  kind,
  text: `Review the release notes before publishing. Token ${LEAKED_TOKEN} must not appear.`,
});

const approvalRun = (number: number, title: string, stage = "implement", kind = "content") => ({
  number,
  title,
  startedAt: START,
  history: [
    {
      state: stage,
      at: after(1 * MIN),
      reason: "entered stage",
      tries: [
        {
          status: "succeeded" as const,
          startedAt: after(1 * MIN),
          finishedAt: after(2 * MIN),
          outcome: approvalRequest(kind),
        },
      ],
    },
    {
      state: "AWAIT_APPROVAL",
      at: after(3 * MIN),
      reason: `${stage} asked: [${kind}] Review the release notes before publishing.`,
    },
  ],
});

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
const reviewBox = (page: Page) => page.getByRole("region", { name: "Review the approval request" });
const stateOf = async (page: Page, id: string) =>
  ((await (await page.request.get(`/api/dashboard/runs/${id}`)).json()) as { state: string }).state;
const seqOf = async (page: Page, id: string) =>
  ((await (await page.request.get(`/api/dashboard/runs/${id}`)).json()) as { stateSeq: number }).stateSeq;
const actionUrl = (threadId: string, runId: string, action: "approve" | "decline") =>
  `/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}/runs/${runId}/${action}`;

test("an Approval request shows its redacted text and kind; Approve resumes the run", async ({ page }) => {
  const id = await seed.add(approvalRun(701, "Approve release notes", "implement", "content"));
  await openThread(page, id);

  await expect(prompt(page)).toContainText("Approval requested");
  await expect(prompt(page)).toContainText("Kind: content");
  await expect(prompt(page)).toContainText(
    "Review the release notes before publishing. Token [REDACTED] must not appear.",
  );

  const box = reviewBox(page);
  await expect(box.getByRole("button", { name: "Approve" })).toBeEnabled();
  await expect(box.getByRole("button", { name: "Decline" })).toBeDisabled();

  await box.getByRole("button", { name: "Approve" }).click();

  await expect(milestones(page).last()).toHaveText(
    /AWAIT_APPROVAL → implement.*approval request approved by the operator/,
    { timeout: 15_000 },
  );
  await expect(reviewBox(page)).toHaveCount(0);
  expect(await stateOf(page, id)).toBe("implement");
  await expect(page.locator("body")).not.toContainText(LEAKED_TOKEN);
});

test("a long Approval request scrolls inside its card and leaves Approve and Decline on screen", async ({ page }) => {
  const longText = Array.from(
    { length: 200 },
    (_, i) => `Scenario ${i}: the reviewer reads this line before deciding.`,
  ).join("\n");
  const id = await seed.add({
    ...approvalRun(705, "Approve a long feature file"),
    history: [
      {
        state: "implement",
        at: after(1 * MIN),
        reason: "entered stage",
        tries: [
          {
            status: "succeeded" as const,
            startedAt: after(1 * MIN),
            finishedAt: after(2 * MIN),
            outcome: { skill: "approval", kind: "content", text: longText },
          },
        ],
      },
      { state: "AWAIT_APPROVAL", at: after(3 * MIN), reason: "implement asked: [content] Scenario 0" },
    ],
  });
  await openThread(page, id);

  await expect(prompt(page)).toContainText("Scenario 199");
  const box = reviewBox(page);
  await expect(box.getByRole("button", { name: "Approve" })).toBeInViewport();
  await expect(box.getByRole("button", { name: "Decline" })).toBeInViewport();
});

test("declining with a note redacts the note and returns the run to the asking Stage", async ({ page }) => {
  const id = await seed.add(approvalRun(702, "Decline stage move", "plan", "stage move"));
  await openThread(page, id);

  const box = reviewBox(page);
  await expect(box.getByRole("button", { name: "Approve" })).toBeEnabled();
  await expect(box.getByRole("button", { name: "Decline" })).toBeDisabled();

  await box.getByRole("textbox", { name: "Reply" }).fill(`Narrow the scope and drop ${LEAKED_TOKEN}`);
  await expect(box.getByRole("button", { name: "Decline" })).toBeEnabled();
  await expect(box.getByRole("button", { name: "Approve" })).toBeDisabled();

  await box.getByRole("button", { name: "Decline" }).click();

  await expect(milestones(page).last()).toHaveText(
    /AWAIT_APPROVAL → plan.*the operator declined: Narrow the scope and drop \[REDACTED\]/,
    { timeout: 15_000 },
  );
  expect(await stateOf(page, id)).toBe("plan");
  await page.reload();
  await expect(milestones(page).last()).toHaveText(/AWAIT_APPROVAL → plan/);
  await expect(reviewBox(page)).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(LEAKED_TOKEN);
});

test("stale stateSeq on Approve or Decline is refused (409) without moving the run", async ({ page }) => {
  const id = await seed.add(approvalRun(703, "Stale approval", "implement", "content"));
  const threadId = await openThread(page, id);

  const box = reviewBox(page);
  await expect(box.getByRole("button", { name: "Approve" })).toBeEnabled();
  const seen = await seqOf(page, id);

  await page.route(`**/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}`, (route) => route.abort());
  await seed.move(id, "AWAIT_APPROVAL", "implement asked again");

  await box.getByRole("button", { name: "Approve" }).click();

  await expect(box.getByRole("alert")).toContainText("changed state");
  expect(await stateOf(page, id)).toBe("AWAIT_APPROVAL");

  const staleApprove = await page.request.post(actionUrl(threadId, id, "approve"), { data: { stateSeq: seen } });
  expect(staleApprove.status()).toBe(409);
  const staleDecline = await page.request.post(actionUrl(threadId, id, "decline"), {
    data: { stateSeq: seen, note: "too late" },
  });
  expect(staleDecline.status()).toBe(409);
  expect(await stateOf(page, id)).toBe("AWAIT_APPROVAL");

  // Missing stateSeq is rejected as 400.
  expect((await page.request.post(actionUrl(threadId, id, "approve"), { data: {} })).status()).toBe(400);
  expect((await page.request.post(actionUrl(threadId, id, "decline"), { data: { note: "no seq" } })).status()).toBe(
    400,
  );
  expect(await stateOf(page, id)).toBe("AWAIT_APPROVAL");
});

test("a run that escalated at a Stage's Rework limit after declining shows why and offers no approval controls", async ({
  page,
}) => {
  const id = await seed.add({
    number: 704,
    title: "Decline rework limit",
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
            outcome: approvalRequest("stage move"),
          },
        ],
      },
      { state: "AWAIT_APPROVAL", at: after(3 * MIN), reason: "plan asked: [stage move] Review" },
      { state: "plan", at: after(4 * MIN), reason: "the operator declined: first note" },
      { state: "AWAIT_APPROVAL", at: after(5 * MIN), reason: "plan asked: [content] Review again" },
      {
        state: "ESCALATED",
        at: after(6 * MIN),
        reason: "the operator declined: second note (plan reached its rework limit of 1)",
      },
    ],
  });
  await openThread(page, id);

  await expect(prompt(page)).toContainText("Why the run escalated");
  await expect(prompt(page)).toContainText("plan reached its rework limit of 1");
  await expect(reviewBox(page)).toHaveCount(0);
});
