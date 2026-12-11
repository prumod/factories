import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { ofsFactoryFolder } from "../../backend/dist/test/e2e/factory-folder.js";
import { Deployment } from "./deployment";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, INSTALLATION_ID } from "./world";

const FACTORY = "acme-ofs";

/** Spec features the factory loads but does not run yet (#331) are badged where the dashboard lists them. */
test.describe("a 0.1 definition's scorer, benchmark, webhook and integrations", () => {
  test.setTimeout(90_000);
  let deployment: Deployment;

  test.beforeAll(async () => {
    deployment = new Deployment();
    await deployment.start();
  });
  test.afterAll(async () => {
    await deployment.close();
  });

  const openDefinition = async (page: Page) => {
    deployment.setGitHub({
      installations: { [INSTALLATION_ID]: ["acme/ofs"] },
      repos: { "acme/ofs": { files: ofsFactoryFolder({ name: FACTORY }) } },
    });
    await page.goto(`${deployment.url}/runs`);
    await signInOnGitHub(page, ALLOWED.login);
    const response = await page.request.post(`${deployment.url}/api/dashboard/repositories`, {
      data: { repo: "acme/ofs" },
      headers: { Origin: deployment.url },
    });
    expect(response.status()).toBe(201);
    await expect(
      page.getByRole("complementary").getByRole("navigation").getByRole("button", { name: FACTORY, exact: true }),
    ).toBeVisible({ timeout: 20_000 });
    await page.goto(`${deployment.url}/factories/${FACTORY}/definition`);
  };

  test("the Definition screen badges a loaded scorer as not running yet, and every other file of that kind", async ({
    page,
  }) => {
    await openDefinition(page);

    const file = (name: string) => page.getByRole("tree", { name: "Definition files" }).getByRole("treeitem", { name });
    for (const name of [
      "quality/scorer.md",
      "bench/suite.yaml",
      "bench/tasks/first.yaml",
      "sentry.yaml",
      "factory.yaml",
    ]) {
      await expect(file(name).getByText("not running yet")).toBeVisible();
    }
    await expect(file("quality/scorer.md").getByText("not running yet")).toHaveAttribute("title", "scorer");
    await expect(file("factory.yaml").getByText("not running yet")).toHaveAttribute("title", "integrations");
    await expect(file("builder/worker.md").getByText("not running yet")).toHaveCount(0);
    await expect(page.getByRole("tree", { name: "Definition files" })).toContainText("Scorers");

    await file("quality/scorer.md").click();
    const contents = page.getByRole("region", { name: "Contents of scorers/quality/scorer.md" });
    await expect(contents.getByText("not running yet")).toHaveAttribute("title", "scorer");
    await file("builder/worker.md").click();
    const worker = page.getByRole("region", { name: "Contents of workers/builder/worker.md" });
    await expect(worker).toBeVisible();
    await expect(worker.getByText("not running yet")).toHaveCount(0);
  });
});
