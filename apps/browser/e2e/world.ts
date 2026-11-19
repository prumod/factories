import { tmpdir } from "node:os";
import { join } from "node:path";

/** The world the suite runs in: the backend harness (apps/backend/test/e2e/server.ts) is started with these values. */
export const PORT = 4173;
export const BASE_URL = `http://127.0.0.1:${PORT}`;
/** factory.yaml `name` of the fixture definition. */
export const FACTORY_NAME = "e2e-factory";
/** The one GitHub login the deployment allows. */
export const ALLOWED = { login: "ada-operator", name: "Ada Operator" };
/** A GitHub user who is not allowed. */
export const OTHER = { login: "mallory", name: "Mallory Example" };
/** The server's run data directory (FACTORY_DATA_DIR): seeded tries store their transcripts there. */
export const DATA_DIR = join(tmpdir(), "factory-e2e-data");
/** The value of CLAUDE_CODE_OAUTH_TOKEN in the server's environment: no screen and no API response may carry it. */
export const SECRET_VALUE = "sk-ant-oat01-e2e-environment-secret-value-0123456789";
/** Shaped like a GitHub token, so the definition's redaction policy matches it: the fixture definition's agents, skills and automations all carry it. */
export const LEAKED_TOKEN = `ghp_${"Zq9Xw3Lm5N".repeat(4)}`;
