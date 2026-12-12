import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, SECRET_VALUE, FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

test.describe.configure({ mode: "serial" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const ago = (ms: number) => new Date(Date.now() - ms);
const HOUR = 3_600_000;

async function open(page: Page) {
  await page.goto("/factories/e2e-factory/automations");
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: "Automations", level: 1 })).toBeVisible();
}

const automation = (page: Page, name: string) => page.getByRole("region", { name });

test("each automation shows its trigger, its filters and the instruction the foreman receives", async ({ page }) => {
  const bodies: Array<string> = [];
  page.on("response", async (r) => {
    if (r.url().includes("/api/dashboard/factories/e2e-factory/automations")) bodies.push(await r.text());
  });
  await open(page);

  await expect(page.getByRole("region")).toHaveCount(2);
  const main = automation(page, "issue-assigned");
  await expect(main.getByRole("heading", { name: "issue-assigned", level: 2 })).toBeVisible();
  await expect(main).toContainText("GitHub");
  await expect(main).toContainText("Issue assigned");
  const filter = (region: ReturnType<typeof automation>, term: string) =>
    region
      .getByRole("listitem")
      .filter({ has: page.getByRole("term").filter({ hasText: new RegExp(`^${term}$`) }) })
      .getByRole("definition");
  await expect(filter(main, "Repositories")).toHaveText("example-org/example-repo");
  await expect(filter(main, "Assignees")).toHaveText("e2e-assignee");
  await expect(filter(main, "Labels")).toHaveText("e2e-label");
  await expect(main).toContainText("A maintainer assigned an issue carrying this factory's routing label");
  await expect(main).not.toContainText("MIT License");
  // The instruction reflows: the source's hard line breaks are not drawn.
  const paragraph = main.getByText("A maintainer assigned an issue carrying this factory's routing label");
  expect(await paragraph.innerText()).not.toContain("\n");

  const other = automation(page, "label-bug");
  await expect(filter(other, "Repositories")).toHaveText("example-org/example-repo, example-org/other-repo");
  await expect(filter(other, "Assignees")).toHaveText("alice, bob");
  await expect(filter(other, "Labels")).toHaveText("bug, urgent");
  await expect(filter(other, "Authors")).toHaveText("Any");
  await expect(filter(other, "Excluded labels")).toHaveCount(0);
  await expect(filter(main, "Excluded labels")).toHaveCount(0);
  await expect(other).toContainText("Fix the bug the issue describes.");

  expect(bodies.length).toBeGreaterThan(0);
  for (const body of bodies) expect(body).not.toContain(SECRET_VALUE);
  expect(await page.content()).not.toContain(SECRET_VALUE);
});

// The fixture definition is v1alpha2, which has no not_in; a 0.1 filter's exclusions come from the endpoint.
test("an automation's excluded values show apart from the values it matches", async ({ page }) => {
  await page.route("**/api/dashboard/factories/e2e-factory/automations", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const automations = body.automations.map((a: { name: string; filter: Record<string, unknown> }) =>
      a.name === "label-bug"
        ? {
            ...a,
            filter: {
              ...a.filter,
              exclude: { repositories: [], assignees: [], labels: ["wontfix"], authors: ["mallory"] },
            },
          }
        : a,
    );
    await route.fulfill({ response, json: { ...body, automations } });
  });
  await open(page);

  const filter = (term: string) =>
    automation(page, "label-bug")
      .getByRole("listitem")
      .filter({ has: page.getByRole("term").filter({ hasText: new RegExp(`^${term}$`) }) })
      .getByRole("definition");
  await expect(filter("Labels")).toHaveText("bug, urgent");
  await expect(filter("Excluded labels")).toHaveText("wontfix");
  await expect(filter("Excluded authors")).toHaveText("mallory");
  await expect(filter("Authors")).toHaveText("Any");
  await expect(filter("Excluded assignees")).toHaveCount(0);
});

test("each automation lists the runs it started, as recorded on the run", async ({ page }) => {
  await seed.add({
    number: 71,
    title: "Assigned first",
    state: "implement",
    startedAt: ago(3 * HOUR),
    automation: "issue-assigned",
  });
  await seed.add({
    number: 72,
    title: "Assigned second",
    state: "REJECTED",
    startedAt: ago(2 * HOUR),
    automation: "issue-assigned",
  });
  await seed.add({
    number: 73,
    title: "A bug",
    state: "NEEDS_INFO",
    startedAt: ago(1 * HOUR),
    automation: "label-bug",
  });
  await seed.add({
    number: 74,
    title: "Started by nobody listed",
    state: "implement",
    startedAt: ago(HOUR / 2),
    automation: "removed-automation",
  });

  await open(page);

  const main = automation(page, "issue-assigned");
  const rows = main.getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Assigned second");
  await expect(rows.nth(0)).toContainText("Rejected");
  await expect(rows.nth(1)).toContainText("Assigned first");
  await expect(rows.nth(1)).toContainText("Running");
  await expect(main).not.toContainText("A bug");

  const other = automation(page, "label-bug");
  await expect(other.getByRole("row").filter({ has: page.getByRole("cell") })).toHaveCount(1);
  await expect(other).toContainText("A bug");
  await expect(other).toContainText("Waiting on a human");
  await expect(page.getByText("Started by nobody listed")).toHaveCount(0);

  await rows.nth(1).getByRole("link", { name: "Assigned first" }).click();
  await expect(page).toHaveURL(/\/runs\/run-e2e-71-/);
});

test("an automation that started no run says so", async ({ page }) => {
  await open(page);
  await expect(automation(page, "label-bug")).toContainText("No runs yet");
  await expect(automation(page, "label-bug").getByRole("table")).toHaveCount(0);
});

test("the Automations item in the sidebar is the current page and every route needs a session", async ({
  page,
  request,
}) => {
  await open(page);
  await expect(
    page
      .getByRole("navigation")
      .getByRole("list", { name: FACTORY_NAME })
      .getByRole("link", { name: "Automations", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  for (const path of [
    "/api/dashboard/factories/e2e-factory/workers",
    "/api/dashboard/factories/e2e-factory/workers/implementer",
    "/api/dashboard/factories/e2e-factory/automations",
  ]) {
    expect((await request.get(path)).status()).toBe(401);
  }
});
