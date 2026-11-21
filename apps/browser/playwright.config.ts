/**
 * The dashboard's end-to-end suite: Chromium against the real backend serving the built app.
 * Run it from the repo root with `bun run e2e` (it builds both apps and starts a throwaway Postgres).
 */
import { fileURLToPath } from "node:url";

import { defineConfig, devices } from "@playwright/test";

import { ALLOWED, BASE_URL, CLIENT_SECRET, DATA_DIR, FACTORY_NAME, SECOND_FACTORY_NAME, GITHUB_APP, LEAKED_TOKEN, OTHER, PORT, SECRET_VALUE, SESSION_SECRET, SLACK_WEBHOOK } from "./e2e/world";

/** The specs that write runs into the suite's database (apps/backend/test/e2e/seed.ts). */
const SEEDING = ["runs.spec.ts", "run-page.spec.ts", "run-lanes.spec.ts", "run-transcript.spec.ts", "agents.spec.ts", "automations.spec.ts", "contrast.spec.ts", "chat-approvals.spec.ts", "chat.spec.ts", "chat-tabs.spec.ts"];

const backend = fileURLToPath(new URL("../backend", import.meta.url));

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  reporter: "list",
  use: { baseURL: BASE_URL, trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] }, testIgnore: SEEDING },
    // These files seed runs into the one database and each test starts from an empty one: one test at a time.
    { name: "seeded", use: { ...devices["Desktop Chrome"] }, testMatch: SEEDING, fullyParallel: false, workers: 1 },
  ],
  webServer: {
    command: "node dist/test/e2e/server.js",
    cwd: backend,
    // The dashboard's listener (the step API's port is internal and random here).
    url: `${BASE_URL}/signed-out`,
    reuseExistingServer: false,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
    env: {
      E2E_PORT: String(PORT),
      E2E_FACTORY_NAME: FACTORY_NAME,
      E2E_SECOND_FACTORY_NAME: SECOND_FACTORY_NAME,
      E2E_ALLOWED: `${ALLOWED.login}:${ALLOWED.name}`,
      E2E_OTHER: `${OTHER.login}:${OTHER.name}`,
      FACTORY_DATA_DIR: DATA_DIR,
      CLAUDE_CODE_OAUTH_TOKEN: SECRET_VALUE,
      E2E_LEAKED_TOKEN: LEAKED_TOKEN,
      E2E_GITHUB_APP_ID: GITHUB_APP.id,
      E2E_GITHUB_APP_PRIVATE_KEY: GITHUB_APP.privateKey,
      E2E_CLIENT_SECRET: CLIENT_SECRET,
      E2E_SESSION_SECRET: SESSION_SECRET,
      FACTORY_SLACK_WEBHOOK_URL: SLACK_WEBHOOK,
    },
  },
});
