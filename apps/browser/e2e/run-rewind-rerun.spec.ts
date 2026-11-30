import { expect, test } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, INSTALLATION_ID, OTHER, workerBaseUrl, workerDatabaseUrl } from "./world";

// The runs share one database: this file's tests take turns.
test.describe.configure({ mode: "serial" });
test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const MIN = 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const after = (from: Date, ms: number) => new Date(from.getTime() + ms);

/** A run in IMPLEMENT that went through TRIAGE, PLAN and a plan approval: three reached steps and a wait row. */
function implementingRun(number: number, title: string) {
  const start = ago(60 * MIN);
  return {
    number,
    title,
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN), reason: "labelled issue" },
      { state: "plan", at: after(start, 3 * MIN), reason: "triage accepted" },
      { state: "AWAIT_PLAN_APPROVAL", at: after(start, 10 * MIN), reason: "high risk plan" },
      { state: "implement", at: after(start, 40 * MIN), reason: "plan approved", attempt: 1 },
    ],
  };
}

/** Open the Runs list, signing in on the way, and click the run's title. */
async function openFromRunsList(page: Page, title: string, id: string) {
  await page.goto("/runs");
  await signInOnGitHub(page, ALLOWED.login);
  await page.getByRole("link", { name: title }).click();
  await expect(page).toHaveURL(`/runs/${id}`);
}

const summary = (page: Page) => page.getByRole("region", { name: "Run summary" });
/** The timeline row of one phase, by its label (the list item is named by its phase). */
const phaseRow = (page: Page, label: string) =>
  page.getByRole("list", { name: "Phases" }).getByRole("listitem", { name: label, exact: true });

test("Rewind and Rerun appear only on reached step rows, not on the queue or the plan-approval wait", async ({
  page,
}) => {
  const id = await seed.add(implementingRun(301, "Step controls run"));

  await openFromRunsList(page, "Step controls run", id);

  // state verification: each reached step row shows both controls; the queue and the wait row show none.
  for (const label of ["Triage", "Plan", "Implement"]) {
    await expect(phaseRow(page, label).getByRole("button", { name: `Rewind to ${label}`, exact: true })).toBeVisible();
    await expect(phaseRow(page, label).getByRole("button", { name: `Rerun from ${label}`, exact: true })).toBeVisible();
  }
  // The stay bars are buttons too, so the controls are matched by their names.
  const controls = /^(Rewind|Rerun)/;
  await expect(phaseRow(page, "Queued").getByRole("button", { name: controls })).toHaveCount(0);
  await expect(phaseRow(page, "Plan approval").getByRole("button", { name: controls })).toHaveCount(0);
  // A step the run never reached has no row at all.
  await expect(phaseRow(page, "Verify")).toHaveCount(0);
});

test("Rewind and Rerun show only their icon, keep their names, and show a tooltip on hover and focus", async ({
  page,
}) => {
  const id = await seed.add(implementingRun(305, "Icon controls run"));

  await openFromRunsList(page, "Icon controls run", id);
  const rewind = phaseRow(page, "Plan").getByRole("button", { name: "Rewind to Plan", exact: true });
  const rerun = phaseRow(page, "Plan").getByRole("button", { name: "Rerun from Plan", exact: true });
  // Filtered by text, so a tooltip still animating out of the other control does not match.
  const tooltipText = (text: string) => page.getByRole("tooltip").filter({ hasText: text });

  // state verification: each control holds its icon and no text, and its tooltip describes it.
  await expect(rewind).toBeEmpty();
  await expect(rerun).toBeEmpty();
  await expect(rewind).toHaveAccessibleDescription("Rewind");
  await expect(rerun).toHaveAccessibleDescription("Rerun");

  // communication verification: hovering or keyboard-focusing a control shows its action.
  await rewind.hover();
  await expect(tooltipText("Rewind")).toHaveText("Rewind");
  await rerun.hover();
  await expect(tooltipText("Rerun")).toHaveText("Rerun");
  // Move the pointer off the controls, so the focus checks below cannot pass on the hover tooltip.
  await page.mouse.move(0, 0);
  await expect(tooltipText("Rerun")).toHaveCount(0);
  await rewind.focus();
  await page.keyboard.press("Tab");
  await expect(rerun).toBeFocused();
  await expect(tooltipText("Rerun")).toHaveText("Rerun");
  await page.keyboard.press("Shift+Tab");
  await expect(rewind).toBeFocused();
  await expect(tooltipText("Rewind")).toHaveText("Rewind");
});

test("pressing Rewind closes its tooltip while the pointer still rests on the button", async ({ page }) => {
  const id = await seed.add(implementingRun(306, "Rewind tooltip run"));

  await openFromRunsList(page, "Rewind tooltip run", id);
  const rewind = phaseRow(page, "Plan").getByRole("button", { name: "Rewind to Plan", exact: true });

  await rewind.hover();
  await expect(page.getByRole("tooltip").filter({ hasText: "Rewind" })).toHaveText("Rewind");
  await rewind.click();

  // result verification: the press runs the rewind, and the open tooltip closes with the pointer still on the button.
  await expect(summary(page)).toContainText("Stopped");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
});

