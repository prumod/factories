import { tmpdir } from "node:os";
import { join } from "node:path";

/** The world the suite runs in: the backend harness (apps/backend/test/e2e/server.ts) is started with these values. */
/** `E2E_PORT` and `E2E_DATA_DIR` give each shard of apps/backend/test/e2e/shards.mjs its own server; unset, the single-server defaults. */
export const PORT = Number(process.env.E2E_PORT ?? 4173);
export const BASE_URL = `http://127.0.0.1:${PORT}`;
/** factory.yaml `name` of the fixture definition. */
export const FACTORY_NAME = "e2e-factory";
/** factory.yaml `name` of the second fixture definition: the dashboard lists both factories. */
export const SECOND_FACTORY_NAME = "e2e-second";
/** The one GitHub login the deployment allows. */
export const ALLOWED = { login: "ada-operator", name: "Ada Operator" };
/** A GitHub user who is not allowed. */
export const OTHER = { login: "mallory", name: "Mallory Example" };
/** The server's run data directory (FACTORY_DATA_DIR): seeded tries store their transcripts there. */
export const DATA_DIR = process.env.E2E_DATA_DIR ?? join(tmpdir(), "factory-e2e-data");
/** The value of CLAUDE_CODE_OAUTH_TOKEN in the server's environment: no screen and no API response may carry it. */
export const SECRET_VALUE = "sk-ant-oat01-e2e-environment-secret-value-0123456789";
/** Shaped like a GitHub token, so the definition's redaction policy matches it: the fixture definition's agents, skills and automations all carry it. */
export const LEAKED_TOKEN = `ghp_${"Zq9Xw3Lm5N".repeat(4)}`;
/** Deployment secrets the fixture holds: no screen and no API response may carry any of them. */
export const GITHUB_APP = { id: "424242", privateKey: "e2e-github-app-private-key-body-5c1f8a77d3b2" };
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
  CLAUDE_CODE_OAUTH_TOKEN: SECRET_VALUE,
  E2E_LEAKED_TOKEN: LEAKED_TOKEN,
  E2E_GITHUB_APP_ID: GITHUB_APP.id,
  E2E_GITHUB_APP_PRIVATE_KEY: GITHUB_APP.privateKey,
  E2E_CLIENT_SECRET: CLIENT_SECRET,
  E2E_SESSION_SECRET: SESSION_SECRET,
  FACTORY_SLACK_WEBHOOK_URL: SLACK_WEBHOOK,
};
