import { expect, test } from "@playwright/test";

import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED } from "./world";

test("the run page groups a nested OFS Stage under its Scope and reruns it by Stage name", async ({ page }) => {
  const deployment = new Deployment();
  try {
    await deployment.start({ nestedScopes: true, runsDriven: true, holdStage: "review" });
    const id = await deployment.seed.add({
      number: 334,
      title: "Rerun nested implementation",
      startedAt: new Date(Date.now() - 4000),
      history: [
        { state: "work", at: new Date(Date.now() - 3000) },
        { state: "implement", at: new Date(Date.now() - 2000) },
        { state: "review", at: new Date(Date.now() - 1000) },
      ],
    });
    await page.goto(`${deployment.url}/runs/${id}`);
    await signInOnGitHub(page, ALLOWED.login);

    const phases = page.getByRole("list", { name: "Phases" });
    const scope = phases.getByRole("listitem", { name: "Build loop", exact: true });
    const implement = phases.getByRole("listitem", { name: "Build loop / Implement", exact: true });
    await test.step("The timeline shows the Scope and its Stage", async () => {
      await expect(scope).toBeVisible();
      await expect(implement.locator('[data-slot="stage-group"]')).toHaveText("Build loop");
    });

    await test.step("Rewind pauses at the Stage named implement", async () => {
      await implement.getByRole("button", { name: "Rewind to Build loop / Implement", exact: true }).click();
      await expect.poll(() => deployment.seed.runState(id)).toBe("STOPPED");
      await expect(page.getByText(/Resume at implement/)).toBeVisible();
    });

    await implement.getByRole("button", { name: "Rerun from Build loop / Implement", exact: true }).click();

    await expect.poll(() => deployment.seed.runState(id)).toBe("implement");
    await expect.poll(() => deployment.agentWorking()).toBe(true);
  } finally {
    await deployment.close();
  }
});
