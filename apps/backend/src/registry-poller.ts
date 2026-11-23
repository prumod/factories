/**
 * The registry poller: on the definitions poll interval it reads the registrations, fetches and validates
 * each repository's factory folder on its default branch (definition-source.ts) and has the process start
 * a valid factory's engine, in the running process. Nothing else stops and no step in progress is
 * interrupted. A new factory that clashes with a running one by name, or by `chat: true`, is refused and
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
import { currentFetched, errorMessage, fetchDefinitions, NoFilesError, recordCurrent, validationProblems, type DefinitionSource, type FetchedDefinitions } from "./definition-source.js";
import type { GitHubApp, TokenSource } from "./github-app.js";
import { getLogger } from "./log.js";

const log = getLogger("factory.registry");

/** What the poller found of one registered repository. */
export type RegistrationState = Pick<RegisteredRepository, "status" | "reason">;

/** A valid factory, with what the process needs to run it and to watch its folder for a changed definition. */
export interface StartingFactory {
  cfg: Config;
  /** Where its folder came from: the repository's default branch. */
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
  github(tokens: TokenSource): GitHubApi;
  /** The folder of a default branch that holds the factory (the deployment's FACTORY_DEFINITIONS_PATH). */
  folder: string;
  pollSeconds: number;
  /** The data volume the fetched folders live on. */
  dataDir: string;
  host: RegistryHost;
}

export interface RegistryPoller {
  /** What the last pass found of each registered repository, by lower-case name. */
  states: ReadonlyMap<string, RegistrationState>;
  /** One pass over the registrations. Passes run one at a time, and a failure is logged, never thrown. */
  sync(): Promise<void>;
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

export function createRegistryPoller({ db, app, github, folder, pollSeconds, dataDir, host }: RegistryPollerDeps): RegistryPoller {
  const states = new Map<string, RegistrationState>();
  /** The repositories whose factory runs. */
  const running = new Set<string>();
  /** The commit of each repository's folder that was turned down, and why: it is not fetched again until the branch moves. */
  const turnedDown = new Map<string, { sha: string; state: RegistrationState }>();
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

  async function check(repo: string, key: string, client: { gh: GitHubApi; tokens: TokenSource }): Promise<RegistrationState> {
    const { gh, tokens } = client;
    const { default_branch } = await gh.json("GET", `/repos/${repo}`);
    if (running.has(key)) return RUNNING;
    const source: DefinitionSource = { repo, branch: default_branch, path: folder, pollSeconds, dataDir };
    const earlier = turnedDown.get(key);
    let fetched: FetchedDefinitions | null;
    try {
      fetched = await fetchDefinitions(gh, source, null, earlier?.sha ?? null);
    } catch (e) {
      if (e instanceof NoFilesError) return NO_CONFIGURATION;
      throw e;
    }
    // The commit turned down last time: the same verdict.
    if (fetched === null) return earlier!.state;
    const turnDown = (from: FetchedDefinitions, state: RegistrationState) => {
      turnedDown.set(key, { sha: from.sha, state });
      discard(source, from);
      return state;
    };
    if (!existsSync(join(fetched.dir, "factory.yaml"))) return turnDown(fetched, NO_CONFIGURATION);

    let candidate = fetched;
    const problems = validationProblems(fetched.dir);
    if (problems !== null) {
      const reason = firstReason(problems, fetched.dir, folder);
      // A factory that ran before keeps running on its last good configuration.
      const lastGood = currentFetched(source);
      if (lastGood === null) return turnDown(fetched, invalid(reason));
      log.warning(`${repo}: commit ${fetched.sha} of its factory folder is invalid (${reason}); starting its last good commit ${lastGood.sha}`);
      discard(source, fetched);
      candidate = lastGood;
    }

    let cfg: Config;
    try {
      cfg = host.load(candidate);
    } catch (e) {
      return turnDown(candidate, invalid(errorMessage(e)));
    }
    const refusal = host.refusal(cfg);
    if (refusal !== null) return turnDown(candidate, invalid(refusal));

    recordCurrent(source, candidate.sha);
    running.add(key);
    try {
      await host.start({ cfg, source, sha: candidate.sha, gh, tokens });
    } catch (e) {
      running.delete(key);
      throw e;
    }
    turnedDown.delete(key);
    return RUNNING;
  }

  async function pass(): Promise<void> {
    const connections = new Map((await db.codeHostConnections()).map((c) => [c.id, c]));
    for (const { repo, connection_id } of await db.registrations()) {
      const key = repo.toLowerCase();
      const connection = connections.get(connection_id);
      if (!connection) {
        states.set(key, { status: "unreachable", reason: "its GitHub connection is gone" });
        continue;
      }
      try {
        states.set(key, await check(repo, key, clientOf(connection)));
      } catch (e) {
        // One repository GitHub cannot be asked about does not stop the others.
        states.set(key, { status: "unreachable", reason: errorMessage(e) });
      }
    }
  }

  let queue: Promise<void> = Promise.resolve();
  const sync = () =>
    (queue = queue.then(pass).catch((e: unknown) => {
      log.warning(`registry poll failed; retrying on the next poll: ${errorMessage(e)}`);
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
