import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, LEAKED_TOKEN, SECOND_FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

test.describe.configure({ mode: "serial" });
test.use({ timezoneId: "UTC", locale: "en-US" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

async function open(page: Page, path: string, heading: string) {
  await page.goto(path);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: heading, exact: true, level: 1 })).toBeVisible();
}

test("the Stakes page shows all six states with schedule fields, grade history links, and deleted stake history", async ({
  page,
}) => {
  const t1 = new Date("2026-03-01T10:00:00Z");
  const t2 = new Date("2026-03-05T14:30:00Z");

  const run1 = await seed.add({
    number: 401,
    title: "Add user search endpoint",
    startedAt: t1,
    state: "OPEN_PR",
    done: true,
    attachments: [
      {
        stake: "review-rule",
        kind: "unaided",
        rule: "Use parameterized queries for every database call.",
        check: { run: "npm run check:queries" },
        attachedAt: t1,
        grade: "easy",
        violationCount: 0,
        citedLines: [],
        reason: "Used parameterized queries cleanly without hesitation.",
      },
      {
        stake: "retired-rule",
        kind: "unaided",
        rule: "Avoid legacy helpers.",
        check: "No legacy helper imports.",
        attachedAt: t1,
        grade: "good",
        violationCount: 0,
        citedLines: [],
        reason: "Followed the retired rule.",
      },
    ],
  });

  const run2 = await seed.add({
    number: 402,
    title: "Handle webhook retries",
    startedAt: t2,
    state: "OPEN_PR",
    done: true,
    attachments: [
      {
        stake: "relearning-rule",
        kind: "unaided",
        rule: "Log or rethrow errors in every async catch block.",
        check: "Avoid silent catch blocks in async handlers.",
        attachedAt: t2,
        grade: "again",
        violationCount: 2,
        citedLines: [
          { path: "src/webhooks.ts", line: 42 },
          { path: "src/webhooks.ts", line: 89 },
        ],
        reason: "Two catch blocks swallowed errors silently.",
      },
    ],
  });

  await seed.stakeSchedule({
    stake: "review-rule",
    phase: "review",
    gapDays: 14,
    easePercent: 265,
    lapses: 0,
    dueAt: new Date("2026-03-15T10:00:00Z"),
  });
  await seed.stakeSchedule({
    stake: "relearning-rule",
    phase: "relearning",
    gapDays: 2,
    easePercent: 230,
    lapses: 1,
    dueAt: new Date("2026-03-05T14:40:00Z"),
  });
  await seed.stakeSchedule({
    stake: "suspended-rule",
    phase: "review",
    gapDays: 7,
    easePercent: 250,
    lapses: 0,
    dueAt: new Date("2026-03-12T08:00:00Z"),
  });
  await seed.stakeSchedule({
    stake: "stuck-rule",
    phase: "relearning",
    gapDays: 1,
    easePercent: 130,
    lapses: 8,
    dueAt: new Date("2026-03-05T15:00:00Z"),
  });
  await seed.stakeSchedule({
    stake: "throwout-rule",
    phase: "review",
    gapDays: 60,
    easePercent: 280,
    lapses: 0,
    dueAt: new Date("2026-05-04T09:00:00Z"),
  });

  await open(page, `/factories/${FACTORY_NAME}/stakes`, "Stakes");

  const learning = page.getByRole("region", { name: "learning-rule", exact: true });
  await expect(learning).toContainText("Learning");
  await expect(learning).toContainText("0 days");
  await expect(learning).toContainText("250%");
  await expect(learning).toContainText("Next run");
  await expect(learning).toContainText("No grades yet.");

  const review = page.getByRole("region", { name: "review-rule", exact: true });
  await expect(review).toContainText("Review");
  await expect(review).toContainText("14 days");
  await expect(review).toContainText("265%");
  await expect(review.locator("time").first()).toHaveText("Mar 15, 10:00");
  await expect(review).toContainText("Easy");
  await expect(review).toContainText("Used parameterized queries cleanly without hesitation.");
  const reviewRunLink = review.getByRole("link", { name: "Add user search endpoint" });
  await expect(reviewRunLink).toHaveAttribute("href", `/runs/${run1}`);

  const relearning = page.getByRole("region", { name: "relearning-rule", exact: true });
  await expect(relearning).toContainText("Relearning");
  await expect(relearning).toContainText("2 days");
  await expect(relearning).toContainText("230%");
  await expect(relearning.locator("time").first()).toHaveText("Mar 5, 14:40");
  await expect(relearning).toContainText("Again");
  await expect(relearning).toContainText("Two catch blocks swallowed errors silently.");
  await expect(relearning).toContainText("src/webhooks.ts:42");
  await expect(relearning).toContainText("src/webhooks.ts:89");
  await expect(relearning.getByRole("row").nth(1).getByRole("cell").nth(2)).toHaveText("2");
  await expect(relearning.getByRole("link", { name: "Handle webhook retries" })).toHaveAttribute(
    "href",
    `/runs/${run2}`,
  );

  const suspended = page.getByRole("region", { name: "suspended-rule", exact: true });
  await expect(suspended).toContainText("Suspended");
  await expect(suspended).toContainText("7 days");
  await expect(suspended).toContainText("250%");
  await expect(suspended.locator("time").first()).toHaveText("Mar 12, 08:00");

  const stuck = page.getByRole("region", { name: "stuck-rule", exact: true });
  await expect(stuck).toContainText("Stuck");
  await expect(stuck).toContainText("1 day");
  await expect(stuck).toContainText("130%");
  await expect(stuck).toContainText("8");
  await expect(stuck).toContainText("Until edited");
  await expect(stuck.locator("time")).toHaveCount(0);

  const throwout = page.getByRole("region", { name: "throwout-rule", exact: true });
  await expect(throwout).toContainText("Ready to throw out");
  await expect(throwout).toContainText("60 days");
  await expect(throwout).toContainText("280%");
  await expect(throwout.locator("time").first()).toHaveText("May 4, 09:00");

  const deleted = page.getByRole("region", { name: "retired-rule", exact: true });
  await expect(deleted).toContainText("Deleted");
  await expect(deleted).toContainText("Good");
  await expect(deleted.getByRole("link", { name: "Add user search endpoint" })).toHaveAttribute(
    "href",
    `/runs/${run1}`,
  );

  // State filter narrows to one state and persists in the URL.
  await page.getByLabel("Filter by state").selectOption("stuck");
  await expect(page).toHaveURL(/\/stakes\?state=stuck$/);
  await expect(page.getByRole("region", { name: "stuck-rule", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "review-rule", exact: true })).toHaveCount(0);

  // Clear filter and follow a grade history link to the run page.
  await page.getByLabel("Filter by state").selectOption("");
  await reviewRunLink.click();
  await expect(page).toHaveURL(`/runs/${run1}`);
});

