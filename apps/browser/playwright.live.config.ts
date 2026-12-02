/**
 * The live chat check: the dashboard chat on the real model (Claude on CLAUDE_CODE_OAUTH_TOKEN), with
 * the rest of the E2E world faked as in playwright.config.ts (GitHub, seeded runs, a throwaway
 * Postgres). Not part of `bun run e2e`: it needs a subscription token and spends its usage. Run it
 * from the repo root (docs/running.md, "Check the chat with the real model"):
 *
 *   CLAUDE_CODE_OAUTH_TOKEN=... bun run e2e:live
 *
 * The spec starts the backend itself (e2e-live/live-server.ts), so one test can restart it.
 */
import { defineConfig, devices } from "@playwright/test";

import { BASE_URL } from "./e2e/world";

export default defineConfig({
  testDir: "e2e-live",
  globalSetup: "./e2e/global-setup.ts",
  // One backend, one database: one test at a time.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: "list",
  // The model takes its time: a reply with a tool call or two can take a minute.
  timeout: 6 * 60_000,
  expect: { timeout: 120_000 },
  use: { baseURL: BASE_URL, trace: "retain-on-failure" },
  projects: [{ name: "live", use: { ...devices["Desktop Chrome"] } }],
});
