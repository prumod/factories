import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, CLIENT_SECRET, GITHUB_APP, LEAKED_TOKEN, SECRET_VALUE, SESSION_SECRET, SLACK_WEBHOOK } from "./world";

// The fixture definition's Workers, a repo-wide skill, a Worker-local skill and both automations carry a token (apps/backend/test/e2e/server.ts).
const WORKERS = ["foreman", "grader", "implementer", "planner", "reviewer"];

async function signIn(page: Page) {
  await page.goto("/factories/e2e-factory/workers");
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: "Workers", level: 1 })).toBeVisible();
}

async function body(page: Page, path: string): Promise<string> {
  const r = await page.request.get(path);
  expect(r.status()).toBe(200);
  return r.text();
}

test("the definition's text is redacted in every endpoint", async ({ page }) => {
  await signIn(page);

  const list = await body(page, "/api/dashboard/factories/e2e-factory/workers");
  expect(list).not.toContain(LEAKED_TOKEN);
  expect(list).toContain("See [REDACTED]");

  for (const name of WORKERS) {
    const worker = await body(page, `/api/dashboard/factories/e2e-factory/workers/${name}`);
    expect(worker, name).not.toContain(LEAKED_TOKEN);
    const parsed = JSON.parse(worker) as {
      description: string;
      prompt: string;
      skills: Array<{ name: string; description: string }>;
    };
    expect(parsed.description, name).toContain("See [REDACTED]");
    expect(parsed.prompt, name).toContain("The deploy key is [REDACTED].");
    expect(parsed.skills.find((s) => s.name === "plan")!.description, name).toContain("See [REDACTED]");
    if (name === "implementer")
      expect(parsed.skills.find((s) => s.name === "local-check")!.description).toContain("See [REDACTED]");
  }

  const automations = await body(page, "/api/dashboard/factories/e2e-factory/automations");
  expect(automations).not.toContain(LEAKED_TOKEN);
  for (const a of (JSON.parse(automations) as { automations: Array<{ name: string; instruction: string }> })
    .automations)
    expect(a.instruction, a.name).toContain("The deploy key is [REDACTED].");

  const stakes = await body(page, "/api/dashboard/factories/e2e-factory/stakes");
  expect(stakes).not.toContain(LEAKED_TOKEN);
  const parsedStakes = (
    JSON.parse(stakes) as { stakes: Array<{ name: string; rule: string; check: string | { run: string } }> }
  ).stakes;
  expect(parsedStakes.find((s) => s.name === "learning-rule")!.rule).toContain("See [REDACTED].");
  expect(parsedStakes.find((s) => s.name === "review-rule")!.check).toEqual({
    run: "npm run check:queries --token [REDACTED]",
  });
});

test("the definition's text is redacted on every screen and tab", async ({ page }) => {
  await signIn(page);

  const items = page.getByRole("list", { name: "Workers" }).getByRole("listitem");
  await expect(items).toHaveCount(WORKERS.length);
  for (const item of await items.all()) await expect(item).toContainText("See [REDACTED]");
  expect(await page.content()).not.toContain(LEAKED_TOKEN);

  for (const name of WORKERS) {
    await page.goto(`/factories/e2e-factory/workers/${name}`);
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
    await expect(page.getByText("See [REDACTED]").first()).toBeVisible();
    const skills = page
      .getByRole("tabpanel")
      .getByRole("listitem")
      .filter({ has: page.getByRole("term").filter({ hasText: /^Skills$/ }) })
      .getByRole("definition");
    await expect(skills).toContainText(
      name === "implementer"
        ? "The implementer's own plan skill. See [REDACTED]"
        : "How to run the plan stage. See [REDACTED]",
    );
    if (name === "implementer")
      await expect(skills).toContainText("Only the implementer has this skill. See [REDACTED]");
    expect(await page.content(), `${name} settings`).not.toContain(LEAKED_TOKEN);

    await page.getByRole("tab", { name: "Prompt" }).click();
    await expect(page.getByRole("tabpanel")).toContainText("The deploy key is [REDACTED].");
    expect(await page.content(), `${name} prompt`).not.toContain(LEAKED_TOKEN);

    await page.getByRole("tab", { name: "Tries" }).click();
    expect(await page.content(), `${name} tries`).not.toContain(LEAKED_TOKEN);
  }

  await page.goto("/factories/e2e-factory/automations");
  await expect(page.getByRole("heading", { name: "Automations", level: 1 })).toBeVisible();
  for (const name of ["issue-assigned", "label-bug"])
    await expect(page.getByRole("region", { name })).toContainText("The deploy key is [REDACTED].");
  expect(await page.content()).not.toContain(LEAKED_TOKEN);

  await page.goto("/factories/e2e-factory/stakes");
  await expect(page.getByRole("heading", { name: "Stakes", level: 1 })).toBeVisible();
  await expect(page.getByRole("region", { name: "learning-rule", exact: true })).toContainText("See [REDACTED].");
  await expect(page.getByRole("region", { name: "review-rule", exact: true })).toContainText(
    "npm run check:queries --token [REDACTED]",
  );
  expect(await page.content()).not.toContain(LEAKED_TOKEN);
});

// Nothing the dashboard sends may hold these: the token planted in the definition, and the deployment's secrets.
const SECRETS = {
  "the planted token": LEAKED_TOKEN,
  "the GitHub App's private key": GITHUB_APP.privateKey,
  "the client secret": CLIENT_SECRET,
  "the session secret": SESSION_SECRET,
  "the Slack webhook": SLACK_WEBHOOK,
  "the Claude token": SECRET_VALUE,
};

