/**
 * Resolving a blueprint gate from a Run Thread: the gate's route buttons, a free-text reply, and a stale
 * tab's decision refused by the run's state_seq. Real backend, real Postgres, the compiled dashboard. The
 * fixture's gate is `approve-plan` (apps/backend/test/engine-definition.ts): Approve routes to `implement`,
 * Request changes to `plan`, and a reply goes back to the gate's own stage. The suite owns the runs' state
 * (seed.ts); the engine's own resolution is tested in blueprint-engine.test.ts.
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

const GATE = "gate:approve-plan";
/** The reason the route into the gate gives: the fixture's own `when` for the plan → approve-plan route. */
const WHY = "the plan needs a person's approval first";

/** A run that planned and now waits at the fixture's gate. */
const atGate = (number: number, title: string) => ({
  number,
  title,
  startedAt: START,
  history: [
    { state: "plan", at: after(1 * MIN), reason: "triage accepted" },
    { state: GATE, at: after(2 * MIN), reason: WHY },
  ],
});

/** Signs in and returns the thread the engine opened for the run. (As in run-thread-gates.spec.ts.) */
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
const gate = (page: Page, name: string) => page.getByRole("region", { name });
const stateOf = async (page: Page, id: string) =>
  ((await (await page.request.get(`/api/dashboard/runs/${id}`)).json()) as { state: string }).state;

/** Keeps the page showing the thread it already has: a tab that has not read the run's newer state yet. */
async function freezeThread(page: Page, threadId: string) {
  await page.route(`**/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}`, (route) => route.abort());
}

test("a run at a blueprint gate pauses: its thread shows the gate's reason, one button per route, and a reply box", async ({
  page,
}) => {
  const id = await seed.add(atGate(601, "Gate pauses"));
  await openThread(page, id);
  const decide = gate(page, "Decide at Plan approval");

  await expect(decide).toBeVisible();
  await expect(page.getByRole("region", { name: "Prompt" })).toContainText(WHY);
  await expect(decide.getByRole("button", { name: "Approve" })).toBeEnabled();
  await expect(decide.getByRole("button", { name: "Request changes" })).toBeEnabled();
  await expect(decide.getByRole("button", { name: "Send reply" })).toBeDisabled(); // nothing typed yet
  await expect(milestones(page).last()).toHaveText(/plan → gate:approve-plan/);
  expect(await stateOf(page, id)).toBe(GATE);
  expect(await seed.ticketComments(id)).toEqual([]);
});

test("a route button sends the run straight to the route's target", async ({ page }) => {
  const id = await seed.add(atGate(602, "Approve from the thread"));
  await openThread(page, id);
  const decide = gate(page, "Decide at Plan approval");

  await decide.getByRole("button", { name: "Approve" }).click();

  await expect(milestones(page).last()).toHaveText(
    /gate:approve-plan → implement.*the operator chose implement at the gate/,
    { timeout: 15_000 },
  );
  await expect(decide).toHaveCount(0);
  expect(await stateOf(page, id)).toBe("implement");
  expect(await seed.ticketComments(id)).toEqual([]);
});

test("Request changes routes the run back to the plan stage", async ({ page }) => {
  const id = await seed.add(atGate(603, "Request changes from the thread"));
  await openThread(page, id);
  const decide = gate(page, "Decide at Plan approval");

  await decide.getByRole("button", { name: "Request changes" }).click();

  await expect(milestones(page).last()).toHaveText(/gate:approve-plan → plan.*the operator chose plan at the gate/, {
    timeout: 15_000,
  });
  await expect(decide).toHaveCount(0);
  expect(await stateOf(page, id)).toBe("plan");
});

test("a free-text reply resumes the gate's stage with the redacted reply, and the ticket keeps the redacted comment", async ({
  page,
}) => {
  const id = await seed.add(atGate(604, "Reply at the gate"));
  await openThread(page, id);
  const decide = gate(page, "Decide at Plan approval");

  await decide.getByRole("textbox", { name: "Reply" }).fill(`use the /users path, key ${LEAKED_TOKEN}`);
  await decide.getByRole("button", { name: "Send reply" }).click();

  await expect(milestones(page).last()).toHaveText(
    /gate:approve-plan → approve-plan.*the operator replied at the gate/,
    { timeout: 15_000 },
  );
  await expect(decide).toHaveCount(0);
  expect(await stateOf(page, id)).toBe("approve-plan");
  const comments = await seed.ticketComments(id);
  expect(comments).toEqual([
    expect.objectContaining({ author: "operator", from_factory: false, body: "use the /users path, key [REDACTED]" }),
  ]);
  expect(JSON.stringify(comments)).not.toContain(LEAKED_TOKEN);
  // The resolution is the run's own: it holds across a reload, and the secret never reaches the page.
  await page.reload();
  await expect(milestones(page).last()).toHaveText(
    /gate:approve-plan → approve-plan.*the operator replied at the gate/,
  );
  await expect(page.locator("body")).not.toContainText(LEAKED_TOKEN);
});

test("a tab that still shows an earlier wait cannot route or reply into a later one: both are refused and the run is untouched", async ({
  page,
}) => {
  const id = await seed.add(atGate(605, "Stale gate"));
  const threadId = await openThread(page, id);
  const decide = gate(page, "Decide at Plan approval");
  await expect(decide).toBeVisible();
  await expect(page.getByRole("region", { name: "Prompt" })).toContainText(WHY);
  await freezeThread(page, threadId);
  // The planner revises and the run comes back to the gate: a later wait, with a newer state_seq than this tab has.
  await seed.move(id, "plan", "the planner revised the plan");
  await seed.move(id, GATE, WHY);

  await decide.getByRole("textbox", { name: "Reply" }).fill("about the first wait");
  await decide.getByRole("button", { name: "Request changes" }).click();
  await expect(decide.getByRole("alert")).toContainText("changed state since you saw it");
  await decide.getByRole("button", { name: "Send reply" }).click();
  await expect(decide.getByRole("alert")).toContainText("changed state since you saw it");

  expect(await stateOf(page, id)).toBe(GATE);
  expect(await seed.ticketComments(id)).toEqual([]);
});
