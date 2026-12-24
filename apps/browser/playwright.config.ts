import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

import { defineConfig, devices } from "@playwright/test";

import { BASE_URL, SERVER_ENV, workerBaseUrl, workerDataDir, workerDatabaseUrl, workerPort } from "./e2e/world";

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
  "run-threads.spec.ts",
  "run-threads-attention.spec.ts",
];

const WORKERS = Number(process.env.E2E_WORKERS ?? Math.min(8, Math.max(4, availableParallelism())));

const backend = fileURLToPath(new URL("../backend", import.meta.url));

const server = (url: string, env: Record<string, string>) => ({
  command: "node dist/test/e2e/server.js",
  cwd: backend,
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
  ...(process.env.CI && { expect: { timeout: 15_000 } }),
  use: { baseURL: BASE_URL, trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] }, testIgnore: SEEDING },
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
