/**
 * Resolving a gate from a Run Thread: a reply to a NEEDS_INFO run's questions, and Approve or Request
 * Changes on an AWAIT_PLAN_APPROVAL run's plan. Real backend, real Postgres, the compiled dashboard.
 * The suite owns the runs' state (seed.ts): where the engine would run PLAN again, the test moves the
 * run back to the gate itself; the engine's own round trip is tested in engine-db.test.ts.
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

const asked = { decision: "needs_info", summary: "unclear", questions: ["Which endpoint should it use?"] };
const plan = (summary: string) => ({
  skill: "plan",
  summary,
  steps: ["write the handler"],
  files: ["src/route.ts"],
  tests: ["test/route.test.ts"],
  risk: "high",
  risk_reason: "touches auth",
});

const needsInfoRun = (number: number, title: string) => ({
  number,
  title,
  startedAt: START,
  history: [
    {
      state: "triage",
      at: after(1 * MIN),
      reason: "picked from the queue",
      tries: [{ status: "succeeded" as const, startedAt: after(1 * MIN), finishedAt: after(2 * MIN), outcome: asked }],
    },
    { state: "NEEDS_INFO", at: after(3 * MIN), reason: "unclear" },
  ],
});
const planRun = (number: number, title: string) => ({
  number,
  title,
  startedAt: START,
  plan: plan("First plan"),
  history: [
    { state: "plan", at: after(1 * MIN), reason: "triage accepted" },
    { state: "AWAIT_PLAN_APPROVAL", at: after(2 * MIN), reason: "high risk plan" },
  ],
});

/** Signs in and returns the thread the engine opened for the run. */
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
const actionUrl = (threadId: string, runId: string, action: string) =>
  `/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}/runs/${runId}/${action}`;