test("pressing Rerun closes its tooltip while the pointer still rests on the button", async ({ page }) => {
  const id = await seed.add(implementingRun(307, "Rerun tooltip run"));

  await openFromRunsList(page, "Rerun tooltip run", id);
  const rerun = phaseRow(page, "Plan").getByRole("button", { name: "Rerun from Plan", exact: true });

  await rerun.hover();
  await expect(page.getByRole("tooltip").filter({ hasText: "Rerun" })).toHaveText("Rerun");
  await rerun.click();

  // result verification: the press runs the rerun, and the open tooltip closes with the pointer still on the button.
  await expect(summary(page)).toContainText("Running");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
});

test("Rewind to a reached step stops the run there, keeps its history and opens no issue comment", async ({ page }) => {
  const id = await seed.add(implementingRun(302, "Rewind the run"));

  await openFromRunsList(page, "Rewind the run", id);
  const header = summary(page);
  await expect(header).toContainText("implement");

  await page.getByRole("button", { name: "Rewind to Plan", exact: true }).click();

  // result verification: the run stops with PLAN as its resume target, its Implement row is kept, and no comment reaches the issue.
  await expect(header).toContainText("Stopped");
  await expect(header).toContainText("Resume at plan");
  await expect(phaseRow(page, "Implement")).toBeVisible();
  expect(await seed.issueComments(302)).toEqual([]);
});

test("Rerun from a reached step starts the run again at that step", async ({ page }) => {
  const id = await seed.add(implementingRun(303, "Rerun the run"));

  await openFromRunsList(page, "Rerun the run", id);
  const header = summary(page);
  await expect(header).toContainText("implement");

  await page.getByRole("button", { name: "Rerun from Plan", exact: true }).click();

  // result verification: the run is running at PLAN, not stopped and with no resume target, and no comment reaches the issue.
  await expect(header).toContainText("Running");
  await expect(header).toContainText("plan");
  await expect(header).not.toContainText("Stopped");
  await expect(header).not.toContainText("Resume at");
  expect(await seed.issueComments(303)).toEqual([]);
});

test("a Rewind sent after a concurrent state move shows inline conflict feedback and refreshes the summary", async ({
  page,
}) => {
  const id = await seed.add(implementingRun(304, "Conflict on rewind"));

  await openFromRunsList(page, "Conflict on rewind", id);
  const header = summary(page);
  await expect(header).toContainText("implement");

  // A move after the page loaded makes the page's state_seq stale.
  await seed.move(id, "verify", "candidate commit ready");
  await page.getByRole("button", { name: "Rewind to Plan", exact: true }).click();

  // communication verification: the factory's refusal reaches the owner as an alert, and the page shows the new state.
  await expect(page.getByRole("alert")).toContainText("changed state");
  await expect(header).toContainText("verify");
  await expect(header).not.toContainText("Stopped");
});

test.describe("step controls for a member", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(60_000);
  let deployment: Deployment;

  test.beforeAll(async () => {
    deployment = new Deployment();
    await deployment.start();
  });
  test.afterAll(async () => {
    await deployment.close();
  });
  test.beforeEach(async () => {
    await deployment.seed.reset();
    await deployment.seed.clearAccessRequests();
    deployment.setGitHub({ installations: { [INSTALLATION_ID]: ["acme/api"] } });
  });

  async function signInFresh(browser: Browser, login: string): Promise<Page> {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, login);
    return page;
  }

  test("an approved member sees the step controls on a reached step and rewinds the run", async ({ browser }) => {
    const member = await signInFresh(browser, OTHER.login);
    await expect(member).toHaveURL(/\/awaiting-approval$/);

    // The owner approves the member on the Access page.
    const owner = await signInFresh(browser, ALLOWED.login);
    await owner.getByRole("complementary").getByRole("link", { name: "Access", exact: true }).click();
    await expect(owner).toHaveURL(/\/access$/);
    await owner
      .getByRole("region", { name: "Pending" })
      .getByRole("listitem")
      .filter({ hasText: OTHER.login })
      .getByRole("button", { name: "Approve" })
      .click();
    await expect(owner.getByRole("region", { name: "Approved" })).toContainText(OTHER.login);
    await owner.context().close();

    const id = await deployment.seed.add(implementingRun(401, "Member rewinds"));

    // A pending sign-in leaves no session: the approved member signs in again.
    await member.goto(`${deployment.url}/runs`);
    await signInOnGitHub(member, OTHER.login);
    await expect(member).toHaveURL(/\/runs$/);
    await member.goto(`${deployment.url}/runs/${id}`);
    const header = member.getByRole("region", { name: "Run summary" });
    await expect(header).toContainText("implement");
    await expect(member.getByRole("button", { name: "Rerun from Triage", exact: true })).toBeEnabled();

    await member.getByRole("button", { name: "Rewind to Plan", exact: true }).click();

    // result verification: the member's rewind stops the run at PLAN, as the API reports it too.
    await expect(header).toContainText("Resume at plan");
    const run = await (await member.request.get(`${deployment.url}/api/dashboard/runs/${id}`)).json();
    expect(run.state).toBe("STOPPED");
    expect(run.resumeState).toBe("plan");
    await member.context().close();
  });
});
