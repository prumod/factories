import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { prUrl, Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, LEAKED_TOKEN, SECOND_FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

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

/** A run that went through the pipeline and opened a PR. */
const shippedRun = (number: number, title: string, factory?: string) => ({
  number,
  title,
  ...(factory ? { factory } : {}),
  startedAt: START,
  prUrl: prUrl(140),
  prOpenedAt: after(30 * MIN),
  history: [
    { state: "triage", at: after(1 * MIN), reason: "labelled issue" },
    { state: "plan", at: after(3 * MIN), reason: "triage accepted" },
    { state: "implement", at: after(10 * MIN), reason: "plan ready", attempt: 1 },
    { state: "OPEN_PR", at: after(29 * MIN), reason: "verified" },
  ],
});

async function openRun(page: Page, id: string) {
  await page.goto(`/runs/${id}`);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("region", { name: "Run summary" })).toBeVisible();
}

const milestones = (page: Page) => page.getByRole("list", { name: "Run milestones" }).getByRole("listitem");

test("Create Thread opens the run's new thread in its factory's thread list with the milestones so far", async ({
  page,
}) => {
  const id = await seed.add(shippedRun(201, "Add a health check"));

  await openRun(page, id);
  await page.getByRole("button", { name: "Create Thread" }).click();

  await expect(page).toHaveURL(new RegExp(`/factories/${FACTORY_NAME}/threads/[A-Za-z0-9_-]+$`));
  await expect(page.getByRole("heading", { name: "Add a health check #201" })).toBeVisible();
  await expect(milestones(page)).toHaveText([
    /^RECEIVED/,
    /^RECEIVED → triage/,
    /^triage → plan/,
    /^plan → implement/,
    /^implement → OPEN_PR/,
    /^PR #140 opened/,
  ]);
});

