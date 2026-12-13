import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { deploymentSecrets } from "../src/deployment-secrets.js";
import { repoRoot } from "../src/paths.js";
import { REDACTED, Redactor } from "../src/redact.js";
import { trackTmpDir } from "./tmp-dirs.js";

const GATEWAY_TOKEN = "gw_super_secret_proxy_key_123456";
const SAVED = { token: process.env.FACTORY_CLAUDE_GATEWAY_TOKEN, agy: process.env.FACTORY_AGY_AUTH_FILE };

afterEach(() => {
  for (const [name, value] of [
    ["FACTORY_CLAUDE_GATEWAY_TOKEN", SAVED.token],
    ["FACTORY_AGY_AUTH_FILE", SAVED.agy],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function policyWithoutGateway(): string {
  const dir = trackTmpDir(mkdtempSync(join(tmpdir(), "redaction-")));
  const path = join(dir, "redaction.yaml");
  writeFileSync(
    path,
    'kind: redaction\nenv_values:\n  - CLAUDE_CODE_OAUTH_TOKEN\npatterns:\n  - "sk-ant-[A-Za-z0-9_-]{10,}"\n',
  );
  return path;
}

describe.each([
  ["the core's default policy", join(repoRoot(), "apps/backend/defaults/policies/redaction.yaml")],
  ["this repository's policy", join(repoRoot(), ".prumod-factory/policies/redaction.yaml")],
])("%s", (_name, path) => {
  test("redacts the Claude gateway token", () => {
    process.env.FACTORY_CLAUDE_GATEWAY_TOKEN = GATEWAY_TOKEN;

    expect(new Redactor(path).text(`ANTHROPIC_AUTH_TOKEN=${GATEWAY_TOKEN}`)).toBe(`ANTHROPIC_AUTH_TOKEN=${REDACTED}`);
  });
});

describe("the deployment's own secrets", () => {
  test("stay redacted under a definition policy that does not list them", () => {
    process.env.FACTORY_CLAUDE_GATEWAY_TOKEN = GATEWAY_TOKEN;

    const redactor = new Redactor(policyWithoutGateway(), deploymentSecrets());

    expect(redactor.text(`leaked: ${GATEWAY_TOKEN}`)).toBe(`leaked: ${REDACTED}`);
  });

  test("include the strings under the secret-bearing keys of the agy token file when it is JSON", () => {
    const dir = trackTmpDir(mkdtempSync(join(tmpdir(), "agy-auth-")));
    const file = join(dir, "antigravity-oauth-token");
    writeFileSync(
      file,
      JSON.stringify({ access_token: "access-token-value-1", refresh_token: "refresh-token-value-2", n: 1 }),
    );
    process.env.FACTORY_AGY_AUTH_FILE = file;

    const redactor = new Redactor(policyWithoutGateway(), deploymentSecrets());

    expect(redactor.text("a access-token-value-1 b refresh-token-value-2 c")).toBe(`a ${REDACTED} b ${REDACTED} c`);
  });

  test("leave the agy token file's metadata readable", () => {
    const dir = trackTmpDir(mkdtempSync(join(tmpdir(), "agy-auth-")));
    const file = join(dir, "antigravity-oauth-token");
    writeFileSync(
      file,
      JSON.stringify({
        type: "authorized_user",
        provider: "antigravity",
        token_type: "Bearer-token",
        token_uri: "https://oauth2.googleapis.com/token",
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
        credentials: { account: "production-account", client_secret: "client-secret-value-3", scopes: ["access-all"] },
        access_token: "access-token-value-1",
      }),
    );
    process.env.FACTORY_AGY_AUTH_FILE = file;

    const redactor = new Redactor(policyWithoutGateway(), deploymentSecrets());

    const metadata = "authorized_user antigravity Bearer-token production-account https://oauth2.googleapis.com/token";
    expect(redactor.text(`${metadata} access-token-value-1 client-secret-value-3`)).toBe(
      `${metadata} ${REDACTED} ${REDACTED}`,
    );
  });

  test("include a plain-text agy token file, trimmed", () => {
    const dir = trackTmpDir(mkdtempSync(join(tmpdir(), "agy-auth-")));
    const file = join(dir, "antigravity-oauth-token");
    writeFileSync(file, "plain-oauth-token-value\n");
    process.env.FACTORY_AGY_AUTH_FILE = file;

    expect(deploymentSecrets()).toContain("plain-oauth-token-value");
  });

  test("are empty when the deployment sets none", () => {
    delete process.env.FACTORY_CLAUDE_GATEWAY_TOKEN;
    process.env.FACTORY_AGY_AUTH_FILE = join(tmpdir(), "no-such-agy-auth-file");

    expect(deploymentSecrets()).toEqual([]);
  });
});
