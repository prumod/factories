/**
 * The owner's registry of factory repos: which repositories the connected GitHub accounts let the
 * factory see, registering one, and what each registered repository's factory folder is.
 * Registering writes only to the database, never to the repository.
 */
import type { RegisteredRepository, RepositoryList } from "@factory/api";

import type { CodeHostConnection, RegistryStore, RepositoryIdentity } from "./db.js";
import { errorMessage } from "./definition-source.js";
import type { GitHubApp } from "./github-app.js";

/** The registry could not read a repository listing from GitHub; the message says whose. */
export class ListingError extends Error {
  override name = "ListingError";
}

export type RegisterOutcome =
  | { kind: "registered"; repo: string }
  | { kind: "already_registered" }
  /** A registration from before repository ids still has none: the poller fills it in, and until then the new one could be the same repository under its new name. */
  | { kind: "ids_pending" }
  | { kind: "not_visible" };

export interface Registry {
  /** Every repository the stored connections can see, read from GitHub now, each flagged when registered, and how many connections there are. Throws ListingError when GitHub cannot list one. */
  repositories(): Promise<RepositoryList>;
  /** Register `repo` on the connection that can see it. */
  register(repo: string): Promise<RegisterOutcome>;
  /** Every registered repository, oldest first, with what the poller (registry-poller.ts) last found: `pending` until it has looked. */
  registered(): Promise<Array<RegisteredRepository>>;
}

export interface RegistryDeps {
  db: RegistryStore;
  app: GitHubApp;
  /** What the poller last found of each repository, by lower-case name. */
  states: () => ReadonlyMap<string, Pick<RegisteredRepository, "status" | "reason">>;
  /** Called after a registration is stored: the poller looks at it now instead of at its next interval. It never throws. */
  afterRegister: () => Promise<void>;
}

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function createRegistry({ db, app, states, afterRegister }: RegistryDeps): Registry {
  /** Each stored connection with the repositories it can see. */
  async function visible(): Promise<Array<{ connection: CodeHostConnection; repos: Array<RepositoryIdentity> }>> {
    return Promise.all(
      (await db.codeHostConnections()).map(async (connection) => {
        try {
          return { connection, repos: await app.installationRepositories(connection.installation_id) };
        } catch (error) {
          throw new ListingError(
            `GitHub could not list the repositories of ${connection.account_name ?? `installation ${connection.installation_id}`}: ${errorMessage(error)}`,
          );
        }
      }),
    );
  }

  return {
    async repositories() {
      const registered = new Set((await db.registrations()).map((r) => r.repo_id));
      const seen = await visible();
      // Two connections can see one repository: it is listed once.
      const choices = new Map(seen.flatMap(({ repos }) => repos).map((r) => [r.id, r.name]));
      return {
        connections: seen.length,
        repositories: [...choices]
          .map(([id, repo]) => ({ repo, registered: registered.has(id) }))
          .sort((a, b) => a.repo.localeCompare(b.repo)),
      };
    },

    async register(repo) {
      if ((await db.registrations()).some((r) => r.repo_id === null)) return { kind: "ids_pending" };
      const holder = (await visible()).find(({ repos }) => repos.some((r) => sameRepo(r.name, repo)));
      if (!holder) return { kind: "not_visible" };
      const found = holder.repos.find((r) => sameRepo(r.name, repo))!;
      if (!(await db.addRegistration(found, holder.connection.id))) return { kind: "already_registered" };
      await afterRegister();
      return { kind: "registered", repo: found.name };
    },

    async registered() {
      const known = states();
      return (await db.registrations()).map(({ repo }): RegisteredRepository => ({
        repo,
        ...(known.get(repo.toLowerCase()) ?? { status: "pending", reason: null }),
      }));
    },
  };
}
