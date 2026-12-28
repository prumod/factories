import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { issueUrl, prUrl, Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, SECOND_FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const ago = (ms: number) => new Date(Date.now() - ms);
const MIN = 60_000;
const HOUR = 60 * MIN;

async function openRuns(page: Page, path = "/runs") {
  await page.goto(path);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
}

const row = (page: Page, title: string) => page.getByRole("row").filter({ hasText: title });

test("runs appear newest first with issue, state, start time and duration", async ({ page }) => {
  const started = ago(3 * HOUR);
  await seed.add({
    number: 11,
    title: "Oldest run",
    state: "OPEN_PR",
    done: true,
    prUrl: prUrl(21),
    startedAt: started,
    enteredAt: new Date(started.getTime() + 12 * MIN + 5000),
  });
  await seed.add({
    number: 12,
    title: "Middle run",
    state: "REJECTED",
    startedAt: ago(2 * HOUR),
    enteredAt: ago(2 * HOUR - 90_000),
  });
  await seed.add({ number: 13, title: "Newest run", state: "implement", startedAt: ago(10 * MIN) });

  await openRuns(page);

  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Newest run");
  await expect(rows.nth(1)).toContainText("Middle run");
  await expect(rows.nth(2)).toContainText("Oldest run");

  const oldest = row(page, "Oldest run");
  await expect(oldest).toContainText("#11");
  await expect(oldest).toContainText("Succeeded");
  await expect(oldest.locator("time")).toHaveAttribute("datetime", started.toISOString());
  await expect(oldest.locator("time")).not.toBeEmpty();
  await expect(oldest).toContainText("12m 5s");
  await expect(row(page, "Middle run")).toContainText("1m 30s");
  // A run still going has been going since it started.
  await expect(row(page, "Newest run")).toContainText(/1\dm \d+s|\d+m/);
});

test("each state class is visually distinct and labelled", async ({ page }) => {
  const expectations = [
    { title: "A running run", state: "implement", label: "Running" },
    { title: "A run awaiting an answer", state: "AWAIT_ANSWER", label: "Waiting on a human" },
    { title: "A run awaiting approval", state: "AWAIT_GATE", label: "Waiting on a human" },
    { title: "A succeeded run", state: "OPEN_PR", label: "Succeeded", done: true },
    { title: "A rejected run", state: "REJECTED", label: "Rejected" },
    { title: "An escalated run", state: "ESCALATED", label: "Escalated" },
  ];
  for (const [i, expected] of expectations.entries())
    await seed.add({
      number: 30 + i,
      title: expected.title,
      state: expected.state,
      done: expected.done,
      prUrl: expected.done ? prUrl(40) : undefined,
      startedAt: ago((i + 1) * HOUR),
    });

  await openRuns(page);

  // What the eye tells apart: the badge's icon and its colour.
  const looks = new Map<string, string>();
  for (const expected of expectations) {
    const badge = row(page, expected.title).getByText(expected.label, { exact: true });
    await expect(badge).toBeVisible();
    const look = await badge.evaluate(
      (el) =>
        `${
          el
            .querySelector("svg")!
            .getAttribute("class")!
            .match(/lucide-[a-z0-9-]+/)![0]
        } ${getComputedStyle(el).color}`,
    );
    if (looks.has(expected.label)) expect(look, expected.title).toBe(looks.get(expected.label));
    looks.set(expected.label, look);
  }
  expect(new Set(looks.values()).size).toBe(5);
  expect(new Set([...looks.values()].map((l) => l.split(" ")[0])).size).toBe(5);
});

test("filtering by each state class shows only matching runs, and the filter is in the URL", async ({ page }) => {
  const runs = [
    { title: "Busy run", state: "verify", filter: "running", label: "Running" },
    { title: "Asking run", state: "AWAIT_ANSWER", filter: "waiting", label: "Waiting on a human" },
    { title: "Approval run", state: "AWAIT_GATE", filter: "waiting", label: "Waiting on a human" },
    { title: "Finished run", state: "OPEN_PR", done: true, filter: "succeeded", label: "Succeeded" },
    { title: "Turned-down run", state: "REJECTED", filter: "rejected", label: "Rejected" },
    { title: "Failed run", state: "ESCALATED", filter: "escalated", label: "Escalated" },
  ];
  for (const [i, r] of runs.entries())
    await seed.add({
      number: 51 + i,
      title: r.title,
      state: r.state,
      done: r.done,
      prUrl: r.done ? prUrl(99) : undefined,
      startedAt: ago((i + 1) * HOUR),
    });
  await openRuns(page);
  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(runs.length);
  const select = page.getByLabel("Filter by state");

  for (const wanted of runs) {
    await select.selectOption({ label: wanted.label });
    const matching = runs.filter((r) => r.filter === wanted.filter);
    await expect(rows).toHaveCount(matching.length);
    for (const r of runs) await expect(row(page, r.title)).toHaveCount(r.filter === wanted.filter ? 1 : 0);
    await expect(page).toHaveURL(new RegExp(`/runs\\?state=${wanted.filter}$`));
  }

  // The URL is the filter: a reload keeps it.
  await page.reload();
  await expect(row(page, "Failed run")).toBeVisible();
  await expect(rows).toHaveCount(1);

  await select.selectOption({ label: "All states" });
  await expect(rows).toHaveCount(runs.length);
});

test("runs of every factory share the list; each row names its factory, and the factory filter is in the URL", async ({
  page,
}) => {
  await seed.add({ number: 31, title: "First factory run", state: "implement", startedAt: ago(20 * MIN) });
  await seed.add({
    number: 32,
    title: "Second factory run",
    factory: SECOND_FACTORY_NAME,
    state: "triage",
    startedAt: ago(10 * MIN),
  });

  await openRuns(page);
  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(2);
  await expect(row(page, "First factory run")).toContainText(FACTORY_NAME);
  await expect(row(page, "Second factory run")).toContainText(SECOND_FACTORY_NAME);

  await page.getByRole("combobox", { name: "Filter by factory" }).selectOption(SECOND_FACTORY_NAME);
  await expect(page).toHaveURL(new RegExp(`/runs\\?factory=${SECOND_FACTORY_NAME}$`));
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Second factory run");

  await page.reload();
  await expect(rows).toHaveCount(1);
  await expect(page.getByRole("combobox", { name: "Filter by factory" })).toHaveValue(SECOND_FACTORY_NAME);
});

test("issue and PR links point at GitHub", async ({ page }) => {
  await seed.add({ number: 61, title: "Run with a PR", state: "OPEN_PR", prUrl: prUrl(72), startedAt: ago(1 * HOUR) });
  await seed.add({ number: 62, title: "Run without a PR", state: "plan", startedAt: ago(2 * HOUR) });
  await openRuns(page);

  const withPr = row(page, "Run with a PR");
  await expect(withPr.getByRole("link", { name: "Issue #61" })).toHaveAttribute("href", issueUrl(61));
  await expect(withPr.getByRole("link", { name: "PR #72" })).toHaveAttribute("href", prUrl(72));

  const without = row(page, "Run without a PR");
  await expect(without.getByRole("link", { name: "Issue #62" })).toHaveAttribute("href", issueUrl(62));
  await expect(without.getByRole("link", { name: /^PR/ })).toHaveCount(0);
});

test("a run that changes state in the database updates on screen without a reload", async ({ page }) => {
  const id = await seed.add({ number: 71, title: "Moving run", state: "AWAIT_ANSWER", startedAt: ago(1 * HOUR) });
  await openRuns(page);
  await expect(row(page, "Moving run")).toContainText("Waiting on a human");
  // Anything set on the page is gone after a reload.
  await page.evaluate(() => ((window as any).loadedOnce = true));

  await seed.move(id, "triage", "the author answered");
  await expect(row(page, "Moving run")).toContainText("Running", { timeout: 15_000 });
  await expect(row(page, "Moving run")).not.toContainText("Waiting on a human");

  await seed.add({ number: 72, title: "Arriving run", state: "RECEIVED", startedAt: ago(1000) });
  await expect(row(page, "Arriving run")).toBeVisible({ timeout: 15_000 });
  expect(await page.evaluate(() => (window as any).loadedOnce)).toBe(true);
});

test("fix attempts show on runs that looped between IMPLEMENT and VERIFY, finished or not", async ({ page }) => {
  await seed.add({ number: 81, title: "Struggling run", state: "implement", fixAttempts: 2, startedAt: ago(1 * HOUR) });
  await seed.add({
    number: 83,
    title: "Struggled run",
    state: "ESCALATED",
    fixAttempts: 3,
    startedAt: ago(3 * HOUR),
    enteredAt: ago(2 * HOUR),
  });
  await seed.add({
    number: 84,
    title: "Struggled once run",
    state: "OPEN_PR",
    done: true,
    prUrl: prUrl(85),
    fixAttempts: 1,
    startedAt: ago(5 * HOUR),
    enteredAt: ago(4 * HOUR),
  });
  await seed.add({ number: 82, title: "Smooth run", state: "implement", startedAt: ago(6 * HOUR) });
  await openRuns(page);
  await expect(row(page, "Struggling run")).toContainText("2 fix attempts");
  await expect(row(page, "Struggled run")).toContainText("3 fix attempts");
  await expect(row(page, "Struggled once run")).toContainText("1 fix attempt");
  await expect(row(page, "Smooth run")).not.toContainText("fix attempt");
});

test("no runs shows the empty state", async ({ page }) => {
  await openRuns(page);
  await expect(page.getByText("No runs yet")).toBeVisible();
  await expect(page.getByRole("row").filter({ has: page.getByRole("cell") })).toHaveCount(0);
});

test("clicking anywhere on a row opens the run's page without reloading", async ({ page }) => {
  const id = await seed.add({ number: 91, title: "Clickable run", state: "plan", startedAt: ago(1 * HOUR) });
  await openRuns(page);
  await page.evaluate(() => ((window as any).loadedOnce = true));

  // The "Started" cell holds no link.
  await row(page, "Clickable run").locator("time").click();

  await expect(page).toHaveURL(`/runs/${id}`);
  expect(await page.evaluate(() => (window as any).loadedOnce)).toBe(true);
});

async function seedMany(count: number, make: (index: number) => Parameters<Seed["add"]>[0]) {
  const batchSize = 25;
  for (let start = 0; start < count; start += batchSize) {
    const batch = Array.from({ length: Math.min(batchSize, count - start) }, (_, offset) =>
      seed.add(make(start + offset)),
    );
    await Promise.all(batch);
  }
}

test("loads the newest 100 runs first and reaches every older run via Load more", async ({ page }) => {
  await seedMany(125, (index) => ({
    number: 1000 + index,
    title: `Paged run #${index + 1}`,
    state: "OPEN_PR",
    done: true,
    startedAt: ago((125 - index) * MIN),
    enteredAt: ago((125 - index) * MIN - 5000),
  }));

  await openRuns(page);
  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  const loadMore = page.getByRole("button", { name: "Load more" });

  await expect(rows).toHaveCount(100);
  await expect(rows.first()).toContainText("Paged run #125");
  await expect(loadMore).toBeVisible();

  await loadMore.click();

  await expect(rows).toHaveCount(125);
  await expect(rows.last()).toContainText("Paged run #1");
  await expect(loadMore).toHaveCount(0);
});

test("server-side state and factory filters reach an old run beyond the first page and preserve empty states", async ({
  page,
}) => {
  await seed.add({
    number: 2000,
    title: "Old escalated beta run",
    factory: SECOND_FACTORY_NAME,
    state: "ESCALATED",
    startedAt: ago(200 * MIN),
    enteredAt: ago(199 * MIN),
  });
  await seedMany(104, (index) => ({
    number: 2001 + index,
    title: `Recent done run #${index + 1}`,
    state: "OPEN_PR",
    done: true,
    startedAt: ago((104 - index) * MIN),
    enteredAt: ago((104 - index) * MIN - 5000),
  }));

  await openRuns(page);
  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(100);
  await expect(row(page, "Old escalated beta run")).toHaveCount(0);

  await page.getByLabel("Filter by state").selectOption({ label: "Escalated" });
  await expect(rows).toHaveCount(1);
  await expect(row(page, "Old escalated beta run")).toBeVisible();

  await page.getByLabel("Filter by state").selectOption({ label: "Rejected" });
  await expect(rows).toHaveCount(0);
  await expect(page.getByText("No runs match")).toBeVisible();

  await page.getByLabel("Filter by state").selectOption({ label: "All states" });
  await page.getByLabel("Filter by factory").selectOption(SECOND_FACTORY_NAME);
  await expect(rows).toHaveCount(1);
  await expect(row(page, "Old escalated beta run")).toBeVisible();
});

test("polling keeps loaded pages without duplicates and recovers after a dropped connection", async ({ page }) => {
  await seedMany(110, (index) => ({
    number: 3000 + index,
    title: `Polled run #${index + 1}`,
    state: "OPEN_PR",
    done: true,
    startedAt: ago((110 - index) * MIN),
    enteredAt: ago((110 - index) * MIN - 5000),
  }));
  const activeId = await seed.add({
    number: 3200,
    title: "Live active run",
    state: "AWAIT_ANSWER",
    startedAt: ago(30_000),
  });

  await openRuns(page);
  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(100);

  await page.getByRole("button", { name: "Load more" }).click();
  await expect(rows).toHaveCount(111);

  // Move an existing run and add a new run: poll updates in place without losing loaded pages or duplicating rows.
  await seed.move(activeId, "implement", "answered");
  await seed.add({ number: 3201, title: "Brand new polled run", state: "RECEIVED", startedAt: ago(1000) });

  await expect(row(page, "Brand new polled run")).toBeVisible({ timeout: 15_000 });
  await expect(row(page, "Live active run")).toContainText("Running", { timeout: 15_000 });
  await expect(rows).toHaveCount(112);

  // Simulate a dropped connection during polling: existing rows stay visible, then recover when connection returns.
  let droppedPolls = 0;
  await page.route("**/api/dashboard/runs*", (route) => {
    droppedPolls += 1;
    return route.abort("failed");
  });
  await expect.poll(() => droppedPolls, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
  await expect(rows).toHaveCount(112);

  await page.unroute("**/api/dashboard/runs*");
  await seed.add({ number: 3202, title: "Recovered after drop", state: "RECEIVED", startedAt: ago(500) });
  await expect(row(page, "Recovered after drop")).toBeVisible({ timeout: 15_000 });
  await expect(rows).toHaveCount(113);
});

test("polling refreshes older runs loaded via Load more and removes ones that leave a state filter", async ({
  page,
}) => {
  const olderStoppedId = await seed.add({
    number: 4001,
    title: "Older stopped run",
    state: "STOPPED",
    startedAt: ago(200 * MIN),
    enteredAt: ago(199 * MIN),
  });
  const olderWaitingId = await seed.add({
    number: 4002,
    title: "Older waiting run",
    state: "AWAIT_ANSWER",
    startedAt: ago(198 * MIN),
    enteredAt: ago(197 * MIN),
  });
  await seedMany(103, (index) => ({
    number: 4010 + index,
    title: `Newer filler #${index + 1}`,
    state: "OPEN_PR",
    done: true,
    startedAt: ago((103 - index) * MIN),
    enteredAt: ago((103 - index) * MIN - 5000),
  }));

  await openRuns(page);
  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(100);
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(rows).toHaveCount(105);

  await seed.move(olderStoppedId, "implement", "continued");
  await seed.move(olderWaitingId, "CANCELLED", "cancelled");

  await expect(row(page, "Older stopped run")).toContainText("Running", { timeout: 15_000 });
  await expect(row(page, "Older waiting run")).toContainText("Cancelled", { timeout: 15_000 });
});

test("under a state filter, an older loaded run that changes state disappears on the next poll", async ({ page }) => {
  const oldestStoppedId = await seed.add({
    number: 4200,
    title: "Oldest stopped filtered run",
    state: "STOPPED",
    startedAt: ago(250 * MIN),
    enteredAt: ago(249 * MIN),
  });
  await seedMany(101, (index) => ({
    number: 4201 + index,
    title: `Stopped filtered run #${index + 1}`,
    state: "STOPPED",
    startedAt: ago((101 - index) * MIN),
    enteredAt: ago((101 - index) * MIN - 5000),
  }));

  await openRuns(page, "/runs?state=stopped");
  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(100);
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(rows).toHaveCount(102);
  await expect(row(page, "Oldest stopped filtered run")).toBeVisible();

  await seed.move(oldestStoppedId, "CANCELLED", "cancelled");

  await expect(row(page, "Oldest stopped filtered run")).toHaveCount(0, { timeout: 15_000 });
  await expect(rows).toHaveCount(101);
});

test("failed Load more shows an error and lets the user retry", async ({ page }) => {
  await seedMany(115, (index) => ({
    number: 5000 + index,
    title: `Retryable run #${index + 1}`,
    state: "OPEN_PR",
    done: true,
    startedAt: ago((115 - index) * MIN),
    enteredAt: ago((115 - index) * MIN - 5000),
  }));

  await openRuns(page);
  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(100);

  let failNext = true;
  await page.route("**/api/dashboard/runs?*limit=200*", (route) => {
    if (failNext) {
      failNext = false;
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
    }
    return route.continue();
  });

  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(rows).toHaveCount(100);

  await page.getByRole("button", { name: /Load more|Try again|Retry/i }).click();
  await expect(rows).toHaveCount(115);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("when more than 100 new runs arrive during a disconnect, the longer list has no gap", async ({ page }) => {
  await seedMany(110, (index) => ({
    number: 6000 + index,
    title: `Initial run #${index + 1}`,
    state: "OPEN_PR",
    done: true,
    startedAt: ago((300 - index) * MIN),
    enteredAt: ago((300 - index) * MIN - 5000),
  }));

  await openRuns(page);
  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(100);
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(rows).toHaveCount(110);

  // Pause polls while 105 brand-new runs arrive, so the next head page has zero overlap with the old list.
  await page.route("**/api/dashboard/runs*", (route) => route.abort("failed"));
  await seedMany(105, (index) => ({
    number: 6200 + index,
    title: `Burst run #${index + 1}`,
    state: "OPEN_PR",
    done: true,
    startedAt: ago((110 - index) * MIN),
    enteredAt: ago((110 - index) * MIN - 5000),
  }));
  await page.unroute("**/api/dashboard/runs*");

  await expect(rows.first()).toContainText("Burst run #105", { timeout: 15_000 });
  await expect(rows).toHaveCount(200);
  await expect(rows.nth(99)).toContainText("Burst run #6");
  await expect(rows.nth(104)).toContainText("Burst run #1");
  await expect(rows.nth(105)).toContainText("Initial run #110");
});

test("a slow Load more that ends after a burst of new runs leaves no gap", async ({ page }) => {
  await seedMany(210, (index) => ({
    number: 7000 + index,
    title: `Early run #${index + 1}`,
    state: "OPEN_PR",
    done: true,
    startedAt: ago((500 - index) * MIN),
    enteredAt: ago((500 - index) * MIN - 5000),
  }));
  await openRuns(page);
  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(100);

  // The reply to Load more is read before the burst and delivered after it.
  const deferred = () => {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve: () => resolve() };
  };
  const burst = deferred();
  const held = deferred();
  await page.route(
    "**/api/dashboard/runs?*limit=200*",
    async (route) => {
      const response = await route.fetch();
      held.resolve();
      await burst.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Load more" }).click();
  await held.promise;
  await seedMany(105, (index) => ({
    number: 7300 + index,
    title: `Late run #${index + 1}`,
    state: "OPEN_PR",
    done: true,
    startedAt: ago((110 - index) * MIN),
    enteredAt: ago((110 - index) * MIN - 5000),
  }));
  await expect(rows.first()).toContainText("Late run #105", { timeout: 15_000 });
  burst.resolve();

  await expect(rows).toHaveCount(200, { timeout: 15_000 });
  await expect(rows.first()).toContainText("Late run #105", { timeout: 15_000 });
  await expect(rows.nth(104)).toContainText("Late run #1");
  await expect(rows.nth(105)).toContainText("Early run #210");
});

test("a Load more reply older than the last poll is refreshed at once, not at the next poll", async ({ page }) => {
  await seedMany(110, (index) => ({
    number: 7600 + index,
    title: `Early run #${index + 1}`,
    state: "OPEN_PR",
    done: true,
    startedAt: ago((500 - index) * MIN),
    enteredAt: ago((500 - index) * MIN - 5000),
  }));
  await openRuns(page);
  const rows = page.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(100);

  // The reply to Load more is read before the new run and delivered after the poll that shows it.
  let markRead = () => {};
  let release = () => {};
  const read = new Promise<void>((resolve) => {
    markRead = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    "**/api/dashboard/runs?*limit=200*",
    async (route) => {
      const response = await route.fetch();
      markRead();
      await released;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Load more" }).click();
  await read;
  await seed.add({ number: 7800, title: "Late run", state: "OPEN_PR", done: true, startedAt: ago(MIN) });
  await expect(rows.first()).toContainText("Late run", { timeout: 15_000 });

  // The next poll comes 3 seconds after the longer list shows, so an earlier request is the refresh.
  const refresh = page.waitForRequest((request) => request.url().includes("limit=200"), { timeout: 2500 });
  release();
  await refresh;
  await expect(rows).toHaveCount(111);
  await expect(rows.first()).toContainText("Late run");
});
