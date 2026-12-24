import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAppAuth } from "@octokit/auth-app";
import { request as defaultRequest } from "@octokit/request";

import type { RepositoryIdentity } from "./db.js";

export type TokenSource = () => Promise<string>;

export interface AppCredentials {
  appId: string;
  installationId: number;
  privateKey: string;
}

export const GITHUB_APP_DIR = "/run/factory-github-app";

function readInstallation(dir: string): number {
  const path = join(dir, "installation-id");
  const installationId = Number(readFileSync(path, "utf8").trim());
  if (!Number.isInteger(installationId) || installationId <= 0) throw new Error(`${path} must hold a positive integer`);
  return installationId;
}

function appIdentityFromDir(dir: string): Omit<AppCredentials, "installationId"> {
  const appId = readFileSync(join(dir, "app-id"), "utf8").trim();
  if (appId === "") throw new Error(`${join(dir, "app-id")} is empty`);
  const privateKey = readFileSync(join(dir, "private-key.pem"), "utf8");
  return { appId, privateKey };
}

export function appCredentialsFromDir(dir: string = GITHUB_APP_DIR): AppCredentials {
  const installationId = readInstallation(dir);
  return { ...appIdentityFromDir(dir), installationId };
}

export function appTokens(c: AppCredentials, request?: Parameters<typeof createAppAuth>[0]["request"]): TokenSource {
  const auth = createAppAuth({
    appId: c.appId,
    privateKey: c.privateKey,
    installationId: c.installationId,
    ...(request && { request }),
  });
  return async () => (await auth({ type: "installation" })).token;
}

export interface GitHubApp {
  fileInstallation(): number | null;
  tokens(installationId: number): TokenSource;
  accountName(installationId: number): Promise<string>;
  slug(): Promise<string>;
  installationRepositories(installationId: number): Promise<Array<RepositoryIdentity>>;
}

const LISTING_PAGE_SIZE = 100;

const ACCOUNT_LOOKUP_TIMEOUT_MS = 10_000;

export function gitHubAppFromDir(
  dir: string = GITHUB_APP_DIR,
  request: typeof defaultRequest = defaultRequest,
  lookupTimeoutMs = ACCOUNT_LOOKUP_TIMEOUT_MS,
): GitHubApp {
  const identity = appIdentityFromDir(dir);
  const tokens = (installationId: number) => appTokens({ ...identity, installationId }, request);
  return {
    fileInstallation: () => (existsSync(join(dir, "installation-id")) ? readInstallation(dir) : null),
    tokens,
    installationRepositories: async (installationId) => {
      const token = await tokens(installationId)();
      const names: Array<RepositoryIdentity> = [];
      for (let page = 1; ; page++) {
        const { data } = await request("GET /installation/repositories", {
          per_page: LISTING_PAGE_SIZE,
          page,
          headers: { authorization: `bearer ${token}` },
          request: { signal: AbortSignal.timeout(lookupTimeoutMs) },
        });
        names.push(...data.repositories.map(({ id, full_name }) => ({ id: Number(id), name: full_name })));
        if (data.repositories.length < LISTING_PAGE_SIZE) return names;
      }
    },
    slug: async () => {
      const { token } = await createAppAuth({ ...identity, request })({ type: "app" });
      const { data } = await request("GET /app", {
        headers: { authorization: `bearer ${token}` },
        request: { signal: AbortSignal.timeout(lookupTimeoutMs) },
      });
      if (!data?.slug) throw new Error("GitHub names no slug for the App");
      return data.slug;
    },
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
