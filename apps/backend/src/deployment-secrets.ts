/** The secrets the deployment itself holds, which no definition's redaction policy may drop. */
import { existsSync, readFileSync } from "node:fs";

import { resolveAuthFile } from "./agy.js";

/** A key that names a secret: `access_token`, `client_secret`, `api_key`, `password`, `credential`, `cookie`, `auth`. */
const SECRET_KEY = /token|secret|key|password|credential|cookie|auth/i;
/** A key that describes a secret and holds none: `token_type`, `token_uri`, `auth_uri`, `auth_provider_x509_cert_url`. */
const METADATA_KEY = /(^|_)(type|uri|url|endpoint)$/i;

function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key) && !METADATA_KEY.test(key);
}

/** The strings of a parsed JSON value that sit under a secret-bearing key, at any depth; an array takes its key's verdict. */
function secretsIn(value: unknown, key = ""): Array<string> {
  if (typeof value === "string") return isSecretKey(key) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((item) => secretsIn(item, key));
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([name, item]) => secretsIn(item, name));
  return [];
}

/**
 * The agy OAuth token file's secrets; none when the file is missing. A JSON file gives the strings under its
 * secret-bearing keys, so its metadata stays readable; any other text is secret as a whole.
 */
function agyAuthSecrets(): Array<string> {
  const path = resolveAuthFile();
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  try {
    return secretsIn(JSON.parse(text));
  } catch {
    return [text];
  }
}

/**
 * The values to give a `Redactor` as `extra`: the gateway token every Claude sandbox receives as `ANTHROPIC_AUTH_TOKEN`,
 * and the agy OAuth token file that is staged into every agy sandbox.
 */
export function deploymentSecrets(): Array<string> {
  const gatewayToken = process.env.FACTORY_CLAUDE_GATEWAY_TOKEN;
  return [...(gatewayToken ? [gatewayToken] : []), ...agyAuthSecrets()].filter((value) => value !== "");
}
