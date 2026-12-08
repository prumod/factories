import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, DEFINITION_DIR_FILE, VERSION_FILE } from "./world";

const KINDS = ["Factory", "Workers", "Stages", "Automations", "Runners", "Skills", "Policies", "Stakes"];
const REVIEWER_PROMPT = "Run the tests and review the diff.";

async function open(page: Page, path = "/factories/e2e-factory/definition") {
  await page.goto(path);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: "Definition", exact: true, level: 1 })).toBeVisible();
}

test("the Definition screen lists every file of the definition, grouped by kind", async ({ page }) => {
  await open(page);

  const tree = page.getByRole("tree", { name: "Definition files" });
  const groups = tree.locator(":scope > [role=treeitem]");
  await expect(groups).toHaveCount(KINDS.length);
  for (const [i, kind] of KINDS.entries())
    await expect(groups.nth(i).getByText(kind, { exact: true }).first()).toBeVisible();

  const files = (kind: string) => groups.nth(KINDS.indexOf(kind)).getByRole("group").getByRole("treeitem");
  await expect(files("Factory")).toHaveText(["factory.yaml"]);
  await expect(files("Workers")).toHaveText([
    "foreman/worker.md",
    "grader/worker.md",
    "implementer/skills/local-check/SKILL.md",
    "implementer/skills/plan/SKILL.md",
    "implementer/worker.md",
    "planner/worker.md",
    "reviewer/worker.md",
  ]);
  await expect(files("Stages")).toHaveText(["implement.md", "plan.md", "triage.md", "verify.md"]);
  await expect(files("Automations")).toHaveText(["issue-assigned/automation.md", "label-bug/automation.md"]);
  await expect(files("Runners")).toHaveText(["linux-small.yaml"]);
  await expect(files("Skills")).toHaveText([
    "grade/SKILL.md",
    "implement/SKILL.md",
    "plan/SKILL.md",
    "triage/SKILL.md",
    "verify/SKILL.md",
  ]);
  await expect(files("Policies")).toHaveText([
    "agent-permissions.yaml",
    "egress.yaml",
    "large-notes.txt",
    "redaction.yaml",
    "stray-link.yaml",
  ]);
  await expect(files("Stakes")).toHaveText([
    "learning-rule.md",
    "relearning-rule.md",
    "review-rule.md",
    "stuck-rule.md",
    "suspended-rule.md",
    "throwout-rule.md",
  ]);
});

test("opening a file shows its content with syntax highlighting, and its URL names it", async ({ page }) => {
  await open(page);
  await expect(page.getByText("Select a file to read it.")).toBeVisible();

  await page
    .getByRole("tree", { name: "Definition files" })
    .getByRole("treeitem", { name: "reviewer/worker.md" })
    .click();
  await expect(page).toHaveURL(/\/definition\?file=workers%2Freviewer%2Fworker\.md$/);
  const file = page.getByRole("region", { name: "Contents of workers/reviewer/worker.md" });
  await expect(file).toContainText(REVIEWER_PROMPT);
  await expect(file.locator("pre.shiki")).toBeVisible();

  await page.getByRole("tree", { name: "Definition files" }).getByRole("treeitem", { name: "implement.md" }).click();
  await expect(page.getByRole("region", { name: "Contents of stages/implement.md" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Contents of workers/reviewer/worker.md" })).toHaveCount(0);

  await page.reload();
  await expect(
    page.getByRole("region", { name: "Contents of stages/implement.md" }).locator("pre.shiki"),
  ).toBeVisible();
  await expect(page.getByRole("treeitem", { name: "implement.md" }).first()).toHaveAttribute("aria-selected", "true");
});

test("the keyboard opens a file: arrows move through the tree and Enter opens", async ({ page }) => {
  await open(page);

  const item = page.getByRole("tree", { name: "Definition files" }).getByRole("treeitem", { name: "factory.yaml" });
  await item.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "Contents of factory.yaml" })).toBeVisible();
  await expect(item).toBeFocused();

  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("treeitem", { name: "Workers", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("treeitem", { name: "Workers", exact: true })).toHaveAttribute("aria-expanded", "false");
});

test("the loaded factory version is shown", async ({ page }) => {
  await open(page);
  const version = readFileSync(VERSION_FILE, "utf8").trim();
  expect(version).toMatch(/^sha256:[0-9a-f]{16}$/);
  await expect(page.getByText("Factory version")).toBeVisible();
  await expect(page.getByText(version, { exact: true })).toBeVisible();
});

test("a file that is not in the definition has no content", async ({ page }) => {
  await open(page, "/factories/e2e-factory/definition?file=workers%2Fnobody%2Fworker.md");
  await expect(page.getByText("There is no such file in the definition.")).toBeVisible();
});

test("a file over the size limit shows why it is not shown, not its content", async ({ page }) => {
  await open(page, "/factories/e2e-factory/definition?file=policies%2Flarge-notes.txt");
  const r = await page.request.get(
    "/api/dashboard/factories/e2e-factory/definition/file?path=policies%2Flarge-notes.txt",
  );
  expect(r.status()).toBe(413);
  await expect(page.getByText(/policies\/large-notes\.txt is \d+ KB, too large to show here/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Contents of policies/large-notes.txt" })).toHaveCount(0);
});

test("a file shows the content the definition loaded with, even when it changes on disk afterwards", async ({
  page,
}) => {
  const runner = join(readFileSync(DEFINITION_DIR_FILE, "utf8"), "runners", "linux-small.yaml");
  const original = readFileSync(runner, "utf8");
  try {
    appendFileSync(runner, "# edited after the factory loaded\n");
    await open(page, "/factories/e2e-factory/definition?file=runners%2Flinux-small.yaml");
    const file = page.getByRole("region", { name: "Contents of runners/linux-small.yaml" });
    await expect(file).toContainText("instanceShape");
    await expect(file).not.toContainText("edited after the factory loaded");
    expect(
      await (
        await page.request.get("/api/dashboard/factories/e2e-factory/definition/file?path=runners%2Flinux-small.yaml")
      ).text(),
    ).not.toContain("edited after the factory loaded");
  } finally {
    writeFileSync(runner, original);
  }
});
