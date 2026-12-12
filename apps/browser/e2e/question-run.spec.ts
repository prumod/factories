import { expect, test } from "@playwright/test";

import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME } from "./world";

test.describe.configure({ timeout: 75_000 });

test("a person asks a question from New run and reads the Foreman's answer", async ({ page }) => {
  const deployment = new Deployment();
  try {
    await deployment.start({ runsDriven: true, inlineStages: true });
    deployment.agentResult("followup", { skill: "followup", reply: "No runs escalated this week." });
    deployment.releaseAgents();

    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, ALLOWED.login);
    await page.getByRole("button", { name: "New run" }).click();
    await page.getByRole("radio", { name: "Question", exact: true }).click();
    await page.getByRole("textbox", { name: "Question", exact: true }).fill("Which runs escalated this week?");
    await page.getByRole("button", { name: "Ask question" }).click();

    await test.step("the Foreman answers without writing to the repository", async () => {
      await expect(page.getByText("No runs escalated this week.", { exact: true })).toBeVisible({ timeout: 30_000 });
      expect(deployment.repositoryWrites()).toEqual([]);
    });
    await test.step("retired chat URLs return 404", async () => {
      const factoryPage = `${deployment.url}/factories/${FACTORY_NAME}`;
      const retiredThread = page.url().replace("/threads/", "/chat/");
      const retiredUrls = [
        `${deployment.url}/chat`,
        `${deployment.url}/api/dashboard/chat/history/old-chat`,
        `${factoryPage}/chat`,
        retiredThread,
      ];
      const responses = await Promise.all(retiredUrls.map((url) => page.request.get(url)));

      expect(responses.map((response) => response.status())).toEqual([404, 404, 404, 404]);
    });
    await test.step("the question appears in Threads by its title", async () => {
      await page.goto(`${deployment.url}/factories/${FACTORY_NAME}/threads`);
      const threads = page.getByRole("list", { name: "Run Threads" });

      await expect(threads.getByRole("link", { name: "Which runs escalated this week?", exact: true })).toBeVisible();
    });
  } finally {
    await deployment.close();
  }
});

test("the dashboard API refuses questions for a v1alpha2 factory", async ({ page }) => {
  const deployment = new Deployment();
  try {
    await deployment.start();
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, ALLOWED.login);

    const response = await page.request.post(`${deployment.url}/api/dashboard/factories/${FACTORY_NAME}/runs`, {
      data: { kind: "question", text: "Which runs escalated?" },
    });

    expect(response.status()).toBe(400);
    expect(await response.json()).toEqual({ error: "New run requires an Open Factory Spec 0.1 factory." });
  } finally {
    await deployment.close();
  }
});

test("the dashboard API refuses Restart and a follow-up before the Foreman answers", async ({ page }) => {
  const deployment = new Deployment();
  try {
    await deployment.start({ runsDriven: true, inlineStages: true });
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, ALLOWED.login);

    const api = `${deployment.url}/api/dashboard`;
    const factoryApi = `${api}/factories/${FACTORY_NAME}`;
    const created = await page.request.post(`${factoryApi}/runs`, {
      data: { kind: "question", text: "Which runs escalated?" },
    });
    const { run } = await created.json();
    const lookup = await page.request.get(`${factoryApi}/runs/${run.id}/thread`);
    const { thread } = await lookup.json();
    const [restart, followUp] = await Promise.all([
      page.request.post(`${api}/runs/${run.id}/restart`, { data: {} }),
      page.request.post(`${factoryApi}/threads/${thread.id}/follow-ups`, { data: { text: "What about last week?" } }),
    ]);
    const [restartBody, followUpBody] = await Promise.all([restart.json(), followUp.json()]);

    expect(created.status()).toBe(201);
    expect.soft(restart.status()).toBe(400);
    expect.soft(restartBody).toEqual({ error: "Submit a new question to start another run." });
    expect.soft(followUp.status()).toBe(423);
    expect(followUpBody).toEqual({ error: "Follow-ups are available after the Foreman answers." });
  } finally {
    await deployment.close();
  }
});