test("a run that has a thread offers Open Thread, which opens that same thread", async ({ page }) => {
  const id = await seed.add(shippedRun(202, "Fix the login page"));
  await openRun(page, id);
  await page.getByRole("button", { name: "Create Thread" }).click();
  await expect(page).toHaveURL(/\/threads\/[A-Za-z0-9_-]+$/);
  const threadUrl = page.url();

  await page.getByRole("link", { name: "View run" }).click();
  await expect(page).toHaveURL(`/runs/${id}`);
  await page.reload();

  await expect(page.getByRole("link", { name: "Open Thread" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create Thread" })).toHaveCount(0);
  await page.getByRole("link", { name: "Open Thread" }).click();
  await expect(page).toHaveURL(threadUrl);
  await expect(page.getByRole("heading", { name: "Fix the login page #202" })).toBeVisible();
});

test("the get-or-create endpoint answers every call, even simultaneous ones, with one thread", async ({ page }) => {
  const id = await seed.add(shippedRun(203, "Tidy the logs"));
  await openRun(page, id);

  const ids = await page.evaluate(
    async ({ factory, runId }) => {
      const call = async () =>
        (
          (await (
            await fetch(`/api/dashboard/factories/${factory}/runs/${runId}/thread`, { method: "POST" })
          ).json()) as { id: string }
        ).id;
      const together = await Promise.all(Array.from({ length: 8 }, call));
      return [...together, await call()];
    },
    { factory: FACTORY_NAME, runId: id },
  );

  expect(ids).toHaveLength(9);
  expect(new Set(ids).size).toBe(1);
});

/** The run's thread id, through the endpoint the run page calls. */
const createThread = (page: Page, factory: string, runId: string) =>
  page.evaluate(
    async ({ factory, runId }) =>
      (
        (await (
          await fetch(`/api/dashboard/factories/${factory}/runs/${runId}/thread`, { method: "POST" })
        ).json()) as { id: string }
      ).id,
    { factory, runId },
  );

test("a factory's Threads page shows its Run Threads and opens any of them", async ({ page }) => {
  const mine = await seed.add(shippedRun(204, "Thread in this factory"));
  const noThread = await seed.add(shippedRun(205, "Run without a thread"));
  const theirs = await seed.add(shippedRun(206, "Thread in the other factory", SECOND_FACTORY_NAME));
  await openRun(page, noThread);
  const threadId = await createThread(page, FACTORY_NAME, mine);
  await createThread(page, SECOND_FACTORY_NAME, theirs);

  await page
    .getByRole("navigation", { name: "Dashboard" })
    .getByRole("list", { name: FACTORY_NAME })
    .getByRole("link", { name: "Threads", exact: true })
    .click();

  await expect(page).toHaveURL(`/factories/${FACTORY_NAME}/threads`);
  const threads = page.getByRole("list", { name: "Run Threads" }).getByRole("listitem");
  await expect(threads).toHaveCount(1);
  await expect(threads).toContainText("Thread in this factory");
  await threads.getByRole("link", { name: /Thread in this factory/ }).click();
  await expect(page).toHaveURL(`/factories/${FACTORY_NAME}/threads/${threadId}`);
  await expect(milestones(page).first()).toContainText("RECEIVED");

  await page.goto(`/factories/${SECOND_FACTORY_NAME}/threads`);
  await expect(page.getByRole("list", { name: "Run Threads" }).getByRole("listitem")).toHaveText([
    /Thread in the other factory/,
  ]);
});

test("a factory's thread list without threads says so", async ({ page }) => {
  await page.goto(`/factories/${FACTORY_NAME}/threads`);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByText("No Run Threads yet")).toBeVisible();
});

test("a thread or run of another factory is not reachable through this factory", async ({ page }) => {
  const theirs = await seed.add(shippedRun(207, "Other factory's run", SECOND_FACTORY_NAME));
  await openRun(page, theirs);
  const threadId = await createThread(page, SECOND_FACTORY_NAME, theirs);

  const threadless = await seed.add(shippedRun(212, "Other factory's run without a thread", SECOND_FACTORY_NAME));

  const results = await page.evaluate(
    async ({ mine, other, theirs, threadless }) => {
      const url = (factory: string, runId: string) => `/api/dashboard/factories/${factory}/runs/${runId}/thread`;
      const created = await fetch(url(mine, threadless), { method: "POST" });
      const looked = await fetch(url(mine, theirs));
      const owner = (await (await fetch(url(other, threadless))).json()) as { thread: unknown };
      return { created: created.status, looked: looked.status, ownerThread: owner.thread };
    },
    { mine: FACTORY_NAME, other: SECOND_FACTORY_NAME, theirs, threadless },
  );
  expect(results).toEqual({ created: 404, looked: 404, ownerThread: null });

  await page.goto(`/factories/${FACTORY_NAME}/threads/${threadId}`);
  await expect(page.getByText("This factory has no such thread.")).toBeVisible();
});

test("a thread's responses redact secrets in the issue title and PR URL", async ({ page }) => {
  const id = await seed.add({
    ...shippedRun(213, `Rotate ${LEAKED_TOKEN}`),
    prUrl: `https://github.com/acme/${LEAKED_TOKEN}/pull/140`,
  });
  await openRun(page, id);
  const threadId = await createThread(page, FACTORY_NAME, id);

  const bodies = await page.evaluate(
    async ({ factory, runId, threadId }) => {
      const base = `/api/dashboard/factories/${factory}`;
      return Promise.all(
        [`${base}/threads`, `${base}/threads/${threadId}`, `${base}/runs/${runId}/thread`].map(async (url) =>
          (await fetch(url)).text(),
        ),
      );
    },
    { factory: FACTORY_NAME, runId: id, threadId },
  );
  for (const body of bodies) expect(body).not.toContain(LEAKED_TOKEN);
});

test("milestones keep a repeated plan gate and a fix attempt with its reason", async ({ page }) => {
  const id = await seed.add({
    number: 214,
    title: "Second plan",
    startedAt: START,
    history: [
      { state: "plan", at: after(1 * MIN), reason: "triage accepted" },
      { state: "AWAIT_GATE", at: after(2 * MIN), reason: "plan needs approval" },
      { state: "plan", at: after(3 * MIN), reason: "changes requested" },
      { state: "AWAIT_GATE", at: after(4 * MIN), reason: "revised plan needs approval" },
      { state: "implement", at: after(5 * MIN), reason: "approved", attempt: 1 },
      { state: "implement", at: after(6 * MIN), reason: "fix attempt 1: tests failed", attempt: 2 },
    ],
  });
  await openRun(page, id);
  await page.getByRole("button", { name: "Create Thread" }).click();

  await expect(milestones(page)).toHaveText([
    /^RECEIVED/,
    /^RECEIVED → plan/,
    /^plan → AWAIT_GATE/,
    /^AWAIT_GATE → plan/,
    /^plan → AWAIT_GATE/,
    /^AWAIT_GATE → implement/,
    /^implement → implement.*fix attempt 1: tests failed/,
  ]);
});

test("a thread created after the factory's thread list was opened is in its list right away", async ({ page }) => {
  await seed.add(shippedRun(208, "Fresh thread"));
  await page.goto(`/factories/${FACTORY_NAME}/threads`);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByText("No Run Threads yet")).toBeVisible();

  await page.getByRole("link", { name: "Runs", exact: true }).click();
  await page.getByRole("link", { name: "Fresh thread" }).click();
  await page.getByRole("button", { name: "Create Thread" }).click();
  await expect(page).toHaveURL(/\/threads\/[A-Za-z0-9_-]+$/);
  await page.getByRole("link", { name: "Threads", exact: true }).first().click();

  await expect(page.getByRole("list", { name: "Run Threads" }).getByRole("listitem")).toHaveText([/Fresh thread/]);
});

test("milestones are derived on each read: new moves appear, secrets are redacted", async ({ page }) => {
  const id = await seed.add({
    number: 209,
    title: "Derived milestones",
    startedAt: START,
    history: [
      { state: "triage", at: after(1 * MIN), reason: `saw ${LEAKED_TOKEN} in the issue` },
      { state: "implement", at: after(2 * MIN), reason: "plan ready", attempt: 1 },
    ],
  });
  await openRun(page, id);
  await page.getByRole("button", { name: "Create Thread" }).click();
  await expect(milestones(page)).toHaveText([/^RECEIVED/, /^RECEIVED → triage/, /^triage → implement/]);
  await expect(page.locator("body")).not.toContainText(LEAKED_TOKEN);

  await seed.move(id, "verify", "candidate ready");
  await page.reload();

  await expect(milestones(page)).toHaveText([
    /^RECEIVED/,
    /^RECEIVED → triage/,
    /^triage → implement/,
    /^implement → verify/,
  ]);
});

test("the database refuses a second thread for a run, and a thread under another factory", async ({ page }) => {
  const id = await seed.add(shippedRun(210, "One thread only"));
  await openRun(page, id);
  await createThread(page, FACTORY_NAME, id);
  const other = await seed.add(shippedRun(211, "Bound to its factory"));

  await expect(seed.bindThread("second-thread", FACTORY_NAME, id)).rejects.toThrow(/unique/i);
  await expect(seed.bindThread("wrong-factory", SECOND_FACTORY_NAME, other)).rejects.toThrow(/foreign key/i);
});

test("Conversation View draws each milestone as a divider; Events-only swaps them for a plain text log", async ({
  page,
}) => {
  const id = await seed.add(shippedRun(220, "Toggle the view"));
  await openRun(page, id);
  await page.getByRole("button", { name: "Create Thread" }).click();

  const toggle = page.getByRole("button", { name: "Events only" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("separator")).toHaveCount(6);
  await expect(page.getByRole("list", { name: "Run events" })).toHaveCount(0);

  await toggle.click();

  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("separator")).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Run milestones" })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Run events" }).getByRole("listitem")).toHaveText([
    /^Mar 4, 09:00 RECEIVED — labelled issue$/,
    /^Mar 4, 09:01 .*RECEIVED → triage.*labelled issue/,
    /^Mar 4, 09:03 .*triage → plan/,
    /^Mar 4, 09:10 .*plan → implement/,
    /^Mar 4, 09:29 .*implement → OPEN_PR/,
    /^Mar 4, 09:30 .*PR #140 opened/,
  ]);
  await toggle.click();
  await expect(page.getByRole("separator")).toHaveCount(6);
});

