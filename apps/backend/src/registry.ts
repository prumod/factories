/**
 * The owner's registry of factory repos: which repositories the connected GitHub accounts let the
 * factory see, registering one, and what each registered repository's factory folder is.
 * Registering writes only to the database, never to the repository.
 */
import type { RegisteredRepository, RepositoryList } from "@factory/api";

import type { CodeHostConnection, RegistryStore } from "./db.js";
import { errorMessage } from "./definition-source.js";
import type { GitHubApp } from "./github-app.js";

/** The registry could not read a repository listing from GitHub; the message says whose. */
export class ListingError extends Error {
  override name = "ListingError";
}

export type RegisterOutcome =
  | { kind: "registered"; repo: string }
  | { kind: "already_registered" }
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
  async function visible(): Promise<Array<{ connection: CodeHostConnection; repos: Array<string> }>> {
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
      const registered = (await db.registrations()).map((r) => r.repo);
      const seen = await visible();
      const choices = seen.flatMap(({ repos }) => repos);
      return {
        connections: seen.length,
        repositories: [...new Set(choices)]
          .sort((a, b) => a.localeCompare(b))
          .map((repo) => ({ repo, registered: registered.some((r) => sameRepo(r, repo)) })),
      };
    },

    async register(repo) {
      const holder = (await visible()).find(({ repos }) => repos.some((r) => sameRepo(r, repo)));
      if (!holder) return { kind: "not_visible" };
      const name = holder.repos.find((r) => sameRepo(r, repo))!;
      if (!(await db.addRegistration(name, holder.connection.id))) return { kind: "already_registered" };
      await afterRegister();
      return { kind: "registered", repo: name };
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
