import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { prUrl, Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { pushCommit, remoteSha, workerGit } from "./worker-git";
import { ALLOWED, SECOND_FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

// The second fixture factory nests implement and verify in a `work` Stage group (apps/backend/test/e2e/server.ts).
// The runs share one database and worker git remote: this file's tests take turns.
test.describe.configure({ mode: "serial" });
test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: SECOND_FACTORY_NAME });
test.beforeEach(() => seed.reset());
test.afterAll(() => seed.close());

const MIN = 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const after = (from: Date, ms: number) => new Date(from.getTime() + ms);

async function openRun(page: Page, id: string) {
  await page.goto(`/runs/${id}`);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page).toHaveURL(`/runs/${id}`);
}

const summary = (page: Page) => page.getByRole("region", { name: "Run summary" });
const phases = (page: Page) => page.getByRole("list", { name: "Phases" });
const phaseRow = (page: Page, label: string) => phases(page).getByRole("listitem", { name: label, exact: true });

/** A run that went triage, plan, implement, verify, implement (a fix) and verify: two commits on its branch. */
function nestedRun(
  number: number,
  title: string,
  git: { branch: string; base: string; commit1: string; commit2: string },
  over: { pr?: boolean } = {},
) {
  const start = ago(60 * MIN);
  return {
    number,
    title,
    startedAt: start,
    branch: git.branch,
    baseSha: git.base,
    headSha: git.commit2,
    ...(over.pr ? { prUrl: prUrl(number), done: false } : {}),
    history: [
      { state: "triage", at: after(start, 1 * MIN), reason: "picked", baselineSha: null },
      { state: "plan", at: after(start, 4 * MIN), reason: "triage accepted", baselineSha: null },
      { state: "implement", at: after(start, 10 * MIN), reason: "plan ready", attempt: 1, baselineSha: null },
      { state: "verify", at: after(start, 20 * MIN), reason: "candidate 1", baselineSha: git.commit1 },
      {
        state: "implement",
        at: after(start, 25 * MIN),
        reason: "fix attempt 1",
        attempt: 2,
        baselineSha: git.commit1,
      },
      { state: "verify", at: after(start, 35 * MIN), reason: "candidate 2", baselineSha: git.commit2 },
    ],
  };
}

/** Two commits on a factory/ branch of the worker's local remote (a bare repository under os.tmpdir()). */
function twoCommits(number: number) {
  const { remote, seedRepo, base } = workerGit();
  const branch = `factory/issue-${number}-nested`;
  const commit1 = pushCommit(seedRepo, branch, base, "first.txt", "v1", "first commit");
  const commit2 = pushCommit(seedRepo, branch, commit1, "second.txt", "v2", "second commit");
  return { remote, branch, base, commit1, commit2 };
}

test("the timeline draws nested Stages in execution order, each leaf badged with its parent Stage", async ({
  page,
}) => {
  const id = await seed.add(nestedRun(601, "Nested timeline", twoCommits(601)));

  await openRun(page, id);

  // state verification: the rows stand in the order the run entered its Stages; a nested leaf carries its parent as a badge, a top-level Stage none.
  await expect(phases(page).locator(":scope > li")).toHaveText([
    /queued/i,
    /triage/i,
    /plan/i,
    /build and verify.*implement/i,
    /build and verify.*verify/i,
  ]);
  for (const [row, group] of [
    ["Build and verify / Implement", "Build and verify"],
    ["Build and verify / Verify", "Build and verify"],
  ] as const) {
    await expect(phaseRow(page, row).locator('[data-slot="stage-group"]')).toHaveText(group);
  }
  await expect(phaseRow(page, "Triage").locator('[data-slot="stage-group"]')).toHaveCount(0);
  await expect(phaseRow(page, "Plan").locator('[data-slot="stage-group"]')).toHaveCount(0);
  // The parent group is no Stage a run can be in: it has no row of its own.
  await expect(phaseRow(page, "work")).toHaveCount(0);
});

