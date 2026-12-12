/**
 * The registry poller: on the definitions poll interval it reads the registrations, fetches and validates
 * each repository's factory folder on the deployment's definitions branch when the repository has one, else on its default branch (definition-source.ts) and has the process start
 * a valid factory's engine, in the running process. Nothing else stops and no step in progress is
 * interrupted. A new factory that clashes with a running one by name is refused and
 * the running factory keeps both. Registrations are read oldest first, so registration order decides.
 * The poller only decides and remembers what it found of each repository; the process starts the engine.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { RegisteredRepository } from "@factory/api";

import type { GitHubApi } from "./adapters/github.js";
import type { Config } from "./config.js";
import { connectionTokens } from "./connections.js";
import type { CodeHostConnection, RegistryStore } from "./db.js";
import {
  branchCommit,
  currentFetched,
  errorMessage,
  fetchDefinitions,
  hasBranch,
  NoFilesError,
  recordCurrent,
  sameSource,
  validationProblems,
  withScratchCommit,
} from "./definition-source.js";
import type { DefinitionSource, FetchedDefinitions } from "./definition-source.js";
import type { GitHubApp, TokenSource } from "./github-app.js";
import { getLogger } from "./log.js";

const log = getLogger("factory.registry");

/** What the poller found of one registered repository. */
export type RegistrationState = Pick<RegisteredRepository, "status" | "reason">;

/** A valid factory, with what the process needs to run it and to watch its folder for a changed definition. */
export interface StartingFactory {
  cfg: Config;
  /** Where its folder came from: the definitions branch, or the repository's default branch. */
  source: DefinitionSource;
  /** The commit of the folder that loaded. */
  sha: string;
  /** GitHub, authenticated as the connection that holds the repository. */
  gh: GitHubApi;
  tokens: TokenSource;
}

/** What the poller needs from the running process. */
export interface RegistryHost {
  /** The config of a fetched folder; throws when it cannot load. */
  load(from: FetchedDefinitions): Config;
  /** Why `cfg` cannot join the factories that run, or null. */
  refusal(cfg: Config): string | null;
  /** Start the factory's engine in this process. */
  start(factory: StartingFactory): Promise<void>;
}

export interface RegistryPollerDeps {
  db: RegistryStore;
  app: GitHubApp;
  /** A GitHub client that authenticates with `tokens`. */
  github: (tokens: TokenSource) => GitHubApi;
  /** The folder of a default branch that holds the factory (the deployment's FACTORY_DEFINITIONS_PATH). */
  folder: string;
  /** The branch to read the folder from where a repository has it (the deployment's FACTORY_DEFINITIONS_BRANCH); unset: always the default branch. Only the folder's source: a run still targets the repository's default branch. */
  definitionsBranch?: string;
  pollSeconds: number;
  /** The data volume the fetched folders live on. */
  dataDir: string;
  host: RegistryHost;
}

export interface RegistryPoller {
  /** What the last pass found of each registered repository, by lower-case name. */
  states: ReadonlyMap<string, RegistrationState>;
  /** One pass over the registrations. Passes run one at a time, and a failure is logged, never thrown. */
  sync: () => Promise<void>;
  /** Pass now and then every `pollSeconds`, until `signal` aborts. */
  run(signal: AbortSignal): Promise<void>;
}

/** The first reason in the validator's output, with the temporary folder it ran in named as the factory folder. */
function firstReason(problems: string, dir: string, folder: string): string {
  const line = problems.split("\n").find((l) => l.startsWith("INVALID ")) ?? problems.split("\n")[0] ?? "invalid";
  return line.replace(/^INVALID /, "").replaceAll(dir, folder);
}

const RUNNING: RegistrationState = { status: "running", reason: null };
const NO_CONFIGURATION: RegistrationState = { status: "no_configuration", reason: null };
const invalid = (reason: string): RegistrationState => ({ status: "invalid_configuration", reason });

