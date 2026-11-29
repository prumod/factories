import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { prUrl, Seed } from "../../backend/dist/test/e2e/seed.js";
import { signInOnGitHub } from "./sign-in-helper";
import { pushCommit, remoteSha, workerGit } from "./worker-git";
import { ALLOWED, FACTORY_NAME, workerBaseUrl, workerDatabaseUrl } from "./world";

// The runs share one database and worker git remote: this file's tests take turns.
test.describe.configure({ mode: "serial" });
test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), factory: FACTORY_NAME });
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
const phaseRow = (page: Page, label: string) =>
  page.getByRole("list", { name: "Phases" }).getByRole("listitem", { name: label, exact: true });

test("Revert branch toggle is disabled and unchecked on a run with no branch yet", async ({ page }) => {
  // state verification: without a branch, every reached step row disables the Revert branch checkbox.
  const start = ago(30 * MIN);
  const id = await seed.add({
    number: 501,
    title: "Branchless run",
    startedAt: start,
    history: [
      { state: "triage", at: after(start, 1 * MIN), reason: "picked" },
      { state: "plan", at: after(start, 5 * MIN), reason: "triage accepted" },
    ],
  });

  await openRun(page, id);

  for (const label of ["Triage", "Plan"]) {
    const toggle = phaseRow(page, label).getByRole("checkbox", { name: `Revert branch for ${label}`, exact: true });
    await expect(toggle).toBeVisible();
    await expect(toggle).toBeDisabled();
    await expect(toggle).not.toBeChecked();
  }
});

test("Revert branch toggle defaults to off on a run with a branch, and Rewind with it off leaves the remote branch untouched", async ({
  page,
}) => {
  // state verification: leaving Revert off preserves the remote factory/ ref.
  const { remote, seedRepo, base } = workerGit();
  const branch = "factory/issue-502-keep-branch";
  const commit1 = pushCommit(seedRepo, branch, base, "keep.txt", "keep", "keep commit");
  const start = ago(40 * MIN);
  const id = await seed.add({
    number: 502,
    title: "Keep branch on rewind",
    startedAt: start,
    branch,
    baseSha: base,
    headSha: commit1,
    history: [
      { state: "triage", at: after(start, 1 * MIN), reason: "picked", baselineSha: null },
      { state: "plan", at: after(start, 4 * MIN), reason: "triage accepted", baselineSha: null },
      { state: "implement", at: after(start, 10 * MIN), reason: "plan ready", attempt: 1, baselineSha: null },
      { state: "verify", at: after(start, 25 * MIN), reason: "candidate commit", baselineSha: commit1 },
    ],
  });

  await openRun(page, id);

  const toggle = phaseRow(page, "Plan").getByRole("checkbox", { name: "Revert branch for Plan", exact: true });
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();

  await phaseRow(page, "Plan").getByRole("button", { name: "Rewind to Plan", exact: true }).click();

  await expect(summary(page)).toContainText("Stopped");
  await expect(summary(page)).toContainText("Resume at plan");
  expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit1);
  expect(await seed.issueComments(502)).toEqual([]);
});

test("Rewind with Revert branch toggled on resets and force-pushes the factory/ branch to the baseline commit even with an open PR", async ({
  page,
}) => {
  // result verification: toggling Revert on resets the remote factory/ branch to base and keeps the PR/issue untouched.
  const { remote, seedRepo, base } = workerGit();
  const branch = "factory/issue-503-rewind-revert";
  const commit1 = pushCommit(seedRepo, branch, base, "first.txt", "v1", "first commit");
  const commit2 = pushCommit(seedRepo, branch, commit1, "second.txt", "v2", "second commit");
  const start = ago(50 * MIN);
  const id = await seed.add({
    number: 503,
    title: "Rewind with revert",
    startedAt: start,
    branch,
    baseSha: base,
    headSha: commit2,
    prUrl: prUrl(503),
    done: false,
    history: [
      { state: "triage", at: after(start, 1 * MIN), reason: "picked", baselineSha: null },
      { state: "plan", at: after(start, 5 * MIN), reason: "triage accepted", baselineSha: null },
      { state: "implement", at: after(start, 10 * MIN), reason: "plan ready", attempt: 1, baselineSha: null },
      { state: "verify", at: after(start, 20 * MIN), reason: "candidate 1", baselineSha: commit1 },
      { state: "implement", at: after(start, 25 * MIN), reason: "fix attempt 1", attempt: 2, baselineSha: commit1 },
      { state: "verify", at: after(start, 35 * MIN), reason: "candidate 2", baselineSha: commit2 },
      { state: "OPEN_PR", at: after(start, 45 * MIN), reason: "verified", baselineSha: commit2 },
    ],
  });

  await openRun(page, id);
  expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit2);

  const toggle = phaseRow(page, "Implement").getByRole("checkbox", {
    name: "Revert branch for Implement",
    exact: true,
  });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();

  await phaseRow(page, "Implement").getByRole("button", { name: "Rewind to Implement", exact: true }).click();

  await expect(summary(page)).toContainText("Stopped");
  await expect(summary(page)).toContainText("Resume at implement");
  expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit1);
  expect(await seed.issueComments(503)).toEqual([]);
});

test("Rerun with Revert branch toggled on resets the factory/ branch to the base SHA for an early step and transitions immediately", async ({
  page,
}) => {
  // result verification: Rerun with Revert on moves straight to PLAN and resets the branch to base.
  const { remote, seedRepo, base } = workerGit();
  const branch = "factory/issue-504-rerun-revert";
  const commit1 = pushCommit(seedRepo, branch, base, "rerun.txt", "v1", "commit before rerun");
  const start = ago(40 * MIN);
  const id = await seed.add({
    number: 504,
    title: "Rerun with revert",
    startedAt: start,
    branch,
    baseSha: base,
    headSha: commit1,
    history: [
      { state: "triage", at: after(start, 1 * MIN), reason: "picked", baselineSha: null },
      { state: "plan", at: after(start, 5 * MIN), reason: "triage accepted", baselineSha: null },
      { state: "implement", at: after(start, 10 * MIN), reason: "plan ready", attempt: 1, baselineSha: null },
      { state: "verify", at: after(start, 25 * MIN), reason: "candidate", baselineSha: commit1 },
    ],
  });

  await openRun(page, id);
  expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(commit1);

  const toggle = phaseRow(page, "Plan").getByRole("checkbox", { name: "Revert branch for Plan", exact: true });
  await toggle.click();
  await expect(toggle).toBeChecked();

  await phaseRow(page, "Plan").getByRole("button", { name: "Rerun from Plan", exact: true }).click();

  await expect(summary(page)).toContainText("Running");
  await expect(summary(page)).toContainText("plan");
  expect(remoteSha(remote, `refs/heads/${branch}`)).toBe(base);
  expect(await seed.issueComments(504)).toEqual([]);
});
