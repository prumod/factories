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

const phase = (page: Page, label: string) =>
  page.getByRole("list", { name: "Phases" }).getByRole("listitem", { name: label, exact: true });
const panel = (page: Page) => page.getByRole("region", { name: "Try" });

/** How the first server ends, and what its exit looks like. */
const STOPS = [
  { signal: "SIGTERM", ended: { code: 0, signal: null } },
  { signal: "SIGKILL", ended: { code: null, signal: "SIGKILL" } },
] as const;

for (const { signal, ended } of STOPS) {
  test(`${signal} to the server mid-step: a new server re-attaches, and the step finishes as the same try`, async ({
    page,
  }) => {
    const deployment = new Deployment();
    try {
      await deployment.start({ runsDriven: true });
      deployment.agentResult("triage", REJECT);
      const id = await deployment.seed.add({
        number: 61,
        title: "Deploy mid-step",
        state: "triage",
        startedAt: new Date(Date.now() - MIN),
      });

      // The first server starts the step: its agent runs in a sandbox, held until the test lets it finish.
      await expect.poll(() => deployment.agentRunning(), { timeout: 30_000 }).toBe(true);
      expect(await deployment.seed.stepStatuses()).toEqual(["running"]);

      // A SIGTERM is a clean exit: no push is in progress, so the server does not wait. A SIGKILL gives no exit at all.
      expect(await deployment.terminate(signal)).toEqual(ended);
      expect(deployment.agentRunning()).toBe(true);

      await deployment.start({ runsDriven: true });
      deployment.releaseAgents();

      // The same step row, now finished: no second try, and no interruption.
      await expect.poll(() => deployment.seed.stepStatuses(), { timeout: 60_000 }).toEqual(["succeeded"]);

      await page.goto(`${deployment.url}/runs/${id}`);
      await signInOnGitHub(page, ALLOWED.login);
      await expect(page.getByRole("region", { name: "Timeline" })).toBeVisible();
      await phase(page, "Triage").getByRole("button", { name: "Triage workers" }).click();
      await phase(page, "Triage")
        .getByRole("group", { name: /^foreman\b/ })
        .getByRole("button", { name: /^foreman try \d/ })
        .click();
      await expect(panel(page)).toContainText("foreman try 1");
      await expect(panel(page).getByRole("list", { name: "History" }).getByRole("listitem")).toHaveText([
        /^Orchestrator restart at .+; re-attached$/,
      ]);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : error}\n--- the factory's log ---\n${deployment.log}`,
      );
    } finally {
      await deployment.close();
    }
  });
}