export function createRegistryPoller({
  db,
  app,
  github,
  folder,
  definitionsBranch,
  pollSeconds,
  dataDir,
  host,
}: RegistryPollerDeps): RegistryPoller {
  const states = new Map<string, RegistrationState>();
  /** The repositories whose factory runs, and the commit each runs. */
  const running = new Map<string, string>();
  /** Where each registration's folder is read from, by registration id; updated in place when GitHub renames the repository. */
  const sources = new Map<string, DefinitionSource>();
  /** The commit of each repository's folder that was turned down on a source, and why: it is not fetched again from that source until the branch moves. */
  const turnedDown = new Map<string, { source: DefinitionSource; sha: string; state: RegistrationState }>();
  /** What was turned down on `source`, if anything. */
  const turnedDownOn = (key: string, source: DefinitionSource) => {
    const earlier = turnedDown.get(key);
    return earlier !== undefined && sameSource(earlier.source, source) ? earlier : undefined;
  };
  /** One client per connection, so each keeps its cached token. */
  const clients = new Map<number, { gh: GitHubApi; tokens: TokenSource }>();
  const clientOf = (connection: CodeHostConnection) => {
    let client = clients.get(connection.id);
    if (!client) {
      const tokens = connectionTokens(app, connection);
      clients.set(connection.id, (client = { gh: github(tokens), tokens }));
    }
    return client;
  };

  /** Throw away a fetched folder that is not the one the next start loads. */
  const discard = (source: DefinitionSource, from: FetchedDefinitions) => {
    if (currentFetched(source)?.sha !== from.sha) rmSync(from.dir, { recursive: true, force: true });
  };

  /** `selected` is what the watch of a running factory reads; every request of this check names the source as it was when it began. */
  async function check(
    selected: DefinitionSource,
    key: string,
    client: { gh: GitHubApi; tokens: TokenSource },
  ): Promise<RegistrationState> {
    const { gh, tokens } = client;
    const source = { ...selected };
    const { repo } = source;
    const runningSha = running.get(key);
    if (runningSha !== undefined) return checkRunning(gh, source, key, runningSha);
    const earlier = turnedDownOn(key, source);
    let fetched: FetchedDefinitions | null;
    try {
      fetched = await fetchDefinitions(gh, source, null, earlier?.sha ?? null);
    } catch (error) {
      if (error instanceof NoFilesError) return NO_CONFIGURATION;
      throw error;
    }
    // The commit turned down last time: the same verdict.
    if (fetched === null) return earlier!.state;
    const turnDown = (from: FetchedDefinitions, state: RegistrationState) => {
      turnedDown.set(key, { source, sha: from.sha, state });
      discard(source, from);
      return state;
    };
    if (!existsSync(join(fetched.dir, "factory.yaml"))) return turnDown(fetched, NO_CONFIGURATION);

    let candidate = fetched;
    /** The head's verdict when it is broken but a last good commit starts in its place. */
    let broken: RegistrationState | null = null;
    const problems = validationProblems(fetched.dir);
    if (problems !== null) {
      const reason = firstReason(problems, fetched.dir, folder);
      // A factory that ran before keeps running on its last good configuration, and the head shows the reason.
      const lastGood = currentFetched(source);
      if (lastGood === null) return turnDown(fetched, invalid(reason));
      log.warning(
        `${repo}: commit ${fetched.sha} of its factory folder is invalid (${reason}); starting its last good commit ${lastGood.sha}`,
      );
      discard(source, fetched);
      candidate = lastGood;
      broken = invalid(reason);
    }

    let cfg: Config;
    try {
      cfg = host.load(candidate);
    } catch (error) {
      return turnDown(candidate, invalid(errorMessage(error)));
    }
    const refusal = host.refusal(cfg);
    if (refusal !== null) return turnDown(candidate, invalid(refusal));

    recordCurrent(source, candidate.sha);
    running.set(key, candidate.sha);
    try {
      await host.start({ cfg, source: selected, sha: candidate.sha, gh, tokens });
    } catch (error) {
      running.delete(key);
      throw error;
    }
    if (broken !== null) {
      turnedDown.set(key, { source, sha: fetched.sha, state: broken });
      return broken;
    }
    turnedDown.delete(key);
    return RUNNING;
  }

  /**
   * A running factory keeps running on its commit. When the branch has moved, the new head is checked in a
   * scratch folder and its verdict is reported; the watch restarts the factory on a valid head, not this poll.
   */
  async function checkRunning(
    gh: GitHubApi,
    source: DefinitionSource,
    key: string,
    runningSha: string,
  ): Promise<RegistrationState> {
    const head = await branchCommit(gh, source);
    if (head === runningSha) return RUNNING;
    const earlier = turnedDownOn(key, source);
    if (earlier?.sha === head) return earlier.state;
    let state: RegistrationState;
    try {
      state = await withScratchCommit(gh, source, head, (from) => {
        if (!existsSync(join(from.dir, "factory.yaml"))) return NO_CONFIGURATION;
        const problems = validationProblems(from.dir);
        return problems === null ? RUNNING : invalid(firstReason(problems, from.dir, folder));
      });
    } catch (error) {
      if (!(error instanceof NoFilesError)) throw error;
      state = NO_CONFIGURATION;
    }
    turnedDown.set(key, { source, sha: head, state });
    return state;
  }

  async function pass(): Promise<void> {
    const connections = new Map((await db.codeHostConnections()).map((c) => [c.id, c]));
    for (const { id, repo, repo_id, connection_id } of await db.registrations()) {
      const connection = connections.get(connection_id);
      if (!connection) {
        states.set(repo.toLowerCase(), { status: "unreachable", reason: "its GitHub connection is gone" });
        continue;
      }
      try {
        const client = clientOf(connection);
        // Ask by id: a renamed repository keeps it. A registration older than the id is asked by name once, and gets its id.
        const now = await client.gh.json("GET", repo_id === null ? `/repos/${repo}` : `/repositories/${repo_id}`);
        if (now.full_name !== repo || now.id !== repo_id) {
          if (now.full_name !== repo) log.info(`${repo} is now ${now.full_name}; the registration follows it`);
          await db.updateRegistration(id, { id: now.id, name: now.full_name });
          states.delete(repo.toLowerCase());
        }
        // Asked on every pass, so creating or deleting the definitions branch takes effect without a restart.
        const branch =
          definitionsBranch !== undefined && (await hasBranch(client.gh, now.full_name, definitionsBranch))
            ? definitionsBranch
            : now.default_branch;
        // One source per registration, kept current: the watch of a running factory reads it on every poll.
        const key = String(id);
        const source = sources.get(key) ?? {
          repo: now.full_name,
          branch,
          path: folder,
          pollSeconds,
          dataDir,
        };
        source.repo = now.full_name;
        source.branch = branch;
        sources.set(key, source);
        states.set(now.full_name.toLowerCase(), await check(source, key, client));
      } catch (error) {
        // One repository GitHub cannot be asked about does not stop the others.
        states.set(repo.toLowerCase(), { status: "unreachable", reason: errorMessage(error) });
      }
    }
  }

  let queue: Promise<void> = Promise.resolve();
  const sync = () =>
    (queue = queue.then(pass).catch((error: unknown) => {
      log.warning(`registry poll failed; retrying on the next poll: ${errorMessage(error)}`);
    }));

  return {
    states,
    sync,
    async run(signal) {
      while (!signal.aborted) {
        await sync();
        try {
          await sleep(pollSeconds * 1000, undefined, { signal });
        } catch {
          return;
        }
      }
    },
  };
}
