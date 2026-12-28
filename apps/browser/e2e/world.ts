import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { workerDatabaseUrl as databaseUrlOf } from "../../backend/dist/test/e2e/workers.js";

export const PORT = Number(process.env.E2E_PORT ?? 4173);
export const BASE_URL = `http://127.0.0.1:${PORT}`;
export const FACTORY_NAME = "e2e-factory";
export const SECOND_FACTORY_NAME = "e2e-second";
export const ALLOWED = { login: "ada-operator", name: "Ada Operator" };
export const OTHER = { login: "mallory", name: "Mallory Example" };
export const DATA_DIR = process.env.E2E_DATA_DIR ?? join(tmpdir(), "factory-e2e-data");
export const SERVER_TMP = join(DATA_DIR, "tmp");
mkdirSync(SERVER_TMP, { recursive: true });

export const workerIndex = (): number => Number(process.env.TEST_PARALLEL_INDEX ?? 0);
export const workerPort = (i: number): number => PORT + 1 + i;
export const workerBaseUrl = (i = workerIndex()): string => `http://127.0.0.1:${workerPort(i)}`;
export const workerDatabaseUrl = (i = workerIndex()): string => databaseUrlOf(i);
export const workerDataDir = (i = workerIndex()): string => join(tmpdir(), `factory-e2e-data-${i}`);
export const SECRET_VALUE = "sk-ant-oat01-e2e-environment-secret-value-0123456789";
export const LEAKED_TOKEN = `ghp_${"Zq9Xw3Lm5N".repeat(4)}`;
export const GITHUB_APP = { id: "424242", privateKey: "e2e-github-app-private-key-body-5c1f8a77d3b2" };
export const INSTALLATION_ID = 987_654;
export const CLIENT_SECRET = "e2e-client-secret-9d2b6f41a07c";
export const SESSION_SECRET = "e2e-session-secret-0123456789abcdef0123456789abcdef";
export const SLACK_WEBHOOK = "https://hooks.slack.example/services/T0E2E/B0E2E/e2eWebhookSecret0123";
export const VERSION_FILE = join(DATA_DIR, "factory-version");
export const DEFINITION_DIR_FILE = join(DATA_DIR, "definition-dir");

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
