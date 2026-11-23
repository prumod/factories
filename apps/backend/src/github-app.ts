/**
 * The factory's GitHub identity: a GitHub App installed on the target repo. Its installation
 * tokens expire after an hour; @octokit/auth-app caches one and mints a new one before it expires.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAppAuth } from "@octokit/auth-app";
import { request as defaultRequest } from "@octokit/request";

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

function readInstallation(dir: string): number {
  const path = join(dir, "installation-id");
  const installationId = Number(readFileSync(path, "utf-8").trim());
  if (!Number.isInteger(installationId) || installationId <= 0) throw new Error(`${path} must hold a positive integer`);
  return installationId;
}

/** The App's own identity: the app-id and private-key.pem files. */
function appIdentityFromDir(dir: string): Omit<AppCredentials, "installationId"> {
  const appId = readFileSync(join(dir, "app-id"), "utf-8").trim();
  if (appId === "") throw new Error(`${join(dir, "app-id")} is empty`);
  // The key is read as downloaded: trimming would drop the PEM's final newline.
  const privateKey = readFileSync(join(dir, "private-key.pem"), "utf-8");
  return { appId, privateKey };
}

/**
 * The App's settings for `scripts/setup.sh doctor`, which checks one installation: a directory with
 * app-id, installation-id and private-key.pem. A directory, not environment variables: the factory
 * reads only its deployment secrets from the environment (scripts/check-core.sh).
 */
export function appCredentialsFromDir(dir: string = GITHUB_APP_DIR): AppCredentials {
  const installationId = readInstallation(dir);
  return { ...appIdentityFromDir(dir), installationId };
}

/** A token source for one installation of the App. `request` replaces the HTTP client in tests. */
export function appTokens(c: AppCredentials, request?: Parameters<typeof createAppAuth>[0]["request"]): TokenSource {
  // Omit `request` when absent: createAppAuth merges its options over its default client, so an
  // explicit `request: undefined` would replace the default with nothing.
  const auth = createAppAuth({ appId: c.appId, privateKey: c.privateKey, installationId: c.installationId, ...(request && { request }) });
  return async () => (await auth({ type: "installation" })).token;
}

/** The factory's GitHub App: one token source per installation, and what the App itself can ask GitHub. */
export interface GitHubApp {
  /** The installation in the optional installation-id file; null without the file. */
  fileInstallation(): number | null;
  tokens(installationId: number): TokenSource;
  /** The name of the account that holds the installation. Rejects when GitHub cannot tell it. */
  accountName(installationId: number): Promise<string>;
}

/** How long a start waits for GitHub to name an installation's account. */
const ACCOUNT_LOOKUP_TIMEOUT_MS = 10_000;

/** The App from its settings directory. `request` replaces the HTTP client in tests. */
export function gitHubAppFromDir(dir: string = GITHUB_APP_DIR, request: typeof defaultRequest = defaultRequest, lookupTimeoutMs = ACCOUNT_LOOKUP_TIMEOUT_MS): GitHubApp {
  const identity = appIdentityFromDir(dir);
  return {
    fileInstallation: () => (existsSync(join(dir, "installation-id")) ? readInstallation(dir) : null),
    tokens: (installationId) => appTokens({ ...identity, installationId }, request),
    accountName: async (installationId) => {
      const { token } = await createAppAuth({ ...identity, request })({ type: "app" });
      const { data } = await request("GET /app/installations/{installation_id}", {
        installation_id: installationId,
        headers: { authorization: `bearer ${token}` },
        request: { signal: AbortSignal.timeout(lookupTimeoutMs) },
      });
      const account = data.account as { login?: string; slug?: string } | null;
      const name = account?.login ?? account?.slug;
      if (!name) throw new Error(`GitHub names no account for installation ${installationId}`);
      return name;
    },
  };
}
