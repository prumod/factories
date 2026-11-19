import { expect, test, type Page } from "@playwright/test";

import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, LEAKED_TOKEN } from "./world";

// The fixture definition's agents, a repo-wide skill, an agent-local skill and both automations carry a token (apps/backend/test/e2e/server.ts).
const AGENTS = ["foreman", "implementer", "reviewer"];

async function signIn(page: Page) {
  await page.goto("/agents");
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: "Agents", level: 1 })).toBeVisible();
}

async function body(page: Page, path: string): Promise<string> {
  const r = await page.request.get(path);
  expect(r.status()).toBe(200);
  return r.text();
}

test("the definition's text is redacted in every endpoint", async ({ page }) => {
  await signIn(page);

  const list = await body(page, "/api/dashboard/agents");
  expect(list).not.toContain(LEAKED_TOKEN);
  expect(list).toContain("See [REDACTED]");

  for (const name of AGENTS) {
    const agent = await body(page, `/api/dashboard/agents/${name}`);
    expect(agent, name).not.toContain(LEAKED_TOKEN);
    const parsed = JSON.parse(agent) as { description: string; prompt: string; skills: { name: string; description: string }[] };
    expect(parsed.description, name).toContain("See [REDACTED]");
    expect(parsed.prompt, name).toContain("The deploy key is [REDACTED].");
    expect(parsed.skills.find((s) => s.name === "plan")!.description, name).toContain("See [REDACTED]");
    if (name === "implementer") expect(parsed.skills.find((s) => s.name === "local-check")!.description).toContain("See [REDACTED]");
  }

  const automations = await body(page, "/api/dashboard/automations");
  expect(automations).not.toContain(LEAKED_TOKEN);
  for (const a of (JSON.parse(automations) as { automations: { name: string; instruction: string }[] }).automations) expect(a.instruction, a.name).toContain("The deploy key is [REDACTED].");
});

test("the definition's text is redacted on every screen and tab", async ({ page }) => {
  await signIn(page);

  const items = page.getByRole("list", { name: "Agents" }).getByRole("listitem");
  await expect(items).toHaveCount(AGENTS.length);
  for (const item of await items.all()) await expect(item).toContainText("See [REDACTED]");
  expect(await page.content()).not.toContain(LEAKED_TOKEN);

  for (const name of AGENTS) {
    await page.goto(`/agents/${name}`);
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
    await expect(page.getByText("See [REDACTED]").first()).toBeVisible();
    const skills = page.getByRole("tabpanel").getByRole("listitem").filter({ has: page.getByRole("term").filter({ hasText: /^Skills$/ }) }).getByRole("definition");
    await expect(skills).toContainText(name === "implementer" ? "The implementer's own plan skill. See [REDACTED]" : "a risk rating. See [REDACTED]");
    if (name === "implementer") await expect(skills).toContainText("Only the implementer has this skill. See [REDACTED]");
    expect(await page.content(), `${name} settings`).not.toContain(LEAKED_TOKEN);

    await page.getByRole("tab", { name: "Prompt" }).click();
    await expect(page.getByRole("tabpanel")).toContainText("The deploy key is [REDACTED].");
    expect(await page.content(), `${name} prompt`).not.toContain(LEAKED_TOKEN);

    await page.getByRole("tab", { name: "Tries" }).click();
    expect(await page.content(), `${name} tries`).not.toContain(LEAKED_TOKEN);
  }

  await page.goto("/automations");
  await expect(page.getByRole("heading", { name: "Automations", level: 1 })).toBeVisible();
  for (const name of ["issue-assigned", "label-bug"]) await expect(page.getByRole("region", { name })).toContainText("The deploy key is [REDACTED].");
  expect(await page.content()).not.toContain(LEAKED_TOKEN);
});