test("replying in a thread whose run is in NEEDS_INFO resolves the gate with the answer, redacted, and the run resumes", async ({
  page,
}) => {
  const id = await seed.add(needsInfoRun(501, "Which endpoint?"));
  await openThread(page, id);
  const reply = gate(page, "Answer the run's questions");
  await expect(reply).toBeVisible();

  await reply.getByRole("textbox", { name: "Reply" }).fill(`the /users one, key ${LEAKED_TOKEN}`);
  await reply.getByRole("button", { name: "Send answer" }).click();

  await expect(milestones(page).last()).toHaveText(/NEEDS_INFO → triage.*the operator answered/, { timeout: 15_000 });
  await expect(reply).toHaveCount(0);
  expect(await stateOf(page, id)).toBe("triage");
  const comments = await seed.ticketComments(id);
  expect(comments).toEqual([
    expect.objectContaining({ author: "operator", from_factory: false, body: "the /users one, key [REDACTED]" }),
  ]);
  expect(JSON.stringify(comments)).not.toContain(LEAKED_TOKEN);
  // The resolved state is the run's own: it holds across a reload.
  await page.reload();
  await expect(milestones(page).last()).toHaveText(/NEEDS_INFO → triage.*the operator answered/);
  await expect(gate(page, "Answer the run's questions")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(LEAKED_TOKEN);
});

test("a double click on Send answer sends one request, and the gate cannot be submitted again", async ({ page }) => {
  const id = await seed.add(needsInfoRun(502, "Double submit"));
  const threadId = await openThread(page, id);
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  let posts = 0;
  await page.route(`**${actionUrl(threadId, id, "answer")}`, async (route) => {
    posts++;
    await held;
    await route.continue();
  });
  const reply = gate(page, "Answer the run's questions");
  await reply.getByRole("textbox", { name: "Reply" }).fill("yes");
  const send = reply.getByRole("button", { name: "Send answer" });

  await send.evaluate((el) => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await expect(send).toBeDisabled();
  release();

  await expect(milestones(page).last()).toHaveText(/NEEDS_INFO → triage/, { timeout: 15_000 });
  expect(posts).toBe(1);
  expect(await seed.ticketComments(id)).toHaveLength(1);
});

test("a run in AWAIT_PLAN_APPROVAL offers Approve and Request changes in its thread; Approve moves it to IMPLEMENT", async ({
  page,
}) => {
  const id = await seed.add(planRun(503, "Approve in thread"));
  await openThread(page, id);
  const review = gate(page, "Review the plan");

  await expect(review.getByRole("button", { name: "Approve" })).toBeEnabled();
  await expect(review.getByRole("button", { name: "Request changes" })).toBeDisabled(); // no feedback yet
  await review.getByRole("button", { name: "Approve" }).click();

  await expect(milestones(page).last()).toHaveText(/AWAIT_PLAN_APPROVAL → implement.*plan approved by the operator/, {
    timeout: 15_000,
  });
  await expect(review).toHaveCount(0);
  expect(await stateOf(page, id)).toBe("implement");
  expect(await seed.ticketComments(id)).toEqual([]);
});

test("Request changes saves the redacted feedback and returns the run to PLAN; its revised plan comes back to the gate in the same thread", async ({
  page,
}) => {
  const id = await seed.add(planRun(504, "Revise the plan"));
  const threadId = await openThread(page, id);
  const review = gate(page, "Review the plan");

  await review.getByRole("textbox", { name: "Reply" }).fill(`split the migration out, use ${LEAKED_TOKEN} for the API`);
  await review.getByRole("button", { name: "Request changes" }).click();

  await expect(milestones(page).last()).toHaveText(
    /AWAIT_PLAN_APPROVAL → plan.*the operator asked for changes to the plan/,
    { timeout: 15_000 },
  );
  await expect(gate(page, "Review the plan")).toHaveCount(0);
  expect(await stateOf(page, id)).toBe("plan");
  const comments = await seed.ticketComments(id);
  expect(comments).toEqual([
    expect.objectContaining({
      author: "operator",
      from_factory: false,
      body: "split the migration out, use [REDACTED] for the API",
    }),
  ]);
  expect(JSON.stringify(comments)).not.toContain(LEAKED_TOKEN);

  // The planner writes the new plan and the run returns to the gate: the same thread shows it, with its own controls.
  await seed.setPlan(id, plan("Second plan, migration split out"));
  await seed.move(id, "AWAIT_PLAN_APPROVAL", "high risk plan");
  await expect(page.getByRole("region", { name: "Prompt" })).toContainText("Second plan, migration split out", {
    timeout: 30_000,
  });
  await expect(page).toHaveURL(new RegExp(`/threads/${threadId}$`));
  await expect(milestones(page).last()).toHaveText(/plan → AWAIT_PLAN_APPROVAL/);
  const again = gate(page, "Review the plan");
  await expect(again.getByRole("button", { name: "Approve" })).toBeEnabled();
  expect(
    (
      (await (await page.request.get(`/api/dashboard/factories/${FACTORY_NAME}/threads`)).json()) as {
        threads: Array<unknown>;
      }
    ).threads,
  ).toHaveLength(1);

  await again.getByRole("button", { name: "Approve" }).click();
  await expect(milestones(page).last()).toHaveText(/AWAIT_PLAN_APPROVAL → implement/, { timeout: 15_000 });
  expect(await stateOf(page, id)).toBe("implement");
});

test("a stale action is refused and changes nothing; a thread acts only on its own run", async ({ page }) => {
  const asking = await seed.add(needsInfoRun(505, "Asking"));
  const planning = await seed.add(planRun(506, "Planning"));
  const askingThread = await openThread(page, asking);

  // The run already moved on: neither the answer nor Request changes applies to it any more.
  const seen = await seqOf(page, asking);
  await seed.move(asking, "triage", "answered elsewhere");
  const stale = await page.request.post(actionUrl(askingThread, asking, "answer"), {
    data: { answer: "late", stateSeq: seen },
  });
  expect(stale.status()).toBe(409);
  expect(
    (
      await page.request.post(actionUrl(askingThread, asking, "request-changes"), {
        data: { stateSeq: 1, feedback: "late" },
      })
    ).status(),
  ).toBe(409);
  expect(await stateOf(page, asking)).toBe("triage");
  expect(await seed.ticketComments(asking)).toEqual([]);

  // Another run's id through this thread is refused, and that run is untouched.
  const foreign = await page.request.post(actionUrl(askingThread, planning, "request-changes"), {
    data: { stateSeq: 1, feedback: "not yours" },
  });
  expect(foreign.status()).toBe(404);
  expect(await stateOf(page, planning)).toBe("AWAIT_PLAN_APPROVAL");
  expect(await seed.ticketComments(planning)).toEqual([]);
  // A feedback body without feedback is refused before the engine.
  expect((await page.request.post(actionUrl(askingThread, asking, "request-changes"), { data: {} })).status()).toBe(
    400,
  );
});

/** The run's current `stateSeq`, as the dashboard API serves it. */
const seqOf = async (page: Page, id: string) =>
  ((await (await page.request.get(`/api/dashboard/runs/${id}`)).json()) as { stateSeq: number }).stateSeq;

/** Another tab asks for changes, and the planner's next plan reaches the gate: the run is at a new gate. */
async function revise(page: Page, id: string, summary: string) {
  const response = await page.request.post(`/api/dashboard/runs/${id}/request-changes`, {
    data: { stateSeq: await seqOf(page, id), feedback: "from another tab" },
  });
  expect(response.status()).toBe(200);
  await seed.setPlan(id, plan(summary));
  await seed.move(id, "AWAIT_PLAN_APPROVAL", "high risk plan");
}

/** Keeps the page showing the thread it already has: a tab that has not read the run's newer plan yet. */
async function freezeThread(page: Page, threadId: string) {
  await page.route(`**/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}`, (route) => route.abort());
}

test("a tab that still shows plan 1 cannot approve plan 2: it is refused, and plan 2 still waits", async ({ page }) => {
  const id = await seed.add(planRun(507, "Stale approve"));
  const threadId = await openThread(page, id);
  const review = gate(page, "Review the plan");
  await expect(page.getByRole("region", { name: "Prompt" })).toContainText("First plan");
  await freezeThread(page, threadId);
  await revise(page, id, "Second plan the operator never saw");

  await review.getByRole("button", { name: "Approve" }).click();

  await expect(review.getByRole("alert")).toContainText("plan changed");
  expect(await stateOf(page, id)).toBe("AWAIT_PLAN_APPROVAL");
  // Once the tab reads the run again it shows plan 2, and Approve then decides plan 2.
  await page.unroute(`**/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}`);
  await page.reload();
  await expect(page.getByRole("region", { name: "Prompt" })).toContainText("Second plan the operator never saw");
  await gate(page, "Review the plan").getByRole("button", { name: "Approve" }).click();
  await expect(milestones(page).last()).toHaveText(/AWAIT_PLAN_APPROVAL → implement/, { timeout: 15_000 });
});

test("feedback typed about plan 1 does not send plan 2 back: it is refused and not stored", async ({ page }) => {
  const id = await seed.add(planRun(508, "Stale feedback"));
  const threadId = await openThread(page, id);
  const review = gate(page, "Review the plan");
  await review.getByRole("textbox", { name: "Reply" }).fill("about the first plan");
  await freezeThread(page, threadId);
  await revise(page, id, "Second plan");

  await review.getByRole("button", { name: "Request changes" }).click();

  await expect(review.getByRole("alert")).toContainText("plan changed");
  expect(await stateOf(page, id)).toBe("AWAIT_PLAN_APPROVAL");
  expect((await seed.ticketComments(id)).map((c) => c.body)).toEqual(["from another tab"]);
});

test("the plan's decisions carry the gate they are about: a request without it is refused", async ({ page }) => {
  const id = await seed.add(planRun(509, "No gate named"));
  const threadId = await openThread(page, id);
  expect((await page.request.post(actionUrl(threadId, id, "approve"), { data: {} })).status()).toBe(400);
  expect((await page.request.post(`/api/dashboard/runs/${id}/approve`, { data: {} })).status()).toBe(400);
  expect(
    (await page.request.post(actionUrl(threadId, id, "request-changes"), { data: { feedback: "x" } })).status(),
  ).toBe(400);
  expect(await stateOf(page, id)).toBe("AWAIT_PLAN_APPROVAL");
  // A newer gate than the one named is refused on the global route too.
  await revise(page, id, "Second plan");
  expect((await page.request.post(`/api/dashboard/runs/${id}/approve`, { data: { stateSeq: 1 } })).status()).toBe(409);
  expect(await stateOf(page, id)).toBe("AWAIT_PLAN_APPROVAL");
});

test("Approve is off while a reply is typed, so approving never drops the reply", async ({ page }) => {
  const id = await seed.add(planRun(510, "Typed then approve"));
  await openThread(page, id);
  const review = gate(page, "Review the plan");
  await expect(review.getByRole("button", { name: "Approve" })).toBeEnabled();

  await review.getByRole("textbox", { name: "Reply" }).fill("do not touch the billing table");
  await expect(review.getByRole("button", { name: "Approve" })).toBeDisabled();
  await expect(review.getByRole("button", { name: "Request changes" })).toBeEnabled();

  await review.getByRole("textbox", { name: "Reply" }).fill("");
  await expect(review.getByRole("button", { name: "Approve" })).toBeEnabled();
});

test("a gate that comes back after a revised plan is a new set of controls, even when the page never saw the run leave the gate", async ({
  page,
}) => {
  const id = await seed.add(planRun(511, "Fresh controls"));
  const threadId = await openThread(page, id);
  // The page reads the thread again only once the revised plan is already at the gate.
  let hold = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}`, async (route) => {
    if (hold) await held;
    await route.continue();
  });
  const first = gate(page, "Review the plan");
  await first.getByRole("textbox", { name: "Reply" }).fill("split the migration");
  hold = true;
  await first.getByRole("button", { name: "Request changes" }).click();
  await expect.poll(() => stateOf(page, id)).toBe("plan");
  await seed.setPlan(id, plan("Second plan"));
  await seed.move(id, "AWAIT_PLAN_APPROVAL", "high risk plan");
  release();

  await expect(page.getByRole("region", { name: "Prompt" })).toContainText("Second plan", { timeout: 30_000 });
  const again = gate(page, "Review the plan");
  await expect(again.getByRole("textbox", { name: "Reply" })).toHaveValue("");
  await expect(again.getByRole("textbox", { name: "Reply" })).toBeEnabled();
  await expect(again.getByRole("button", { name: "Approve" })).toBeEnabled();
  await again.getByRole("button", { name: "Approve" }).click();
  await expect(milestones(page).last()).toHaveText(/AWAIT_PLAN_APPROVAL → implement/, { timeout: 15_000 });
});
