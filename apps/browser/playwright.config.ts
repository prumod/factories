/**
 * The dashboard's end-to-end suite: Chromium against the real backend serving the built app.
 * Run it from the repo root with `bun run e2e` (it builds both apps and starts a throwaway Postgres).
 * The chat with the real model is a separate check: playwright.live.config.ts.
 */
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

import { defineConfig, devices } from "@playwright/test";

import { BASE_URL, SERVER_ENV, workerBaseUrl, workerDataDir, workerDatabaseUrl, workerPort } from "./e2e/world";

/** The specs that write runs into a worker's database (apps/backend/test/e2e/seed.ts). */
const SEEDING = [
  "runs.spec.ts",
  "run-page.spec.ts",
  "run-lanes.spec.ts",
  "run-transcript.spec.ts",
  "run-transcript-providers.spec.ts",
  "workers.spec.ts",
  "automations.spec.ts",
  "stakes.spec.ts",
  "contrast.spec.ts",
  "chat-approvals.spec.ts",
  "chat.spec.ts",
  "chat-tabs.spec.ts",
  "run-threads.spec.ts",
  "run-thread-chat.spec.ts",
  "run-threads-attention.spec.ts",
  "run-thread-gates.spec.ts",
  "blueprint-gates.spec.ts",
];

/** Parallel workers, each with its own server for the seeded specs (world.ts). E2E_WORKERS overrides it. */
const WORKERS = Number(process.env.E2E_WORKERS ?? Math.min(8, Math.max(4, availableParallelism())));

const backend = fileURLToPath(new URL("../backend", import.meta.url));

/** The backend harness on `url`. */
const server = (url: string, env: Record<string, string>) => ({
  command: "node dist/test/e2e/server.js",
  cwd: backend,
  // The dashboard's listener (the step API's port is internal and random here).
  url: `${url}/signed-out`,
  reuseExistingServer: false,
  stdout: "pipe" as const,
  stderr: "pipe" as const,
  timeout: 60_000,
  env,
});

export default defineConfig({
  testDir: "e2e",
  workers: WORKERS,
  globalSetup: "./e2e/global-setup.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  reporter: "list",
  // CI runs on runners that share one host with each other and with the factory (docs/running.md, "CI runner
  // host"); two e2e jobs at once have taken a page past the default 5 s. As in apps/backend/vitest.config.ts.
  ...(process.env.CI && { expect: { timeout: 15_000 } }),
  use: { baseURL: BASE_URL, trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] }, testIgnore: SEEDING },
    // Each file's tests run one at a time on one worker: they share that worker's database, and each starts from an empty one.
    { name: "seeded", use: { ...devices["Desktop Chrome"] }, testMatch: SEEDING, fullyParallel: false },
  ],
  webServer: [
    server(BASE_URL, SERVER_ENV),
    ...Array.from({ length: WORKERS }, (_, i) =>
      server(workerBaseUrl(i), {
        ...SERVER_ENV,
        E2E_PORT: String(workerPort(i)),
        FACTORY_DATA_DIR: workerDataDir(i),
        FACTORY_TEST_DATABASE_URL: workerDatabaseUrl(i),
      }),
    ),
  ],
});
