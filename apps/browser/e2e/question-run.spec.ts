import { expect, test } from "@playwright/test";

import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED } from "./world";

test("a person asks a question from New run and reads the Foreman's answer", async ({ page }) => {
  test.setTimeout(75_000);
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

    await expect(page.getByText("No runs escalated this week.", { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(deployment.repositoryWrites()).toEqual([]);
    expect((await page.request.get(`${deployment.url}/chat`)).status()).toBe(404);
    expect((await page.request.get(`${deployment.url}/api/dashboard/chat/history/old-chat`)).status()).toBe(404);
  } finally {
    await deployment.close();
  }
});
