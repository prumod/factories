import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { workerDatabaseUrl as databaseUrlOf } from "../../backend/dist/test/e2e/workers.js";

/** The world the suite runs in: the backend harness (apps/backend/test/e2e/server.ts) is started with these values. */
/** `E2E_PORT` moves the main server; the worker servers take the ports after it (`workerPort`). */
export const PORT = Number(process.env.E2E_PORT ?? 4173);
/** The main server: the chromium project's tests, which share it. */
export const BASE_URL = `http://127.0.0.1:${PORT}`;
/** factory.yaml `name` of the fixture definition. */
export const FACTORY_NAME = "e2e-factory";
/** factory.yaml `name` of the second fixture definition: the dashboard lists both factories. */
export const SECOND_FACTORY_NAME = "e2e-second";
/** The one GitHub login the deployment allows. */
export const ALLOWED = { login: "ada-operator", name: "Ada Operator" };
/** A GitHub user who is not allowed. */
export const OTHER = { login: "mallory", name: "Mallory Example" };
/** The main server's run data directory (FACTORY_DATA_DIR). */
export const DATA_DIR = process.env.E2E_DATA_DIR ?? join(tmpdir(), "factory-e2e-data");
/**
 * The TMPDIR of every e2e server (the main one, each worker's, each deployment's). A server makes temp files while its
 * modules load, so the directory must exist before one starts. It sits inside DATA_DIR and goes with it when the run
 * ends (global-setup.ts): Playwright kills the servers with SIGKILL, so a server cannot remove its own temp files.
 */
export const SERVER_TMP = join(DATA_DIR, "tmp");
mkdirSync(SERVER_TMP, { recursive: true });

/**
 * Each Playwright worker runs its seeded specs against its own server, database and data directory, so the
 * workers share no state. `workerIndex` is the worker running this code (Playwright sets TEST_PARALLEL_INDEX);
 * the config passes an index to start each worker's server.
 */
export const workerIndex = (): number => Number(process.env.TEST_PARALLEL_INDEX ?? 0);
export const workerPort = (i: number): number => PORT + 1 + i;
export const workerBaseUrl = (i = workerIndex()): string => `http://127.0.0.1:${workerPort(i)}`;
/** The worker's database: `factory_e2e_<i>` on the throwaway Postgres (apps/backend/test/with-postgres.sh), created by its server. */
export const workerDatabaseUrl = (i = workerIndex()): string => databaseUrlOf(i);
export const workerDataDir = (i = workerIndex()): string => join(tmpdir(), `factory-e2e-data-${i}`);
/** The value of CLAUDE_CODE_OAUTH_TOKEN in the server's environment: no screen and no API response may carry it. */
export const SECRET_VALUE = "sk-ant-oat01-e2e-environment-secret-value-0123456789";
/** Shaped like a GitHub token, so the definition's redaction policy matches it: the fixture definition's Workers, skills and automations all carry it. */
export const LEAKED_TOKEN = `ghp_${"Zq9Xw3Lm5N".repeat(4)}`;
/** Deployment secrets the fixture holds: no screen and no API response may carry any of them. */
export const GITHUB_APP = { id: "424242", privateKey: "e2e-github-app-private-key-body-5c1f8a77d3b2" };
/** The installation in the servers' `installation-id` file. */
export const INSTALLATION_ID = 987_654;
export const CLIENT_SECRET = "e2e-client-secret-9d2b6f41a07c";
export const SESSION_SECRET = "e2e-session-secret-0123456789abcdef0123456789abcdef";
export const SLACK_WEBHOOK = "https://hooks.slack.example/services/T0E2E/B0E2E/e2eWebhookSecret0123";
/** Where the server writes the factory_version it loaded (apps/backend/test/e2e/server.ts). */
export const VERSION_FILE = join(DATA_DIR, "factory-version");
/** Where the server writes the path of its fixture definition directory, so a test can change a file there after the definition loaded. */
export const DEFINITION_DIR_FILE = join(DATA_DIR, "definition-dir");

/** The backend harness's environment, as both Playwright configs start it (playwright.config.ts, playwright.live.config.ts). */
export const SERVER_ENV: Record<string, string> = {
  E2E_PORT: String(PORT),
  E2E_FACTORY_NAME: FACTORY_NAME,
  E2E_SECOND_FACTORY_NAME: SECOND_FACTORY_NAME,
  E2E_ALLOWED: `${ALLOWED.login}:${ALLOWED.name}`,
  E2E_OTHER: `${OTHER.login}:${OTHER.name}`,
  FACTORY_DATA_DIR: DATA_DIR,
  TMPDIR: SERVER_TMP,
  CLAUDE_CODE_OAUTH_TOKEN: SECRET_VALUE,
  E2E_LEAKED_TOKEN: LEAKED_TOKEN,
  E2E_GITHUB_APP_ID: GITHUB_APP.id,
  E2E_GITHUB_APP_PRIVATE_KEY: GITHUB_APP.privateKey,
  E2E_INSTALLATION_ID: String(INSTALLATION_ID),
  E2E_CLIENT_SECRET: CLIENT_SECRET,
  E2E_SESSION_SECRET: SESSION_SECRET,
  FACTORY_SLACK_WEBHOOK_URL: SLACK_WEBHOOK,
};