test("a factory without stakes shows the empty state", async ({ page }) => {
  await open(page, `/factories/${SECOND_FACTORY_NAME}/stakes`, "Stakes");
  await expect(page.getByText(/No stakes yet/)).toBeVisible();
});

test("a run page shows its enforced and unaided attachments, their grades, and redacts secrets", async ({ page }) => {
  const start = new Date("2026-03-10T12:00:00Z");
  const runId = await seed.add({
    number: 410,
    title: "Add export endpoint",
    startedAt: start,
    state: "OPEN_PR",
    done: true,
    attachments: [
      {
        stake: "learning-rule",
        kind: "enforced",
        rule: `Validate inputs without ${LEAKED_TOKEN}.`,
        check: "Every exported handler validates its input.",
        attachedAt: start,
      },
      {
        stake: "relearning-rule",
        kind: "unaided",
        rule: "Log or rethrow errors in every async catch block.",
        check: "Avoid silent catch blocks in async handlers.",
        attachedAt: start,
        grade: "again",
        violationCount: 1,
        citedLines: [{ path: `src/${LEAKED_TOKEN}.ts`, line: 17 }],
        reason: `Swallowed error carrying ${LEAKED_TOKEN}.`,
      },
      {
        stake: "review-rule",
        kind: "unaided",
        rule: "Use parameterized queries for every database call.",
        check: { run: "npm run check:queries" },
        attachedAt: start,
        grade: "hard",
        violationCount: 0,
        citedLines: [],
        reason: "Rewrote a raw query after an initial draft.",
      },
      {
        stake: "throwout-rule",
        kind: "unaided",
        rule: "Keep helper functions under 40 lines.",
        check: "Keep helper functions under 40 lines.",
        attachedAt: start,
      },
    ],
  });

  await open(page, `/runs/${runId}`, "#410");

  const stakes = page.getByRole("region", { name: "Stakes" });
  await expect(stakes).toBeVisible();

  const enforcedRow = stakes.getByRole("row", { name: /^learning-rule\b/ });
  await expect(enforcedRow).toContainText("Enforced");
  await expect(enforcedRow).toContainText("Validate inputs without [REDACTED].");

  const againRow = stakes.getByRole("row", { name: /^relearning-rule\b/ });
  await expect(againRow).toContainText("Unaided");
  await expect(againRow).toContainText("Again");
  await expect(againRow.getByRole("cell").nth(3)).toHaveText("1");
  await expect(againRow).toContainText("Swallowed error carrying [REDACTED].");
  await expect(againRow).toContainText("src/[REDACTED].ts:17");

  const hardRow = stakes.getByRole("row", { name: /^review-rule\b/ });
  await expect(hardRow).toContainText("Unaided");
  await expect(hardRow).toContainText("Hard");
  await expect(hardRow.getByRole("cell").nth(3)).toHaveText("0");
  await expect(hardRow).toContainText("Rewrote a raw query after an initial draft.");

  const pendingRow = stakes.getByRole("row", { name: /^throwout-rule\b/ });
  await expect(pendingRow).toContainText("Unaided");
  await expect(pendingRow).toContainText("Pending");

  expect(await page.content()).not.toContain(LEAKED_TOKEN);

  await enforcedRow.getByRole("link", { name: "learning-rule" }).click();
  await expect(page).toHaveURL(`/factories/${FACTORY_NAME}/stakes`);
});
