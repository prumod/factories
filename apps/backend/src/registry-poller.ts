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

export type RegistrationState = Pick<RegisteredRepository, "status" | "reason">;

export interface StartingFactory {
  cfg: Config;
  source: DefinitionSource;
  sha: string;
  gh: GitHubApi;
  tokens: TokenSource;
}

export interface RegistryHost {
  load(from: FetchedDefinitions): Config;
  refusal(cfg: Config): string | null;
  start(factory: StartingFactory): Promise<void>;
}

export interface RegistryPollerDeps {
  db: RegistryStore;
  app: GitHubApp;
  github: (tokens: TokenSource) => GitHubApi;
  folder: string;
  definitionsBranch?: string;
  pollSeconds: number;
  dataDir: string;
  host: RegistryHost;
}

export interface RegistryPoller {
  states: ReadonlyMap<string, RegistrationState>;
  sync: () => Promise<void>;
  run(signal: AbortSignal): Promise<void>;
}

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
  const running = new Map<string, string>();
  const sources = new Map<string, DefinitionSource>();
  const turnedDown = new Map<string, { source: DefinitionSource; sha: string; state: RegistrationState }>();
  const turnedDownOn = (key: string, source: DefinitionSource) => {
    const earlier = turnedDown.get(key);
    return earlier !== undefined && sameSource(earlier.source, source) ? earlier : undefined;
  };
  const clients = new Map<number, { gh: GitHubApi; tokens: TokenSource }>();
  const clientOf = (connection: CodeHostConnection) => {
    let client = clients.get(connection.id);
    if (!client) {
      const tokens = connectionTokens(app, connection);
      clients.set(connection.id, (client = { gh: github(tokens), tokens }));
    }
    return client;
  };

  const discard = (source: DefinitionSource, from: FetchedDefinitions) => {
    if (currentFetched(source)?.sha !== from.sha) rmSync(from.dir, { recursive: true, force: true });
  };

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
    if (fetched === null) return earlier!.state;
    const turnDown = (from: FetchedDefinitions, state: RegistrationState) => {
      turnedDown.set(key, { source, sha: from.sha, state });
      discard(source, from);
      return state;
    };
    if (!existsSync(join(fetched.dir, "factory.yaml"))) return turnDown(fetched, NO_CONFIGURATION);

    let candidate = fetched;
    let broken: RegistrationState | null = null;
    const problems = validationProblems(fetched.dir);
    if (problems !== null) {
      const reason = firstReason(problems, fetched.dir, folder);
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
        const now = await client.gh.json("GET", repo_id === null ? `/repos/${repo}` : `/repositories/${repo_id}`);
        if (now.full_name !== repo || now.id !== repo_id) {
          if (now.full_name !== repo) log.info(`${repo} is now ${now.full_name}; the registration follows it`);
          await db.updateRegistration(id, { id: now.id, name: now.full_name });
          states.delete(repo.toLowerCase());
        }
        const branch =
          definitionsBranch !== undefined && (await hasBranch(client.gh, now.full_name, definitionsBranch))
            ? definitionsBranch
            : now.default_branch;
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