test("an open thread shows a new move without a reload", async ({ page }) => {
  const id = await seed.add({
    number: 221,
    title: "Live moves",
    startedAt: START,
    history: [{ state: "triage", at: after(1 * MIN), reason: "labelled issue" }],
  });
  await openRun(page, id);
  await page.getByRole("button", { name: "Create Thread" }).click();
  await expect(milestones(page)).toHaveText([/^RECEIVED/, /^RECEIVED → triage/]);

  await seed.move(id, "plan", "triage accepted");

  await expect(milestones(page)).toHaveText([/^RECEIVED/, /^RECEIVED → triage/, /^triage → plan/], { timeout: 15_000 });
});

test("a thread's action route acts only on the thread's own run", async ({ page }) => {
  const mine = await seed.add({ number: 309, title: "Mine", state: "ESCALATED", startedAt: after(30 * MIN) });
  const other = await seed.add({ number: 310, title: "Other", state: "ESCALATED", startedAt: after(10 * MIN) });
  const foreign = await seed.add({
    number: 311,
    title: "Foreign",
    state: "ESCALATED",
    startedAt: after(10 * MIN),
    factory: SECOND_FACTORY_NAME,
  });
  await openRun(page, mine);
  const threadId = await createThread(page, FACTORY_NAME, mine);
  const before = await page.request
    .get("/api/dashboard/runs")
    .then(async (response) => ((await response.json()) as { runs: Array<unknown> }).runs.length);

  for (const runId of [other, foreign]) {
    const response = await page.request.post(
      `/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}/runs/${runId}/retry`,
      { data: {} },
    );
    expect(response.status()).toBe(404);
  }
  const wrongFactory = await page.request.post(
    `/api/dashboard/factories/${SECOND_FACTORY_NAME}/threads/${threadId}/runs/${mine}/retry`,
    { data: {} },
  );
  expect(wrongFactory.status()).toBe(404);

  expect(
    await page.request
      .get("/api/dashboard/runs")
      .then(async (response) => ((await response.json()) as { runs: Array<unknown> }).runs.length),
  ).toBe(before);
});

