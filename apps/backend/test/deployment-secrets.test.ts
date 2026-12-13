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

  /** Write `content` as the agy token file and return a redactor that holds the deployment's secrets. */
  function redactorFor(content: string): Redactor {
    const dir = trackTmpDir(mkdtempSync(join(tmpdir(), "agy-auth-")));
    const file = join(dir, "antigravity-oauth-token");
    writeFileSync(file, content);
    process.env.FACTORY_AGY_AUTH_FILE = file;
    return new Redactor(policyWithoutGateway(), deploymentSecrets());
  }

  test("redact every value of the agy token file when it is JSON, whatever its key", () => {
    const redactor = redactorFor(
      JSON.stringify({
        access_token: "access-token-value-1",
        session: "session-value-2",
        pin: 9_876_543_210,
        ok: true,
      }),
    );

    expect(redactor.text("a access-token-value-1 b session-value-2 c 9876543210")).toBe(
      `a ${REDACTED} b ${REDACTED} c ${REDACTED}`,
    );
  });

  test("redact a value nested under any key, in objects and arrays", () => {
    const redactor = redactorFor(
      JSON.stringify({
        token: { value: "nested-value-secret", expires_at: "2026-12-31T00:00:00Z" },
        auth: { bearer: "nested-bearer-secret" },
        tokens: [{ value: "array-object-secret" }, "array-string-secret"],
      }),
    );

    expect(
      redactor.text(
        "nested-value-secret nested-bearer-secret array-object-secret array-string-secret 2026-12-31T00:00:00Z",
      ),
    ).toBe(`${REDACTED} ${REDACTED} ${REDACTED} ${REDACTED} 2026-12-31T00:00:00Z`);
  });

  test("redact a PEM key both as it reads and as JSON escapes it, as in a transcript", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\n-----END PRIVATE KEY-----\n";
    const redactor = redactorFor(JSON.stringify({ private_key: pem }));

    expect(redactor.text(`cat: ${pem}`)).toBe(`cat: ${REDACTED}`);
    expect(redactor.text(`{"output":"${JSON.stringify(pem).slice(1, -1)}"}`)).toBe(`{"output":"${REDACTED}"}`);
  });

  test("redact the whole file as it was written", () => {
    const text = JSON.stringify({ private_key: "pem-line-1\npem-line-2" }, null, 2);
    const redactor = redactorFor(text);

    expect(redactor.text(`cat: ${text}`)).toBe(`cat: ${REDACTED}`);
  });

  test("redact a top-level JSON string", () => {
    expect(redactorFor('"ya29.top-level-json-token"').text("t ya29.top-level-json-token")).toBe(`t ${REDACTED}`);
  });

  test("leave the metadata keys readable, in any case or separators", () => {
    const redactor = redactorFor(
      JSON.stringify({
        type: "authorized_user",
        token_type: "Bearer-token",
        tokenType: "Bearer-camel",
        token_uri: "https://oauth2.googleapis.com/token",
        tokenUri: "https://oauth2.googleapis.com/camel",
        authUri: "https://accounts.google.com/o/oauth2/auth",
        auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
        clientUrl: "https://client.example.test",
        expiry: "2026-12-31T00:00:00Z",
        expires_at: "2027-01-01T00:00:00Z",
        credentials: { client_secret: "client-secret-value-3" },
        access_token: "access-token-value-1",
      }),
    );

    const metadata =
      "authorized_user Bearer-token Bearer-camel https://oauth2.googleapis.com/token https://oauth2.googleapis.com/camel https://accounts.google.com/o/oauth2/auth https://client.example.test 2026-12-31T00:00:00Z 2027-01-01T00:00:00Z";
    expect(redactor.text(`${metadata} access-token-value-1 client-secret-value-3`)).toBe(
      `${metadata} ${REDACTED} ${REDACTED}`,
    );
  });

  test("redact a file that is not JSON as a whole", () => {
    expect(redactorFor("not json: oauth-token-value\n").text("see not json: oauth-token-value")).toBe(
      `see ${REDACTED}`,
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
