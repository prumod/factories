/**
 * An Orchestrator restart while a step's agent works (spec #282, ticket #287). The server is the real `serve` with the real
 * step handlers on a real Postgres; its sandboxes outlive it (`Deployment.start({ runsDriven: true })`), and the agent in
 * one is a process of its own. The first server is stopped mid-step, a second one starts on the same database and the same
 * sandboxes, and the step finishes as the same try, with its Summary showing the re-attach.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED } from "./world";

test.use({ timezoneId: "UTC", locale: "en-US" });
test.setTimeout(150_000);

const MIN = 60 * 1000;
/** The triage Worker's result: the run is rejected, the shortest way to finish a run. */
const REJECT = { skill: "triage", decision: "reject", summary: "out of scope", reason: "out of scope" };

/** How the first server ends: a SIGTERM is a clean exit, a SIGKILL gives none. */
const STOPS = [
  { signal: "SIGTERM", ended: { code: 0, signal: null } },
  { signal: "SIGKILL", ended: { code: null, signal: "SIGKILL" } },
] as const;

async function waitForCompletedSteps(deployment: Deployment, count: number): Promise<void> {
  const completed = Array.from({ length: count }, () => "succeeded");
  await expect.poll(() => deployment.seed.stepStatuses(), { timeout: 30_000 }).toEqual(completed);
}

async function waitForStage(deployment: Deployment, runId: string, stage: string): Promise<void> {
  await expect.poll(() => deployment.seed.runState(runId), { timeout: 30_000 }).toBe(stage);
}

test("the Foreman resumes its session after the Orchestrator restarts between inline Stages", async () => {
  const deployment = new Deployment();
  const options = { runsDriven: true, inlineStages: true };
  try {
    await deployment.start({ ...options, holdStage: "decide" });
    deployment.agentResult("triage", {
      skill: "triage",
      decision: "accept",
      summary: "Read the issue",
      deliverable: "Assess the request",
      verification: "Explain the decision",
    });
    const id = await deployment.seed.add({
      number: 62,
      title: "Deploy between Stages",
      state: "read",
      startedAt: new Date(Date.now() - MIN),
    });
    deployment.releaseAgents();
    await waitForStage(deployment, id, "decide");
    const ended = await deployment.terminate("SIGKILL");
    const stopped = await deployment.seed.stepStatuses();
    const [first] = await deployment.seed.workerSessions(id);

    deployment.agentResult("triage", REJECT);
    await deployment.start(options);
    await waitForCompletedSteps(deployment, 2);
    const [, second] = await deployment.seed.workerSessions(id);

    expect(ended).toEqual({ code: null, signal: "SIGKILL" });
    expect(stopped).toEqual(["succeeded"]);
    expect(first?.stage).toBe("read");
    expect(second?.stage).toBe("decide");
    expect(first?.sandbox).toBeTruthy();
    expect(second?.sandbox).toBeTruthy();
    expect(second?.sandbox).not.toBe(first?.sandbox);
    expect(first?.session).toBeTruthy();
    expect(second?.session).toBe(first?.session);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : error}\n--- the factory's log ---\n${deployment.log}`);
  } finally {
    await deployment.close();
  }
});

/** A run whose triage step is mid-agent in a sandbox, with the first server stopped by `signal`. Returns the run and how the server ended. */
async function stoppedMidStep(deployment: Deployment, signal: "SIGTERM" | "SIGKILL") {
  await deployment.start({ runsDriven: true });
  deployment.agentResult("triage", REJECT);
  const id = await deployment.seed.add({
    number: 61,
    title: "Deploy mid-step",
    state: "triage",
    startedAt: new Date(Date.now() - MIN),
  });
  // The first server starts the step: its agent runs in a sandbox, held until the test lets it finish.
  await expect.poll(() => deployment.agentWorking(), { timeout: 30_000 }).toBe(true);
  const ended = await deployment.terminate(signal);
  return { id, ended, agentSurvived: deployment.agentRunning() };
}

/** A new server on the same database and sandboxes, and the agent let go: the steps' statuses once none runs any more. */
async function finishedAcrossOrchestratorRestart(deployment: Deployment): Promise<Array<string>> {
  await deployment.start({ runsDriven: true });
  deployment.releaseAgents();
  await expect.poll(() => deployment.seed.stepStatuses(), { timeout: 60_000 }).not.toContain("running");
  return deployment.seed.stepStatuses();
}

/** The History list on the Summary of the run's triage try. */
async function triageHistory(page: Page, deployment: Deployment, runId: string) {
  await page.goto(`${deployment.url}/runs/${runId}`);
  await signInOnGitHub(page, ALLOWED.login);
  await expect(page.getByRole("region", { name: "Timeline" })).toBeVisible();
  const triage = page.getByRole("list", { name: "Phases" }).getByRole("listitem", { name: "Triage", exact: true });
  await triage.getByRole("button", { name: "Triage workers" }).click();
  await triage
    .getByRole("group", { name: /^foreman\b/ })
    .getByRole("button", { name: /^foreman try \d/ })
    .click();
  return page.getByRole("region", { name: "Try" }).getByRole("list", { name: "History" }).getByRole("listitem");
}

for (const { signal, ended } of STOPS) {
  test(`${signal} to the server mid-step: a new server re-attaches, and the step finishes as the same try`, async ({
    page,
  }) => {
    const deployment = new Deployment();
    try {
      const first = await stoppedMidStep(deployment, signal);
      const statuses = await finishedAcrossOrchestratorRestart(deployment);
      const history = await triageHistory(page, deployment, first.id);

      expect(first.ended).toEqual(ended);
      expect(first.agentSurvived).toBe(true);
      // The same step row, now finished: no second try, and no interruption.
      expect(statuses).toEqual(["succeeded"]);
      await expect(history).toHaveText([/^Orchestrator restart at .+; re-attached$/]);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : error}\n--- the factory's log ---\n${deployment.log}`,
      );
    } finally {
      await deployment.close();
    }
  });
}
