import { existsSync, readFileSync } from "node:fs";

import { resolveAuthFile } from "./agy.js";

const normalizeKey = (key: string): string => key.toLowerCase().replaceAll(/[^a-z0-9]/g, "");

const METADATA_KEY = /(type|uri|url|endpoint)$|^(expiry|expiresat|expiresin|tokenexpiry)$/;

const isMetadataKey = (key: string): boolean => METADATA_KEY.test(normalizeKey(key));

function leaves(value: unknown, key = ""): Array<{ key: string; value: string }> {
  if (Array.isArray(value)) return value.flatMap((item) => leaves(item, key));
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([name, item]) => leaves(item, name));
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? [{ key, value: String(value) }]
    : [];
}

const jsonEscaped = (value: string): string => JSON.stringify(value).slice(1, -1);

const withEscaped = (values: Array<string>): Array<string> => values.flatMap((value) => [value, jsonEscaped(value)]);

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

export function deploymentSecrets(): Array<string> {
  const gatewayToken = process.env.FACTORY_CLAUDE_GATEWAY_TOKEN;
  return [...(gatewayToken ? [gatewayToken] : []), ...agyAuthSecrets()].filter((value) => value !== "");
}
