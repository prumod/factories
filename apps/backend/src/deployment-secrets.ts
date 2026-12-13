/** The secrets the deployment itself holds, which no definition's redaction policy may drop. */
import { existsSync, readFileSync } from "node:fs";

import { resolveAuthFile } from "./agy.js";

/** The string values of a parsed JSON value, at any depth. */
function stringsIn(value: unknown): Array<string> {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(stringsIn);
  return [];
}

/** The agy OAuth token file's text, and each string in it when it is JSON; none when the file is missing. */
function agyAuthSecrets(): Array<string> {
  const path = resolveAuthFile();
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  try {
    return [text, ...stringsIn(JSON.parse(text))];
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