function expectNoSecrets(text: string, where: string) {
  for (const [name, value] of Object.entries(SECRETS)) expect(text, `${where} shows ${name}`).not.toContain(value);
}

async function signInOn(page: Page, path: string, heading: string) {
  await page.goto(path);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("heading", { name: heading, exact: true, level: 1 })).toBeVisible();
}

// The fixture's symlink out of the definition and its file over the size limit: the dashboard shows neither.
const REFUSED = new Set(["policies/stray-link.yaml", "policies/large-notes.txt"]);

const fileUrl = (path: string) =>
  `/api/dashboard/factories/e2e-factory/definition/file?path=${encodeURIComponent(path)}`;

test("the Definition endpoints serve every listed file redacted and no secret", async ({ page }) => {
  await signInOn(page, "/factories/e2e-factory/definition", "Definition");

  const list = await body(page, "/api/dashboard/factories/e2e-factory/definition");
  expectNoSecrets(list, "the file list");
  const files = (JSON.parse(list) as { files: Array<{ path: string }> }).files.map((f) => f.path);
  expect(files.length).toBeGreaterThan(25);

  for (const path of files.filter((p) => !REFUSED.has(p))) {
    expectNoSecrets(await body(page, fileUrl(path)), path);
  }

  const factory = JSON.parse(await body(page, fileUrl("factory.yaml"))) as { content: string };
  expect(factory.content).toContain("npm test --token [REDACTED]");
  const worker = JSON.parse(await body(page, fileUrl("workers/implementer/worker.md"))) as { content: string };
  expect(worker.content).toContain("The deploy key is [REDACTED].");

  // The redaction patterns are the policy's own text: showing them is fine.
  const policy = JSON.parse(await body(page, fileUrl("policies/redaction.yaml"))) as { content: string };
  expect(policy.content).toContain("gh[pousr]_[A-Za-z0-9]{20,}");
  expect(policy.content).toContain("env_values:");
});

test("the Definition file endpoint serves only files the definition lists, and nothing that links out of it", async ({
  page,
}) => {
  await signInOn(page, "/factories/e2e-factory/definition", "Definition");

  const refused = [
    "../secrets/dashboard-session-secret",
    "../github-app/private-key.pem",
    "/etc/passwd",
    "workers/../factory.yaml",
    "workers",
    "",
    "policies/stray-link.yaml",
  ];
  for (const path of refused) {
    const r = await page.request.get(fileUrl(path));
    expect(r.status(), path).toBe(404);
    expectNoSecrets(await r.text(), path);
  }
  expect((await page.request.get("/api/dashboard/factories/e2e-factory/definition/file")).status()).toBe(404);
});

test("the Definition screen shows every file redacted and no secret", async ({ page }) => {
  // One full page load per file: on a loaded CI runner the default 30 s test budget runs out first.
  test.setTimeout(120_000);
  await signInOn(page, "/factories/e2e-factory/definition", "Definition");

  const files = (
    JSON.parse(await body(page, "/api/dashboard/factories/e2e-factory/definition")) as {
      files: Array<{ path: string }>;
    }
  ).files.map((f) => f.path);
  for (const path of files) {
    await page.goto(`/factories/e2e-factory/definition?file=${encodeURIComponent(path)}`);
    if (path === "policies/stray-link.yaml")
      await expect(page.getByText("There is no such file in the definition.")).toBeVisible();
    else if (path === "policies/large-notes.txt") await expect(page.getByText(/too large to show here/)).toBeVisible();
    else await expect(page.getByRole("region", { name: `Contents of ${path}` })).toBeVisible();
    expectNoSecrets(await page.content(), `the screen of ${path}`);
  }

  await page.goto("/factories/e2e-factory/definition?file=factory.yaml");
  await expect(page.getByRole("region", { name: "Contents of factory.yaml" })).toContainText(
    "npm test --token [REDACTED]",
  );
});

test("Settings shows the planted setting redacted and no secret, on the screen and in the endpoint", async ({
  page,
}) => {
  const bodies: Array<string> = [];
  page.on("response", async (r) => {
    if (r.url().includes("/api/dashboard/factories/e2e-factory/settings")) bodies.push(await r.text());
  });
  await signInOn(page, "/factories/e2e-factory/settings", "Settings");
  await expect(page.getByRole("region", { name: "Verification" })).toContainText("npm test --token [REDACTED]");

  expect(bodies.length).toBeGreaterThan(0);
  for (const b of bodies) expectNoSecrets(b, "the settings response");
  expectNoSecrets(await page.content(), "the Settings screen");
  const settings = await body(page, "/api/dashboard/factories/e2e-factory/settings");
  expectNoSecrets(settings, "the settings endpoint");
  expect(JSON.parse(settings).notifications).toEqual({
    adapter: "slack",
    events: ["ESCALATED", "NEEDS_INFO"],
    configured: true,
  });
});

test("the dashboard's own secrets planted in a definition text are redacted", async ({ page }) => {
  await signInOn(page, "/factories/e2e-factory/definition?file=skills%2Fimplement%2FSKILL.md", "Definition");
  const file = page.getByRole("region", { name: "Contents of skills/implement/SKILL.md" });
  for (const line of ["session: [REDACTED]", "client: [REDACTED]", "hook: [REDACTED]"])
    await expect(file).toContainText(line);
  await expect(file).toContainText("key:");
  await expect(file).not.toContainText("PRIVATE KEY");
  expectNoSecrets(await page.content(), "the screen");
  const api = await body(page, fileUrl("skills/implement/SKILL.md"));
  expectNoSecrets(api, "the endpoint");
  expect(api).not.toContain("PRIVATE KEY");
});
