/**
 * The dashboard's end-to-end suite: Chromium against the real backend serving the built app.
 * Run it from the repo root with `bun run e2e` (it builds both apps and starts a throwaway Postgres).
 */
import { fileURLToPath } from "node:url";

import { defineConfig, devices } from "@playwright/test";

import { ALLOWED, BASE_URL, FACTORY_NAME, OTHER, PORT } from "./e2e/world";

const backend = fileURLToPath(new URL("../backend", import.meta.url));

export default defineConfig({
  testDir: "e2e",
  // The files that seed runs share one database and each starts from an empty one: they take turns.
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: "list",
  use: { baseURL: BASE_URL, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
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
      E2E_ALLOWED: `${ALLOWED.login}:${ALLOWED.name}`,
      E2E_OTHER: `${OTHER.login}:${OTHER.name}`,
    },
  },
});