test("a finished run displays recorded states, steps and comments from an earlier definition", async ({ page }) => {
  const unknownStage = "work.review";
  const retiredWait = "gate:release";
  const storedComment = "The operator approved the original release.";
  const id = await seed.add({
    number: 312,
    title: "Historical release",
    historical: true,
    startedAt: START,
    comments: [
      {
        id: 1,
        author: "operator",
        body: storedComment,
        created_at: after(4 * MIN).toISOString(),
        from_factory: false,
      },
    ],
    history: [
      {
        state: unknownStage,
        at: after(MIN),
        tries: [
          {
            role: "verifier",
            model: "original-review-model",
            status: "succeeded",
            startedAt: after(MIN),
            finishedAt: after(2 * MIN),
          },
        ],
      },
      { state: retiredWait, at: after(3 * MIN), reason: "Release decision recorded" },
      { state: "AWAIT_PLAN_APPROVAL", at: after(5 * MIN), reason: "Waiting for plan review" },
      { state: "DONE", at: after(6 * MIN), reason: "Released" },
    ],
  });

  await openRun(page, id);
  const phases = page.getByRole("list", { name: "Phases" });
  await expect(phases.getByText(unknownStage, { exact: true }).first()).toBeVisible();
  await expect(phases.getByText(retiredWait, { exact: true }).first()).toBeVisible();
  const response = await page.request.get(`/api/dashboard/runs/${id}`);
  expect(await response.json()).toMatchObject({
    readOnly: true,
    phases: expect.arrayContaining([
      expect.objectContaining({ state: unknownStage, kind: "historical" }),
      expect.objectContaining({ state: retiredWait, kind: "historical" }),
    ]),
  });
  await phases.getByRole("button", { name: `${unknownStage} workers` }).click();
  const worker = phases.getByRole("group", { name: /, original-review-model$/ });
  await expect(worker.getByRole("button", { name: /try 1/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Restart" })).toHaveCount(0);
  await page.getByRole("button", { name: "Create Thread" }).click();
  const conversation = page.getByRole("list", { name: "Run milestones and conversation" });
  await expect(conversation).toContainText(`${unknownStage} → ${retiredWait}`);
  await expect(conversation).toContainText("AWAIT_PLAN_APPROVAL");
  await expect(conversation).toContainText(storedComment);
  await expect(page.getByRole("region", { name: "Prompt" })).toHaveCount(0);
  await expect(page.getByRole("textbox")).toHaveCount(0);
});

test("an unmarked run with current Stage names offers history and refuses run actions", async ({ page }) => {
  const id = await seed.add({
    number: 313,
    title: "Escalated before the cutover",
    historical: true,
    startedAt: START,
    resumeState: "implement",
    history: [
      { state: "triage", at: after(MIN) },
      { state: "implement", at: after(2 * MIN) },
      { state: "ESCALATED", at: after(3 * MIN) },
    ],
  });
  await openRun(page, id);
  await expect(page.getByRole("button", { name: /^(Continue|Retry|Restart)$/ })).toHaveCount(0);

  const threadId = await createThread(page, FACTORY_NAME, id);
  await page.goto(`/factories/${FACTORY_NAME}/threads/${threadId}`);
  await expect(milestones(page)).toHaveText([
    /^RECEIVED/,
    /^RECEIVED → triage/,
    /^triage → implement/,
    /^implement → ESCALATED/,
  ]);
  await expect(page.getByRole("textbox")).toHaveCount(0);

  const responses = await Promise.all([
    ...["continue", "retry", "restart"].map((action) =>
      page.request.post(`/api/dashboard/runs/${id}/${action}`, { data: {} }),
    ),
    page.request.post(`/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}/follow-ups`, {
      data: { text: "Can you keep working?" },
    }),
  ]);
  const errors = await Promise.all(responses.map(async (response) => [response.status(), await response.json()]));
  expect(errors).toEqual(Array.from({ length: 4 }, () => [409, { error: `run ${id} is read only` }]));
});

test("an unmarked run still open can only be cancelled", async ({ page }) => {
  const id = await seed.add({
    number: 314,
    title: "Open before the cutover",
    historical: true,
    startedAt: START,
    history: [
      { state: "triage", at: after(MIN) },
      { state: "implement", at: after(2 * MIN) },
    ],
  });
  await openRun(page, id);
  const header = page.getByRole("region", { name: "Run summary" });
  await expect(header.getByRole("button", { name: "Cancel", exact: true })).toBeEnabled();
  for (const name of ["Stop", "Continue", "Restart"])
    await expect(header.getByRole("button", { name, exact: true })).toBeDisabled();

  const refused = await page.request.post(`/api/dashboard/runs/${id}/stop`, { data: {} });
  expect(refused.status()).toBe(409);
  await header.getByRole("button", { name: "Cancel", exact: true }).click();

  await expect(header).toContainText("Cancelled");
  await expect(header.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
});