test("the dashboard API names each Stage's ID, label, parent group and kind", async ({ page }) => {
  const id = await seed.add(nestedRun(602, "Nested API", twoCommits(602)));
  await openRun(page, id);

  const run = await (await page.request.get(`/api/dashboard/runs/${id}`)).json();

  // result verification
  expect(
    run.phases.map((p: { state: string; label: string | null; group: string | null; kind: string }) => [
      p.state,
      p.label,
      p.group,
      p.kind,
    ]),
  ).toEqual([
    ["RECEIVED", null, null, "queued"],
    ["triage", "Triage", null, "work"],
    ["plan", "Plan", null, "work"],
    ["implement", "Implement", "Build and verify", "work"],
    ["verify", "Verify", "Build and verify", "work"],
  ]);
});

test("Rewind and Rerun appear on each reached nested leaf, and the Revert toggle carries the leaf's name", async ({
  page,
}) => {
  const id = await seed.add(nestedRun(603, "Nested controls", twoCommits(603)));

  await openRun(page, id);

  for (const row of ["Build and verify / Implement", "Build and verify / Verify"]) {
    await expect(phaseRow(page, row).getByRole("button", { name: `Rewind to ${row}`, exact: true })).toBeVisible();
    await expect(phaseRow(page, row).getByRole("button", { name: `Rerun from ${row}`, exact: true })).toBeVisible();
    await expect(
      phaseRow(page, row).getByRole("checkbox", { name: `Revert branch for ${row}`, exact: true }),
    ).toBeEnabled();
  }
});

test("Rewind to a nested leaf stops the run there, keeps the branch and posts nothing", async ({ page }) => {
  const git = twoCommits(604);
  const id = await seed.add(nestedRun(604, "Nested rewind", git));

  await openRun(page, id);
  await page.getByRole("button", { name: "Rewind to Build and verify / Implement", exact: true }).click();

  // result verification
  await expect(summary(page)).toContainText("Stopped");
  await expect(summary(page)).toContainText("Resume at implement");
  expect(remoteSha(git.remote, `refs/heads/${git.branch}`)).toBe(git.commit2);
  expect(await seed.issueComments(604)).toEqual([]);
});

test("Rerun with Revert from a nested leaf force-pushes the branch back to that Stage's baseline, even with an open PR", async ({
  page,
}) => {
  const git = twoCommits(605);
  const id = await seed.add(nestedRun(605, "Nested rerun revert", git, { pr: true }));

  await openRun(page, id);
  expect(remoteSha(git.remote, `refs/heads/${git.branch}`)).toBe(git.commit2);
  const toggle = phaseRow(page, "Build and verify / Implement").getByRole("checkbox", {
    name: "Revert branch for Build and verify / Implement",
    exact: true,
  });
  await toggle.click();
  await expect(toggle).toBeChecked();
  await page.getByRole("button", { name: "Rerun from Build and verify / Implement", exact: true }).click();

  // result verification: the latest implement began from commit1, so the branch goes there; the run runs that Stage again.
  await expect(summary(page)).toContainText("Running");
  await expect(summary(page)).toContainText("implement");
  expect(remoteSha(git.remote, `refs/heads/${git.branch}`)).toBe(git.commit1);
  expect(await seed.issueComments(605)).toEqual([]);
});

test("Rewind with Revert to an earlier Stage resets the branch to the run's base commit", async ({ page }) => {
  const git = twoCommits(606);
  const id = await seed.add(nestedRun(606, "Nested rewind to plan", git));

  await openRun(page, id);
  const toggle = phaseRow(page, "Plan").getByRole("checkbox", { name: "Revert branch for Plan", exact: true });
  await toggle.click();
  await page.getByRole("button", { name: "Rewind to Plan", exact: true }).click();

  await expect(summary(page)).toContainText("Resume at plan");
  expect(remoteSha(git.remote, `refs/heads/${git.branch}`)).toBe(git.base);
});
