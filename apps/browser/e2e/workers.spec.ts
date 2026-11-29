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
const MIN = 60_000;

async function open(page: Page, path: string, heading: string) {
  await page.goto(path);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: heading, exact: true, level: 1 })).toBeVisible();
}

test("the Workers list shows the foreman first, then the Stage Workers, each with its description, role and Stage", async ({
  page,
}) => {
  await open(page, "/factories/e2e-factory/workers", "Workers");

  const items = page.getByRole("list", { name: "Workers" }).getByRole("listitem");
  await expect(items).toHaveCount(5);
  await expect(items.nth(0)).toContainText("foreman");
  await expect(items.nth(0)).toContainText("Triages the issue and coordinates the run.");
  await expect(items.nth(0)).toContainText("FOREMAN");
  await expect(items.nth(0)).toContainText("triage");
  await expect(items.nth(1)).toContainText("planner");
  await expect(items.nth(1)).toContainText("SPEC");
  await expect(items.nth(1)).toContainText("plan");
  await expect(items.nth(2)).toContainText("implementer");
  await expect(items.nth(2)).toContainText("implement");
  // A Stage named like the role is not shown twice.
  await expect(items.nth(2).getByText(/^implement$/i)).toHaveCount(1);
  await expect(items.nth(3)).toContainText("reviewer");
  await expect(items.nth(3)).toContainText("REVIEW");
  await expect(items.nth(3)).toContainText("verify");
  await expect(items.nth(4)).toContainText("grader");
  await expect(items.nth(4)).toContainText("GRADER");
  await expect(items.nth(4)).toContainText("GRADE");

  const link = page.getByRole("link", { name: /implementer/ });
  await expect(link).not.toHaveAttribute("aria-disabled");
  await expect(
    page
      .getByRole("navigation")
      .getByRole("list", { name: FACTORY_NAME })
      .getByRole("link", { name: "Workers", exact: true }),
  ).toHaveAttribute("aria-current", "page");
});

