/**
 * The factory's GitHub identity: a GitHub App installed on the target repo. Its installation
 * tokens expire after an hour; @octokit/auth-app caches one and mints a new one before it expires.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAppAuth } from "@octokit/auth-app";

/** Returns a token that is valid now. Every GitHub request and every git push asks for one. */
export type TokenSource = () => Promise<string>;

export interface AppCredentials {
  appId: string;
  installationId: number;
  /** The App's private key, PEM. */
  privateKey: string;
}

/** Where the factory service finds the App's settings: a read-only mount (deploy/docker-compose.yml). */
export const GITHUB_APP_DIR = "/run/factory-github-app";

/**
 * The App's settings from a directory with three files: app-id, installation-id and
 * private-key.pem. A directory, not environment variables: the factory reads only its
 * deployment secrets from the environment (scripts/check-core.sh).
 */
export function appCredentialsFromDir(dir: string = GITHUB_APP_DIR): AppCredentials {
  const read = (name: string) => readFileSync(join(dir, name), "utf-8").trim();
  const installationId = Number(read("installation-id"));
  if (!Number.isInteger(installationId) || installationId <= 0) {
    throw new Error(`${join(dir, "installation-id")} must hold a positive integer`);
  }
  const appId = read("app-id");
  if (appId === "") throw new Error(`${join(dir, "app-id")} is empty`);
  // The key is read as downloaded: trimming would drop the PEM's final newline.
  const privateKey = readFileSync(join(dir, "private-key.pem"), "utf-8");
  return { appId, installationId, privateKey };
}

/** A token source for one installation of the App. `request` replaces the HTTP client in tests. */
export function appTokens(c: AppCredentials, request?: Parameters<typeof createAppAuth>[0]["request"]): TokenSource {
  // Omit `request` when absent: createAppAuth merges its options over its default client, so an
  // explicit `request: undefined` would replace the default with nothing.
  const auth = createAppAuth({ appId: c.appId, privateKey: c.privateKey, installationId: c.installationId, ...(request && { request }) });
  return async () => (await auth({ type: "installation" })).token;
}
