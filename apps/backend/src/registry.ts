/**
 * The owner's registry of factory repos: which repositories the connected GitHub accounts let the
 * factory see, registering one, and what each registered repository's factory folder is.
 * Registering writes only to the database, never to the repository.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RegisteredRepository, RepositoryList } from "@factory/api";

import type { GitHubApi } from "./adapters/github.js";
import { connectionTokens } from "./connections.js";
import type { CodeHostConnection, RegistryStore } from "./db.js";
import { DEFAULT_POLL_SECONDS, errorMessage, fetchDefinitions, NoFilesError, validationProblems, type DefinitionSource } from "./definition-source.js";
import type { GitHubApp, TokenSource } from "./github-app.js";

/** The registry could not read a repository listing from GitHub; the message says whose. */
export class ListingError extends Error {
  override name = "ListingError";
}

export type RegisterOutcome = { kind: "registered"; repo: string } | { kind: "already_registered" } | { kind: "not_visible" };

export interface Registry {
  /** Every repository the stored connections can see, read from GitHub now, each flagged when registered, and how many connections there are. Throws ListingError when GitHub cannot list one. */
  repositories(): Promise<RepositoryList>;
  /** Register `repo` on the connection that can see it. */
  register(repo: string): Promise<RegisterOutcome>;
  /** Every registered repository with the state of its folder; a repository GitHub cannot be asked about is `unreachable`. */
  registered(): Promise<RegisteredRepository[]>;
}

export interface RegistryDeps {
  db: RegistryStore;
  app: GitHubApp;
  /** A GitHub client that authenticates with `tokens`. */
  github(tokens: TokenSource): GitHubApi;
  /** The folder of a factory repo's default branch that holds its factory (the deployment's FACTORY_DEFINITIONS_PATH). */
  folder: string;
}

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The first reason in the validator's output, with the temporary folder it ran in named as the factory folder. */
function firstReason(problems: string, dir: string, folder: string): string {
  const line = problems.split("\n").find((l) => l.startsWith("INVALID ")) ?? problems.split("\n")[0] ?? "invalid";
  return line.replace(/^INVALID /, "").replaceAll(dir, folder);
}

/** The state of `repo`'s factory folder on its default branch. */
async function folderState(gh: GitHubApi, repo: string, folder: string): Promise<Pick<RegisteredRepository, "status" | "reason">> {
  const scratch = mkdtempSync(join(tmpdir(), "factory-repo-status-"));
  try {
    const { default_branch } = await gh.json("GET", `/repos/${repo}`);
    const source: DefinitionSource = { repo, branch: default_branch, path: folder, pollSeconds: DEFAULT_POLL_SECONDS, dataDir: scratch };
    const fetched = await fetchDefinitions(gh, source, null);
    if (fetched === null || !existsSync(join(fetched.dir, "factory.yaml"))) return { status: "no_configuration", reason: null };
    const problems = validationProblems(fetched.dir);
    return problems === null ? { status: "valid_configuration", reason: null } : { status: "invalid_configuration", reason: firstReason(problems, fetched.dir, folder) };
  } catch (e) {
    if (e instanceof NoFilesError) return { status: "no_configuration", reason: null };
    return { status: "unreachable", reason: errorMessage(e) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function createRegistry({ db, app, github, folder }: RegistryDeps): Registry {
  /** One client per connection, so each keeps its cached token. */
  const clients = new Map<number, GitHubApi>();
  const clientOf = (connection: CodeHostConnection) => {
    let gh = clients.get(connection.id);
    if (!gh) clients.set(connection.id, (gh = github(connectionTokens(app, connection))));
    return gh;
  };

  /** Each stored connection with the repositories it can see. */
  async function visible(): Promise<Array<{ connection: CodeHostConnection; repos: string[] }>> {
    return Promise.all(
      (await db.codeHostConnections()).map(async (connection) => {
        try {
          return { connection, repos: await app.installationRepositories(connection.installation_id) };
        } catch (e) {
          throw new ListingError(`GitHub could not list the repositories of ${connection.account_name ?? `installation ${connection.installation_id}`}: ${errorMessage(e)}`);
        }
      }),
    );
  }

  return {
    async repositories() {
      const registered = (await db.registrations()).map((r) => r.repo);
      const seen = await visible();
      const choices = seen.flatMap(({ repos }) => repos);
      return {
        connections: seen.length,
        repositories: [...new Set(choices)].sort((a, b) => a.localeCompare(b)).map((repo) => ({ repo, registered: registered.some((r) => sameRepo(r, repo)) })),
      };
    },

    async register(repo) {
      const holder = (await visible()).find(({ repos }) => repos.some((r) => sameRepo(r, repo)));
      if (!holder) return { kind: "not_visible" };
      const name = holder.repos.find((r) => sameRepo(r, repo))!;
      return (await db.addRegistration(name, holder.connection.id)) ? { kind: "registered", repo: name } : { kind: "already_registered" };
    },

    async registered() {
      const connections = new Map((await db.codeHostConnections()).map((c) => [c.id, c]));
      return Promise.all(
        (await db.registrations()).map(async ({ repo, connection_id }): Promise<RegisteredRepository> => {
          const connection = connections.get(connection_id);
          return { repo, ...(connection ? await folderState(clientOf(connection), repo, folder) : { status: "unreachable" as const, reason: "its GitHub connection is gone" }) };
        }),
      );
    },
  };
}