test("a Worker opens from the list with the keyboard and its page has Settings, Prompt and Tries tabs", async ({
  page,
}) => {
  await open(page, "/factories/e2e-factory/workers", "Workers");

  await page.getByRole("link", { name: /implementer/ }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/workers\/implementer$/);
  await expect(page.getByRole("heading", { name: "implementer", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Workers", exact: true }).first()).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  await expect(page.getByText("Implements the scoped change in the target repository.")).toBeVisible();

  const tabs = page.getByRole("tablist", { name: "Worker views" }).getByRole("tab");
  await expect(tabs).toHaveText(["Settings", "Prompt", "Tries"]);
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  for (const tab of await tabs.all()) await expect(tab).not.toHaveAttribute("aria-disabled");

  await tabs.nth(0).focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.nth(1)).toBeFocused();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel")).toContainText("Write the code and its tests.");
  await page.keyboard.press("ArrowRight");
  await expect(tabs.nth(2)).toBeFocused();
  await expect(page.getByRole("tabpanel")).toContainText("No tries yet");
});

test("a Worker page shows model, effort, runner, skills, MCP servers and secret names, never a secret value", async ({
  page,
}) => {
  const bodies: Array<string> = [];
  page.on("response", async (r) => {
    if (r.url().includes("/api/dashboard/factories/e2e-factory/workers")) bodies.push(await r.text());
  });
  await open(page, "/factories/e2e-factory/workers/implementer", "implementer");

  const settings = page.getByRole("tabpanel");
  const field = (name: string) =>
    settings
      .getByRole("listitem")
      .filter({ has: page.getByRole("term").filter({ hasText: new RegExp(`^${name}$`) }) })
      .getByRole("definition");
  await expect(field("Worker role")).toHaveText("IMPLEMENT");
  await expect(field("Model")).toContainText("claude-e2e-default");
  await expect(field("Runner")).toContainText("linux-small");
  await expect(field("Effort")).toHaveText(/default/i);
  await expect(field("MCP servers")).toHaveText("None");
  await expect(field("Secrets")).toHaveText("CLAUDE_CODE_OAUTH_TOKEN");
  // Values the agent takes from workerDefaults say so.
  await expect(field("Model").getByText("Default", { exact: true })).toBeVisible();
  await expect(field("Runner").getByText("Default", { exact: true })).toBeVisible();

  // The agent's own skill replaces the repo-wide skill of its name.
  const skills = field("Skills").getByRole("listitem");
  await expect(skills).toHaveCount(6);
  await expect(skills.filter({ hasText: "local-check" })).toContainText("Only the implementer has this skill.");
  await expect(skills.filter({ has: page.getByText("plan", { exact: true }) })).toHaveCount(1);
  await expect(skills.filter({ has: page.getByText("plan", { exact: true }) })).toContainText(
    "The implementer's own plan skill.",
  );
  await expect(skills.filter({ has: page.getByText("plan", { exact: true }) })).toContainText("this Worker only");
  await expect(field("Skills")).not.toContainText("How to run the plan stage.");
  for (const skill of ["triage", "implement", "verify", "grade"])
    await expect(skills.filter({ has: page.getByText(skill, { exact: true }) })).toHaveCount(1);

  // The reviewer sets its own model, and uses the repo-wide plan skill.
  await page.goto("/factories/e2e-factory/workers/reviewer");
  await expect(field("Model")).toContainText("claude-e2e-review");
  await expect(field("Model").getByText("Default", { exact: true })).toHaveCount(0);
  await expect(field("Runner").getByText("Default", { exact: true })).toBeVisible();
  await expect(field("Skills")).not.toContainText("local-check");
  await expect(field("Skills")).toContainText("How to run the plan stage.");

  expect(bodies.length).toBeGreaterThan(0);
  for (const body of bodies) expect(body).not.toContain(SECRET_VALUE);
  expect(await page.content()).not.toContain(SECRET_VALUE);
  const list = await page.request.get("/api/dashboard/factories/e2e-factory/workers");
  expect(await list.text()).not.toContain(SECRET_VALUE);
});

test("the prompt tab shows the Worker's prompt", async ({ page }) => {
  await open(page, "/factories/e2e-factory/workers/reviewer", "reviewer");
  await page.getByRole("tab", { name: "Prompt" }).click();
  await expect(page.getByRole("tabpanel")).toContainText("Run the tests and review the diff.");
  // The licence comment in worker.md is not part of the prompt.
  await expect(page.getByRole("tabpanel")).not.toContainText("MIT License");
});

test("a Worker page lists its recent tries across runs with their outcome, newest first", async ({ page }) => {
  const a = ago(3 * 60 * MIN);
  const b = ago(60 * MIN);
  const token = `ghp_${"A1b2C3d4E5".repeat(4)}`;
  const first = await seed.add({
    number: 51,
    title: "Older run",
    startedAt: a,
    history: [
      {
        state: "triage",
        at: new Date(a.getTime() + MIN),
        tries: [
          {
            status: "succeeded",
            startedAt: new Date(a.getTime() + MIN),
            finishedAt: new Date(a.getTime() + 2 * MIN),
            outcome: {},
          },
        ],
      },
      {
        state: "implement",
        at: new Date(a.getTime() + 3 * MIN),
        tries: [
          {
            status: "failed",
            startedAt: new Date(a.getTime() + 3 * MIN),
            finishedAt: new Date(a.getTime() + 9 * MIN),
            error: `push refused for ${token}`,
          },
        ],
      },
    ],
  });
  await seed.add({
    number: 52,
    title: "Newer run",
    startedAt: b,
    history: [
      {
        state: "implement",
        at: new Date(b.getTime() + MIN),
        tries: [
          {
            status: "succeeded",
            startedAt: new Date(b.getTime() + MIN),
            finishedAt: new Date(b.getTime() + 5 * MIN),
            outcome: { summary: "done" },
          },
        ],
      },
      {
        state: "verify",
        at: new Date(b.getTime() + 6 * MIN),
        tries: [
          {
            status: "succeeded",
            startedAt: new Date(b.getTime() + 6 * MIN),
            finishedAt: new Date(b.getTime() + 8 * MIN),
            outcome: { verdict: "fail" },
          },
        ],
      },
    ],
  });
  const bodies: Array<string> = [];
  page.on("response", async (r) => {
    if (r.url().includes("/api/dashboard/factories/e2e-factory/workers")) bodies.push(await r.text());
  });

  await open(page, "/factories/e2e-factory/workers/implementer", "implementer");
  await page.getByRole("tab", { name: "Tries" }).click();

  const rows = page
    .getByRole("tabpanel")
    .getByRole("row")
    .filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Newer run");
  await expect(rows.nth(0)).toContainText("Succeeded");
  await expect(rows.nth(0)).toContainText("4m 0s");
  await expect(rows.nth(1)).toContainText("Older run");
  await expect(rows.nth(1)).toContainText("Failed");
  await expect(rows.nth(1)).toContainText("push refused for [REDACTED]");
  await expect(page.getByRole("tabpanel")).not.toContainText("fail");

  // The reviewer's rejected try is on the reviewer's page only.
  await page.goto("/factories/e2e-factory/workers/reviewer");
  await page.getByRole("tab", { name: "Tries" }).click();
  await expect(
    page
      .getByRole("tabpanel")
      .getByRole("row")
      .filter({ has: page.getByRole("cell") }),
  ).toHaveCount(1);
  await expect(page.getByRole("tabpanel")).toContainText("Rejected");

  // A row opens its try on the run page.
  await page.goto("/factories/e2e-factory/workers/implementer");
  await page.getByRole("tab", { name: "Tries" }).click();
  await page.getByRole("link", { name: "Older run" }).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${first}\\?try=`));

  for (const body of bodies) expect(body).not.toContain(token);
  expect(await page.content()).not.toContain(token);
});

test("the foreman's tries are its triage Stage; the planner's are its plan Stage", async ({ page }) => {
  const start = ago(30 * MIN);
  await seed.add({
    number: 61,
    title: "Triage me",
    startedAt: start,
    history: [
      {
        state: "triage",
        at: new Date(start.getTime() + MIN),
        tries: [
          {
            status: "succeeded",
            startedAt: new Date(start.getTime() + MIN),
            finishedAt: new Date(start.getTime() + 2 * MIN),
            outcome: {},
          },
        ],
      },
      {
        state: "plan",
        at: new Date(start.getTime() + 3 * MIN),
        tries: [
          {
            status: "succeeded",
            startedAt: new Date(start.getTime() + 3 * MIN),
            finishedAt: new Date(start.getTime() + 5 * MIN),
            outcome: {},
          },
        ],
      },
    ],
  });
  await open(page, "/factories/e2e-factory/workers/foreman", "foreman");
  await page.getByRole("tab", { name: "Tries" }).click();
  const rows = page
    .getByRole("tabpanel")
    .getByRole("row")
    .filter({ has: page.getByRole("cell") });
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("triage");
  await page.goto("/factories/e2e-factory/workers/planner");
  await page.getByRole("tab", { name: "Tries" }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("plan");
});

test("a Worker that is not in the definition has no page", async ({ page }) => {
  await open(page, "/factories/e2e-factory/workers/nobody", "Worker");
  await expect(page.getByText("There is no Worker with this name.")).toBeVisible();
});
