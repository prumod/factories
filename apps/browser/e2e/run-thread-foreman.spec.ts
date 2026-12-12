import { expect, test } from "@playwright/test";

import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED } from "./world";

test("a person sends a follow-up in the Run Thread and sees the Foreman's reply", async ({ page }) => {
  test.setTimeout(75_000);
  const deployment = new Deployment();
  try {
    await deployment.start({ runsDriven: true, inlineStages: true });
    deployment.agentResult("followup", { skill: "followup", reply: "The issue is outside this factory's scope." });
    const runId = await deployment.seed.add({
      number: 613,
      title: "Check the issue scope",
      state: "REJECTED",
      startedAt: new Date(),
    });
    deployment.releaseAgents();

    await page.goto(`${deployment.url}/runs/${runId}`);
    await signInOnGitHub(page, ALLOWED.login);
    await page.getByRole("button", { name: "Create Thread" }).click();
    await page.getByRole("textbox", { name: "Follow-up" }).fill("Why did this run end?", { timeout: 10_000 });
    await page.getByRole("button", { name: "Send follow-up" }).click();

    await expect(page.getByText("Why did this run end?", { exact: true })).toBeVisible();
    await expect(page.getByText("The issue is outside this factory's scope.", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
  } finally {
    await deployment.close();
  }
});
