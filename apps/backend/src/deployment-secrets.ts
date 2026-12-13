/** The secrets the deployment itself holds, which no definition's redaction policy may drop. */
import { existsSync, readFileSync } from "node:fs";

import { resolveAuthFile } from "./agy.js";

/** A key's letters and digits in lower case, so `tokenType`, `token_type` and `Token-Type` are one key. */
const normalizeKey = (key: string): string => key.toLowerCase().replaceAll(/[^a-z0-9]/g, "");

/** A key that describes a credential and holds none: `token_type`, `tokenUri`, `auth_provider_x509_cert_url`, `expires_at`. */
const METADATA_KEY = /(type|uri|url|endpoint)$|^(expiry|expiresat|expiresin|tokenexpiry)$/;

const isMetadataKey = (key: string): boolean => METADATA_KEY.test(normalizeKey(key));

/** The scalar values of a parsed JSON value at any depth, each with the key that names it (an array takes its key). */
function leaves(value: unknown, key = ""): Array<{ key: string; value: string }> {
  if (Array.isArray(value)) return value.flatMap((item) => leaves(item, key));
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([name, item]) => leaves(item, name));
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? [{ key, value: String(value) }]
    : [];
}

/** A value as it reads inside a JSON string (a PEM key's newlines become `\n`), which is how a transcript holds it. */
const jsonEscaped = (value: string): string => JSON.stringify(value).slice(1, -1);

/** Each value and its JSON-escaped form. */
const withEscaped = (values: Array<string>): Array<string> => values.flatMap((value) => [value, jsonEscaped(value)]);

/**
 * The agy OAuth token file's secrets; none when the file is missing. The whole text is secret, as it is for any file.
 * A JSON file adds every value in it at any depth, with its JSON-escaped form, except a value under a known metadata
 * key: when unsure, a value is redacted.
 */
function agyAuthSecrets(): Array<string> {
  const path = resolveAuthFile();
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  try {
    const values = leaves(JSON.parse(text))
      .filter(({ key }) => !isMetadataKey(key))
      .map(({ value }) => value);
    return withEscaped([text, ...values]);
  } catch {
    return withEscaped([text]);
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
