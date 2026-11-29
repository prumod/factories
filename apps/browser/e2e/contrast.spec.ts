/**
 * Colour contrast on every built screen (issue #40), measured in the browser: text 4.5:1 (large text
 * 3:1), and control edges, state fills, icons and focus rings 3:1. Translucent colours are blended over
 * what is really behind them. Inactive (disabled) components are exempt, as in WCAG.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { measureFocus, measureStatic } from "./contrast-page";
import type { Finding } from "./contrast-page";
import { seedFixture, signIn, signedInScreens, signedOutScreens } from "./screens";
import type { Fixture } from "./screens";
import { FACTORY_NAME, workerBaseUrl, workerDatabaseUrl, workerDataDir } from "./world";

test.use({ timezoneId: "UTC", locale: "en-US" });

test.use({ baseURL: workerBaseUrl() });
const seed = new Seed({ databaseUrl: workerDatabaseUrl(), dataDir: workerDataDir(), factory: FACTORY_NAME });
test.afterAll(() => seed.close());

/** A row of each kind that lights up under the pointer. */
const HOVERABLE = ['[data-slot="collapsible-trigger"]', '[data-slot="tree-label"]', "tbody tr", '[data-slot="button"]'];

/** Screens whose subject opens under the pointer: it stays where it is. */
const KEEP_POINTER = new Set(["run-tooltip"]);

const FOCUSABLE = 'a[href], button, select, input, textarea, [role="tab"], [data-slot="tree-label"]';

const report = (findings: Array<Finding>) =>
  findings.map((f) => `${f.kind} ${f.ratio.toFixed(2)}:1 (needs ${f.need}) ${f.what} ${f.fg} on ${f.bg}`).join("\n");

async function measure(page: Page, keepPointer = false): Promise<Array<Finding>> {
  if (!keepPointer) await page.mouse.move(0, 0);
  else await expect(page.getByRole("tooltip")).toBeVisible();
  const findings = await page.evaluate(measureStatic, "rest");
  const known = new Set(findings.map((f) => `${f.kind} ${f.what}`));
  for (const selector of HOVERABLE) {
    const row = page.locator(selector).first();
    if (!(await row.isVisible())) continue;
    await row.hover();
    for (const f of await page.evaluate(measureStatic, "hover"))
      if (!known.has(`${f.kind} ${f.what}`)) findings.push({ ...f, what: `${f.what} (hovered)` });
  }
  await page.mouse.move(0, 0);
  await page.keyboard.press("Tab");
  const controls = page.locator(FOCUSABLE);
  const seen = new Set<string>();
  for (let i = 0, n = await controls.count(); i < n; i++) {
    const control = controls.nth(i);
    if (!(await control.isVisible())) continue;
    await control.focus();
    const f = await page.evaluate(measureFocus);
    if (f && !seen.has(f.what)) {
      seen.add(f.what);
      findings.push(f);
    }
  }
  return findings;
}

for (const screen of signedOutScreens) {
  test(`${screen.name}: text, edges and focus rings have enough contrast`, async ({ browser }) => {
    const page = await screen.open(browser);
    expect(report(await measure(page))).toBe("");
  });
}

test.describe("signed in", () => {
  let fixture: Fixture;
  let page: Page;
  test.beforeAll(async ({ browser }) => {
    fixture = await seedFixture(seed);
    page = await (await browser.newContext({ timezoneId: "UTC", locale: "en-US", baseURL: workerBaseUrl() })).newPage();
    await signIn(page);
  });
  test.afterAll(() => page.context().close());

  for (const name of [
    "runs",
    "run",
    "run-try-summary",
    "run-try-transcript",
    "run-try-raw",
    "run-tooltip",
    "workers",
    "worker-settings",
    "worker-prompt",
    "worker-tries",
    "automations",
    "stakes",
    "definition",
    "definition-file",
    "settings",
    "access",
  ]) {
    test(`${name}: text, edges and focus rings have enough contrast`, async () => {
      await signedInScreens(fixture)
        .find((s) => s.name === name)!
        .open(page);
      expect(report(await measure(page, KEEP_POINTER.has(name)))).toBe("");
    });
  }
});
