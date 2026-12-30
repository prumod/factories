/**
 * Where a registered repository's factory config comes from: its folder on GitHub, read with the
 * factory's own App installation. The fetcher turns "the branch's latest
 * commit" into a folder of definition files on the data volume, one folder per source and commit SHA, and the
 * latest folder the factory accepted is recorded by name. It makes only JSON calls (the GitHub client
 * reads every response as text): the branch's ref, the commit's tree, then one blob per file.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { GitHubError } from "./adapters/github.js";
import type { GitHubApi } from "./adapters/github.js";
import type { GitHubFolder } from "./config.js";
import { getLogger } from "./log.js";
import { main as validate } from "./validate.js";

/** The branch of a registered repository that holds its factory folder (its default branch, or the deployment's definitions branch) and the subfolder that holds the factory. */
export interface DefinitionSource {
  /** `owner/name`. */
  repo: string;
  branch: string;
  /** A subfolder of the repo that holds the definitions (one factory when it holds factory.yaml itself, else one subdirectory per factory); "" for the repo root. */
  path: string;
  pollSeconds: number;
  /** The data volume: fetched folders live under `<dataDir>/definitions/`. */
  dataDir: string;
}

/** A fetched folder of definitions: the GitHub folder it came from, at the commit it holds, and where it is on disk. */
export interface FetchedDefinitions extends GitHubFolder {
  dir: string;
}

/** The definitions could not be fetched, or are not usable; the message says why and names the repo. */
export class DefinitionsError extends Error {
  override name = "DefinitionsError";
}

/** The source's folder holds no file at the commit. */
export class NoFilesError extends DefinitionsError {
  override name = "NoFilesError";
}

export const DEFAULT_POLL_SECONDS = 60;

/** How many of a commit's files are downloaded at once. */
const BLOB_CONCURRENCY = 8;

export type DefinitionWakeResult = "aborted" | "notified" | "timeout";

/** Wakes one definition watcher early while retaining its normal polling fallback. */
export interface DefinitionWake {
  notify(): void;
  wait(milliseconds: number, signal: AbortSignal): Promise<DefinitionWakeResult>;
}

/** A coalescing wake signal for one definition source. */
export function createDefinitionWake(): DefinitionWake {
  let dirty = false;
  let resolveWaiting: ((result: DefinitionWakeResult) => void) | null = null;

  const finish = (result: DefinitionWakeResult): void => {
    const resolve = resolveWaiting;
    resolveWaiting = null;
    resolve?.(result);
  };

  return {
    notify(): void {
      dirty = resolveWaiting === null;
      finish("notified");
    },
    wait(milliseconds: number, signal: AbortSignal): Promise<DefinitionWakeResult> {
      if (signal.aborted) return Promise.resolve("aborted");
      if (dirty) {
        dirty = false;
        return Promise.resolve("notified");
      }
      return new Promise((resolve) => {
        resolveWaiting = resolve;
        const timer = setTimeout(() => finish("timeout"), milliseconds);
        const abort = (): void => finish("aborted");
        const cleanup = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        };
        const result = (value: DefinitionWakeResult): void => {
          cleanup();
          resolve(value);
        };
        resolveWaiting = result;
        signal.addEventListener("abort", abort, { once: true });
      });
    },
  };
}

/** The branch every registered repository's factory folder is read from when it has one: FACTORY_DEFINITIONS_BRANCH, unset for its default branch. */
export function definitionsBranchFromEnv(env: Record<string, string | undefined>): string | undefined {
  return env.FACTORY_DEFINITIONS_BRANCH?.trim() || undefined;
}

/** How often the registry checks its repositories: FACTORY_DEFINITIONS_POLL_SECONDS, default a minute. */
export function pollSecondsFromEnv(env: Record<string, string | undefined>): number {
  const raw = env.FACTORY_DEFINITIONS_POLL_SECONDS?.trim();
  const pollSeconds = raw ? Number(raw) : DEFAULT_POLL_SECONDS;
  if (!Number.isInteger(pollSeconds) || pollSeconds <= 0)
    throw new DefinitionsError(
      `FACTORY_DEFINITIONS_POLL_SECONDS must be a positive integer, not ${JSON.stringify(raw)}`,
    );
  return pollSeconds;
}

