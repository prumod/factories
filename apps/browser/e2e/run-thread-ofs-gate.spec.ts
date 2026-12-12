import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, LEAKED_TOKEN } from "./world";

async function waitForGate(deployment: Deployment, runId: string): Promise<void> {
  await expect.poll(() => deployment.seed.runState(runId), { timeout: 30_000 }).toBe("AWAIT_GATE");
}

async function expectGatePrompt(page: Page): Promise<void> {
  const prompt = page.getByRole("region", { name: "Prompt" });
  await expect(prompt).toContainText("Is the release ready?");
  await expect(prompt).toContainText("Release assessed with [REDACTED]");
  await expect(prompt).not.toContainText(LEAKED_TOKEN);
  await expect(page.getByRole("region", { name: "Decide at Release approval" }).getByRole("button")).toHaveText([
    "Send reply",
  ]);
}

async function expectGateToRefuseFollowUp(page: Page, deployment: Deployment): Promise<void> {
  const threadId = new URL(page.url()).pathname.split("/").at(-1);
  const followUp = await page.request.post(
    `${deployment.url}/api/dashboard/factories/${FACTORY_NAME}/threads/${threadId}/follow-ups`,
    { data: { text: "What did you find?" } },
  );
  const refusal = await followUp.json();

  expect(followUp.status()).toBe(423);
  expect(refusal).toMatchObject({
    error: "Reply to the open Gate or Question before sending a follow-up.",
  });
}

test("a person answers a 0.1 Gate by replying in the Run Thread", async ({ page }) => {
  test.setTimeout(75_000);
  const deployment = new Deployment();
  try {
    await deployment.start({ runsDriven: true, inlineStages: true });
    deployment.agentResult("triage", {
      skill: "triage",
      decision: "accept",
      summary: `Release assessed with ${LEAKED_TOKEN}`,
      deliverable: "Review release readiness",
      verification: "Check the release",
    });
    deployment.agentResult("transition", { skill: "transition", route: "rejected", reason: "Release declined" });
    const runId = await deployment.seed.add({
      number: 612,
      title: "Check release readiness",
      state: "release",
      startedAt: new Date(),
    });
    deployment.releaseAgents();
    await waitForGate(deployment, runId);

    await page.goto(`${deployment.url}/runs/${runId}`);
    await signInOnGitHub(page, ALLOWED.login);
    await page.getByRole("link", { name: "Open Thread" }).click();
    await expectGatePrompt(page);
    await expectGateToRefuseFollowUp(page, deployment);
    const reply = page.getByRole("region", { name: "Decide at Release approval" });

    await reply.getByRole("textbox", { name: "Reply" }).fill(`Decline and rotate ${LEAKED_TOKEN}`);
    await reply.getByRole("button", { name: "Send reply" }).click();

    await expect(page.getByRole("list", { name: "Run milestones" })).toContainText("Decline and rotate [REDACTED]");
    await expect.poll(() => deployment.seed.runState(runId), { timeout: 30_000 }).toBe("REJECTED");
  } catch (error) {
    await test.info().attach("factory log", { body: deployment.log, contentType: "text/plain" });
    throw error;
  } finally {
    await deployment.close();
  }
});
