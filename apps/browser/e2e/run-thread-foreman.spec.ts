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

async function waitForActiveForeman(deployment: Deployment): Promise<void> {
  await expect.poll(() => deployment.agentWorking(), { timeout: 20_000 }).toBe(true);
}

test("the Run Thread receives a reply from the Foreman's active session", async ({ page }) => {
  test.setTimeout(75_000);
  const deployment = new Deployment();
  try {
    await deployment.start({ runsDriven: true, inlineStages: true });
    deployment.agentResult("triage", {
      skill: "triage",
      decision: "accept",
      summary: "Read the issue.",
      deliverable: "Review the issue",
      verification: "Check the scope",
    });
    deployment.agentResult("followup", { skill: "followup", reply: "I found a reproducible issue." });
    deployment.agentResult("transition", { skill: "transition", route: "rejected", reason: "This issue is tracked." });
    const runId = await deployment.seed.add({
      number: 614,
      title: "Check the active issue",
      state: "read",
      startedAt: new Date(),
    });
    await waitForActiveForeman(deployment);

    await page.goto(`${deployment.url}/runs/${runId}`);
    await signInOnGitHub(page, ALLOWED.login);
    await page.getByRole("button", { name: "Create Thread" }).click();
    const composer = page.getByRole("textbox", { name: "Follow-up" });
    await composer.fill("What did you find?");
    const form = page.locator("form").filter({ has: composer });
    const hasAction = await form.evaluate((element) => element.hasAttribute("action"));
    const hasMethod = await form.evaluate((element) => element.hasAttribute("method"));
    await page.getByRole("button", { name: "Send follow-up" }).click();
    await page.getByText("What did you find?", { exact: true }).waitFor();
    deployment.releaseAgents();
    await page.getByText("I found a reproducible issue.", { exact: true }).waitFor({
      timeout: 30_000,
    });
    const [stage, followUp] = await deployment.seed.workerSessions(runId);

    expect(hasAction).toBe(false);
    expect(hasMethod).toBe(false);
    expect(stage?.session).toBeTruthy();
    expect(followUp).toMatchObject({ stage: "read", session: stage?.session });
    expect(followUp?.sandbox).not.toBe(stage?.sandbox);
  } catch (error) {
    await test.info().attach("factory log", { body: deployment.log, contentType: "text/plain" });
    throw error;
  } finally {
    await deployment.close();
  }
});