const SHA = /^[0-9a-f]{40}$/;
const isSha = (value: unknown): value is string => typeof value === "string" && SHA.test(value);

/** The message of a thrown value. */
export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What names a source: the repo, the branch and the subfolder. */
const sourceIdentity = (source: DefinitionSource) => ({ repo: source.repo, branch: source.branch, path: source.path });

/** The name of the folder that holds every fetched commit of one source. */
const sourceKey = (source: DefinitionSource): string =>
  createHash("sha256")
    .update(JSON.stringify(Object.values(sourceIdentity(source))))
    .digest("hex")
    .slice(0, 16);

/** Whether two sources name the same repository, branch and subfolder. */
export const sameSource = (a: DefinitionSource, b: DefinitionSource): boolean => sourceKey(a) === sourceKey(b);

const root = (source: DefinitionSource): string => join(source.dataDir, "definitions");
const pointer = (source: DefinitionSource): string => join(root(source), sourceKey(source), "current.json");

/**
 * The folder holding one commit of one source. The source is part of the path, so a fetch that is
 * rejected can never replace the folder another source (or another subfolder at the same commit) has recorded.
 */
export function definitionFolder(source: DefinitionSource, sha: string): string {
  return join(root(source), sourceKey(source), sha);
}

/** The newest fetched folder the factory accepted for this source, or null (first boot, or another source was fetched). */
export function currentFetched(source: DefinitionSource): FetchedDefinitions | null {
  try {
    const rec = JSON.parse(readFileSync(pointer(source), "utf8")) as Record<string, unknown>;
    const identity: Record<string, unknown> = sourceIdentity(source);
    if (Object.keys(identity).some((k) => rec[k] !== identity[k]) || !isSha(rec.sha)) return null;
    const dir = definitionFolder(source, rec.sha);
    readFileSync(join(dir, ".fetched"));
    return { dir, repo: source.repo, path: source.path, sha: rec.sha };
  } catch {
    return null;
  }
}

