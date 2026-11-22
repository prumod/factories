/**
 * The dashboard's end-to-end suite: Chromium against the real backend serving the built app.
 * Run it from the repo root with `bun run e2e` (it builds both apps and starts a throwaway Postgres).
 * The chat with the real model is a separate check: playwright.live.config.ts.
 */
import { fileURLToPath } from "node:url";

import { defineConfig, devices } from "@playwright/test";

import { BASE_URL, SERVER_ENV } from "./e2e/world";

/** The specs that write runs into the suite's database (apps/backend/test/e2e/seed.ts). */
const SEEDING = ["runs.spec.ts", "run-page.spec.ts", "run-lanes.spec.ts", "run-transcript.spec.ts", "run-transcript-providers.spec.ts", "agents.spec.ts", "automations.spec.ts", "stakes.spec.ts", "contrast.spec.ts", "chat-approvals.spec.ts", "chat.spec.ts", "chat-tabs.spec.ts", "run-threads.spec.ts", "run-thread-chat.spec.ts", "run-threads-attention.spec.ts", "run-thread-gates.spec.ts"];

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
    env: SERVER_ENV,
  },
});
