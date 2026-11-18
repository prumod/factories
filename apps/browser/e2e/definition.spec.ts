import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, VERSION_FILE } from "./world";

const KINDS = ["Factory", "Agents", "Automations", "Runners", "Skills", "Policies", "Messages", "Prompts"];

async function open(page: Page, path = "/definition") {
  await page.goto(path);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: "Definition", exact: true, level: 1 })).toBeVisible();
}

test("the Definition screen lists every file of the definition, grouped by kind", async ({ page }) => {
  await open(page);

  const tree = page.getByRole("tree", { name: "Definition files" });
  const groups = tree.locator(":scope > [role=treeitem]");
  await expect(groups).toHaveCount(KINDS.length);
  for (const [i, kind] of KINDS.entries()) await expect(groups.nth(i).getByText(kind, { exact: true }).first()).toBeVisible();

  const files = (kind: string) => groups.nth(KINDS.indexOf(kind)).getByRole("group").getByRole("treeitem");
  await expect(files("Factory")).toHaveText(["factory.yaml"]);
  await expect(files("Agents")).toHaveText(["foreman/agent.md", "implementer/agent.md", "implementer/skills/local-check/SKILL.md", "implementer/skills/plan/SKILL.md", "reviewer/agent.md"]);
  await expect(files("Automations")).toHaveText(["issue-assigned/automation.md", "label-bug/automation.md"]);
  await expect(files("Runners")).toHaveText(["linux-small.yaml"]);
  await expect(files("Skills")).toHaveText(["implement/SKILL.md", "plan/SKILL.md", "triage/SKILL.md", "verify/SKILL.md"]);
  await expect(files("Policies")).toHaveText(["agent-permissions.yaml", "egress.yaml", "redaction.yaml", "stray-link.yaml"]);
  await expect(files("Messages")).toHaveCount(10);
  await expect(files("Prompts")).toHaveText(["implement.tsx", "plan.tsx", "triage.tsx", "verify.tsx"]);
});

test("opening a file shows its content with syntax highlighting, and its URL names it", async ({ page }) => {
  await open(page);
  await expect(page.getByText("Select a file to read it.")).toBeVisible();

  await page.getByRole("tree", { name: "Definition files" }).getByRole("treeitem", { name: "reviewer/agent.md" }).click();
  await expect(page).toHaveURL(/\/definition\?file=agents%2Freviewer%2Fagent\.md$/);
  const file = page.getByRole("region", { name: "Contents of agents/reviewer/agent.md" });
  await expect(file).toContainText("You are the code review agent of the software factory");
  await expect(file.locator("pre.shiki")).toBeVisible();

  await page.getByRole("tree", { name: "Definition files" }).getByRole("treeitem", { name: "implement.tsx" }).click();
  await expect(page.getByRole("region", { name: "Contents of prompts/implement.tsx" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Contents of agents/reviewer/agent.md" })).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole("region", { name: "Contents of prompts/implement.tsx" }).locator("pre.shiki")).toBeVisible();
  await expect(page.getByRole("treeitem", { name: "implement.tsx" }).first()).toHaveAttribute("aria-selected", "true");
});

test("the keyboard opens a file: arrows move through the tree and Enter opens", async ({ page }) => {
  await open(page);

  const item = page.getByRole("tree", { name: "Definition files" }).getByRole("treeitem", { name: "factory.yaml" });
  await item.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "Contents of factory.yaml" })).toBeVisible();
  await expect(item).toBeFocused();

  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("treeitem", { name: "Agents", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("treeitem", { name: "Agents", exact: true })).toHaveAttribute("aria-expanded", "false");
});

test("the loaded factory version is shown", async ({ page }) => {
  await open(page);
  const version = readFileSync(VERSION_FILE, "utf-8").trim();
  expect(version).toMatch(/^sha256:[0-9a-f]{16}$/);
  await expect(page.getByText("Factory version")).toBeVisible();
  await expect(page.getByText(version, { exact: true })).toBeVisible();
});

test("a file that is not in the definition has no content", async ({ page }) => {
  await open(page, "/definition?file=agents%2Fnobody%2Fagent.md");
  await expect(page.getByText("There is no such file in the definition.")).toBeVisible();
});