/** Record `sha`'s folder as the one the next start loads. Call it once the folder has loaded. */
export function recordCurrent(source: DefinitionSource, sha: string): void {
  mkdirSync(dirname(pointer(source)), { recursive: true });
  const tmp = `${pointer(source)}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...sourceIdentity(source), sha }));
  renameSync(tmp, pointer(source));
}

/** The API path of a branch's ref. Each segment of the name is encoded, so a name with `#` or `?` stays in the path. */
const refPath = (repo: string, branch: string): string =>
  `/repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;

/** Whether `repo` has a branch named `branch`. Any failure but GitHub's 404 is thrown: an error is not an absent branch. */
export async function hasBranch(gh: GitHubApi, repo: string, branch: string): Promise<boolean> {
  try {
    await gh.json("GET", refPath(repo, branch));
    return true;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return false;
    throw error;
  }
}

/** The head commit of the source's branch. Throws when GitHub names none. */
export async function branchCommit(gh: GitHubApi, source: DefinitionSource): Promise<string> {
  const { repo, branch } = source;
  let sha: string;
  try {
    sha = (await gh.json("GET", refPath(repo, branch)))?.object?.sha;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) {
      throw new DefinitionsError(
        `definitions repo ${repo}: branch ${branch} not found, or the GitHub App is not installed on ${repo} (install it with Contents: read access)`,
      );
    }
    throw error;
  }
  if (!isSha(sha))
    throw new DefinitionsError(`definitions repo ${repo}: GitHub returned no commit for branch ${branch}`);
  return sha;
}

/**
 * The branch's latest commit, downloaded to a new folder, or null when it is the commit already
 * loaded (`loadedSha`) or already rejected (`rejectedSha`): then nothing else is requested. The folder
 * holds the repo's files under the source's subfolder, at its root.
 */
export async function fetchDefinitions(
  gh: GitHubApi,
  source: DefinitionSource,
  loadedSha: string | null,
  rejectedSha: string | null = null,
): Promise<FetchedDefinitions | null> {
  const sha = await branchCommit(gh, source);
  if (sha === loadedSha || sha === rejectedSha) return null;
  return downloadCommit(gh, source, sha, definitionFolder(source, sha));
}

/**
 * Commit `sha`'s files under the source's subfolder, downloaded into `dir` (replaced when it exists).
 * Throws NoFilesError when the subfolder holds no file.
 */
export async function downloadCommit(
  gh: GitHubApi,
  source: DefinitionSource,
  sha: string,
  dir: string,
): Promise<FetchedDefinitions> {
  const { repo } = source;
  const listing = await gh.json("GET", `/repos/${repo}/git/trees/${sha}`, { params: { recursive: 1 } });
  if (listing?.truncated)
    throw new DefinitionsError(
      `definitions repo ${repo}: the tree of ${sha} is too large for GitHub to list in one call`,
    );
  const prefix = source.path === "" ? "" : `${source.path}/`;
  const files: Array<{ path: string; sha: string }> = (listing?.tree ?? [])
    .filter((e: any) => e.type === "blob" && typeof e.path === "string" && e.path.startsWith(prefix))
    .map((e: any) => ({ path: e.path.slice(prefix.length), sha: e.sha }));
  if (files.length === 0)
    throw new NoFilesError(`definitions repo ${repo}: no files under ${source.path || "the repo root"} at ${sha}`);

  const partial = `${dir}.partial`;
  rmSync(partial, { recursive: true, force: true });
  try {
    const targets = files.map((file) => {
      const target = resolve(partial, file.path);
      if (!target.startsWith(resolve(partial) + sep))
        throw new DefinitionsError(`definitions repo ${repo}: unsafe path ${JSON.stringify(file.path)}`);
      return { ...file, target };
    });
    const download = async (file: (typeof targets)[number]) => {
      const blob = await gh.json("GET", `/repos/${repo}/git/blobs/${file.sha}`);
      if (blob?.encoding !== "base64" || typeof blob.content !== "string")
        throw new DefinitionsError(`definitions repo ${repo}: blob of ${file.path} is not base64 content`);
      return { target: file.target, content: Buffer.from(blob.content, "base64") };
    };
    // A few at a time: GitHub limits concurrent requests. Nothing is written until every download succeeded.
    const batches = Array.from({ length: Math.ceil(targets.length / BLOB_CONCURRENCY) }, (_, i) =>
      targets.slice(i * BLOB_CONCURRENCY, (i + 1) * BLOB_CONCURRENCY),
    );
    const blobs = await batches.reduce(
      async (done, batch) => [...(await done), ...(await Promise.all(batch.map(download)))],
      Promise.resolve<Array<Awaited<ReturnType<typeof download>>>>([]),
    );
    blobs.forEach(({ target, content }) => {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    });
    writeFileSync(join(partial, ".fetched"), sha);
    rmSync(dir, { recursive: true, force: true });
    renameSync(partial, dir);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
  return { dir, repo, path: source.path, sha };
}

/**
 * Downloads commit `sha` into a scratch folder, calls `use` with it and removes the folder. The watch's
 * folder (definitionFolder) is never written here, so a check cannot race the watch's own download.
 */
export async function withScratchCommit<T>(
  gh: GitHubApi,
  source: DefinitionSource,
  sha: string,
  use: (from: FetchedDefinitions) => T,
): Promise<T> {
  mkdirSync(root(source), { recursive: true });
  const scratch = mkdtempSync(join(root(source), ".check-"));
  try {
    return use(await downloadCommit(gh, source, sha, join(scratch, "folder")));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The definitions validator, in this process: null when `dir` is valid, else its output. */
export function validationProblems(dir: string): string | null {
  const lines: Array<string> = [];
  const code = validate([dir], { out: (l) => void lines.push(l), err: (l) => void lines.push(l) });
  return code === 0 ? null : lines.join("\n");
}

/**
 * Check the branch every `pollSeconds` until a new commit is ready to run. `build` does what a start
 * does with a folder and throws when it cannot. When `onReload` is provided, valid new commits are
 * applied in place and watching continues until `signal` aborts; otherwise this resolves true once
 * the new commit is recorded for the next start. Resolves false when `signal` stops the watch.
 *
 * The registry changes `source` in place when it selects another branch, so each poll works on a copy
 * taken before its first request, and drops what it fetched when the selection moved meanwhile. A
 * switch to a branch at the commit that already runs records that commit for the new branch, without a restart.
 */
export async function watchDefinitions(
  gh: GitHubApi,
  source: DefinitionSource,
  runningSha: string,
  build: (from: FetchedDefinitions) => void,
  signal: AbortSignal,
  onReload?: (from: FetchedDefinitions) => void,
  keepShas: () => Promise<ReadonlyArray<string>> = async () => [],
  wake: DefinitionWake = createDefinitionWake(),
): Promise<boolean> {
  const log = getLogger("factory");
  /** The commit currently running, the source it was loaded from, and the last commit turned down on a source. */
  let activeSha = runningSha;
  let loaded: DefinitionSource = { ...source };
  let rejected: { source: DefinitionSource; sha: string } | null = null;
  for (;;) {
    const wait = await wake.wait(source.pollSeconds * 1000, signal);
    if (wait === "aborted") return false;
    const polled = { ...source };
    const fetchStartedAt = Date.now();
    log.info(`definitions poll ${polled.repo}@${polled.branch} started (${wait})`);
    try {
      const fetched = await fetchDefinitions(
        gh,
        polled,
        sameSource(polled, loaded) ? activeSha : null,
        rejected !== null && sameSource(polled, rejected.source) ? rejected.sha : null,
      );
      if (fetched === null) continue;
      const fetchMilliseconds = Date.now() - fetchStartedAt;
      if (!sameSource(polled, source)) {
        if (currentFetched(polled)?.sha !== fetched.sha) rmSync(fetched.dir, { recursive: true, force: true });
        continue;
      }
      const validationStartedAt = Date.now();
      const problem = whyRejected(fetched, build);
      const validationMilliseconds = Date.now() - validationStartedAt;
      if (problem !== null) {
        log.error(
          `definitions ${polled.repo}@${polled.branch} commit ${fetched.sha} rejected, still running commit ${activeSha}:\n${problem}`,
        );
        rejected = { source: polled, sha: fetched.sha };
        rmSync(fetched.dir, { recursive: true, force: true });
        continue;
      }
      log.info(
        `definitions ${polled.repo}@${polled.branch} commit ${fetched.sha} fetched in ${fetchMilliseconds} ms and validated in ${validationMilliseconds} ms`,
      );
      recordCurrent(polled, fetched.sha);
      try {
        const pinned = await keepShas();
        pruneFetched(polled, [fetched.sha, activeSha, ...pinned]);
      } catch (error) {
        log.warning(`could not prune old definitions folders: ${errorMessage(error)}`);
      }
      if (fetched.sha !== activeSha) {
        if (!onReload) return true;
        activeSha = fetched.sha;
        rejected = null;
        loaded = polled;
        onReload(fetched);
        log.info(`definitions ${polled.repo}@${polled.branch} commit ${fetched.sha} applied`);
        continue;
      }
      loaded = polled;
    } catch (error) {
      log.warning(
        `definitions poll of ${polled.repo}@${polled.branch} failed, still running commit ${activeSha}; retrying on the next poll: ${errorMessage(error)}`,
      );
    }
  }
}

/** Remove this source's fetched folders, finished or partial, except its commits in `keep` and its record. */
function pruneFetched(source: DefinitionSource, keep: readonly [string, ...Array<string>]): void {
  const kept = new Set(keep.map((sha) => definitionFolder(source, sha)));
  const own = join(root(source), sourceKey(source));
  for (const name of readdirSync(own)) {
    const path = join(own, name);
    if (name !== "current.json" && !kept.has(path)) rmSync(path, { recursive: true, force: true });
  }
}

/** Why this folder must not run: the validator's output or the load error. Null when it can run. */
function whyRejected(from: FetchedDefinitions, build: (from: FetchedDefinitions) => void): string | null {
  try {
    const problems = validationProblems(from.dir);
    if (problems !== null) return problems;
    build(from);
    return null;
  } catch (error) {
    return errorMessage(error);
  }
}
