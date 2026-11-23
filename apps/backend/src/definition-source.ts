/**
 * Where the factory's config comes from when it is not baked into the image: a definitions repo on
 * GitHub, read with the factory's own App installation. The fetcher turns "the branch's latest
 * commit" into a folder of definition files on the data volume, one folder per source and commit SHA, and the
 * latest folder the factory accepted is recorded by name. It makes only JSON calls (the GitHub client
 * reads every response as text): the branch's ref, the commit's tree, then one blob per file.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { GitHubError, type GitHubApi } from "./adapters/github.js";
import { getLogger } from "./log.js";
import { main as validate } from "./validate.js";

/** The deployment's settings for the definitions repo. */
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

/** A fetched folder of definitions and the commit it holds. */
export interface FetchedDefinitions {
  dir: string;
  sha: string;
}

/** The definitions could not be fetched, or are not usable; the message says why and names the repo. */
export class DefinitionsError extends Error {
  override name = "DefinitionsError";
}

/** The source's folder holds no file at the commit. */
export class NoFilesError extends DefinitionsError {
  override name = "NoFilesError";
}

export const DEFAULT_BRANCH = "main";
export const DEFAULT_POLL_SECONDS = 60;

/** How often a definitions repo, and the registry, are checked: FACTORY_DEFINITIONS_POLL_SECONDS, default a minute. */
export function pollSecondsFromEnv(env: Record<string, string | undefined>): number {
  const raw = env.FACTORY_DEFINITIONS_POLL_SECONDS?.trim();
  const pollSeconds = raw ? Number(raw) : DEFAULT_POLL_SECONDS;
  if (!Number.isInteger(pollSeconds) || pollSeconds <= 0) throw new DefinitionsError(`FACTORY_DEFINITIONS_POLL_SECONDS must be a positive integer, not ${JSON.stringify(raw)}`);
  return pollSeconds;
}

/**
 * The definitions repos from the deployment's environment: FACTORY_DEFINITIONS_REPO is one `owner/name` or a
 * comma-separated list of them, and _BRANCH, _PATH and _POLL_SECONDS apply to every repo. An empty list
 * when no repo is set: the factory then loads the definitions folder in the image.
 */
export function definitionSourcesFromEnv(env: Record<string, string | undefined>, dataDir: string): DefinitionSource[] {
  const repos = (env.FACTORY_DEFINITIONS_REPO ?? "").split(",").map((repo) => repo.trim()).filter((repo) => repo !== "");
  if (repos.length === 0) return [];
  for (const repo of repos) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) {
      throw new DefinitionsError(`FACTORY_DEFINITIONS_REPO must be owner/name or a comma-separated list of them, not ${JSON.stringify(repo)}`);
    }
  }
  const duplicate = repos.find((repo, i) => repos.indexOf(repo) !== i);
  if (duplicate) throw new DefinitionsError(`FACTORY_DEFINITIONS_REPO lists ${duplicate} twice`);
  const path = (env.FACTORY_DEFINITIONS_PATH ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (path.split("/").some((part) => part === "..")) throw new DefinitionsError(`FACTORY_DEFINITIONS_PATH must stay inside the repo: ${JSON.stringify(path)}`);
  const pollSeconds = pollSecondsFromEnv(env);
  const branch = env.FACTORY_DEFINITIONS_BRANCH?.trim() || DEFAULT_BRANCH;
  if (!/^[\w/.-]+$/.test(branch) || branch.includes("..")) throw new DefinitionsError(`FACTORY_DEFINITIONS_BRANCH must be a branch name, not ${JSON.stringify(branch)}`);
  return repos.map((repo) => ({ repo, branch, path, pollSeconds, dataDir }));
}

const SHA = /^[0-9a-f]{40}$/;
const isSha = (value: unknown): value is string => typeof value === "string" && SHA.test(value);

/** The message of a thrown value. */
export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What names a source: the repo, the branch and the subfolder. */
const sourceIdentity = (source: DefinitionSource) => ({ repo: source.repo, branch: source.branch, path: source.path });

/** The name of the folder that holds every fetched commit of one source. */
const sourceKey = (source: DefinitionSource): string => createHash("sha256").update(JSON.stringify(Object.values(sourceIdentity(source)))).digest("hex").slice(0, 16);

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
    const rec = JSON.parse(readFileSync(pointer(source), "utf-8")) as Record<string, unknown>;
    const identity: Record<string, unknown> = sourceIdentity(source);
    if (Object.keys(identity).some((k) => rec[k] !== identity[k]) || !isSha(rec.sha)) return null;
    const dir = definitionFolder(source, rec.sha);
    readFileSync(join(dir, ".fetched"));
    return { dir, sha: rec.sha };
  } catch {
    return null;
  }
}

/**
 * The other finished folders fetched for this source (not `exceptSha`), newest first: what a start
 * falls back to when the recorded folder will not load.
 */
export function earlierFetched(source: DefinitionSource, exceptSha: string): FetchedDefinitions[] {
  const own = join(root(source), sourceKey(source));
  if (!existsSync(own)) return [];
  const found: Array<FetchedDefinitions & { at: number }> = [];
  for (const sha of readdirSync(own)) {
    const marker = join(own, sha, ".fetched");
    if (sha === exceptSha || !isSha(sha) || !existsSync(marker)) continue;
    found.push({ dir: join(own, sha), sha, at: statSync(marker).mtimeMs });
  }
  return found.sort((a, b) => b.at - a.at).map(({ dir, sha }) => ({ dir, sha }));
}

/** Record `sha`'s folder as the one the next start loads. Call it once the folder has loaded. */
export function recordCurrent(source: DefinitionSource, sha: string): void {
  mkdirSync(dirname(pointer(source)), { recursive: true });
  const tmp = `${pointer(source)}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...sourceIdentity(source), sha }));
  renameSync(tmp, pointer(source));
}

/** The head commit of the source's branch. Throws when GitHub names none. */
export async function branchCommit(gh: GitHubApi, source: DefinitionSource): Promise<string> {
  const { repo, branch } = source;
  let sha: string;
  try {
    sha = (await gh.json("GET", `/repos/${repo}/git/ref/heads/${branch}`))?.object?.sha;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) {
      throw new DefinitionsError(`definitions repo ${repo}: branch ${branch} not found, or the GitHub App is not installed on ${repo} (install it with Contents: read access)`);
    }
    throw e;
  }
  if (!isSha(sha)) throw new DefinitionsError(`definitions repo ${repo}: GitHub returned no commit for branch ${branch}`);
  return sha;
}

/**
 * The branch's latest commit, downloaded to a new folder, or null when it is the commit already
 * loaded (`loadedSha`) or already rejected (`rejectedSha`): then nothing else is requested. The folder
 * holds the repo's files under the source's subfolder, at its root.
 */
export async function fetchDefinitions(gh: GitHubApi, source: DefinitionSource, loadedSha: string | null, rejectedSha: string | null = null): Promise<FetchedDefinitions | null> {
  const sha = await branchCommit(gh, source);
  if (sha === loadedSha || sha === rejectedSha) return null;
  return downloadCommit(gh, source, sha, definitionFolder(source, sha));
}

/**
 * Commit `sha`'s files under the source's subfolder, downloaded into `dir` (replaced when it exists).
 * Throws NoFilesError when the subfolder holds no file.
 */
export async function downloadCommit(gh: GitHubApi, source: DefinitionSource, sha: string, dir: string): Promise<FetchedDefinitions> {
  const { repo } = source;
  const listing = await gh.json("GET", `/repos/${repo}/git/trees/${sha}`, { params: { recursive: 1 } });
  if (listing?.truncated) throw new DefinitionsError(`definitions repo ${repo}: the tree of ${sha} is too large for GitHub to list in one call`);
  const prefix = source.path === "" ? "" : `${source.path}/`;
  const files: Array<{ path: string; sha: string }> = (listing?.tree ?? [])
    .filter((e: any) => e.type === "blob" && typeof e.path === "string" && e.path.startsWith(prefix))
    .map((e: any) => ({ path: e.path.slice(prefix.length), sha: e.sha }));
  if (files.length === 0) throw new NoFilesError(`definitions repo ${repo}: no files under ${source.path || "the repo root"} at ${sha}`);

  const partial = `${dir}.partial`;
  rmSync(partial, { recursive: true, force: true });
  try {
    for (const file of files) {
      const target = resolve(partial, file.path);
      if (!target.startsWith(resolve(partial) + sep)) throw new DefinitionsError(`definitions repo ${repo}: unsafe path ${JSON.stringify(file.path)}`);
      const blob = await gh.json("GET", `/repos/${repo}/git/blobs/${file.sha}`);
      if (blob?.encoding !== "base64" || typeof blob.content !== "string") throw new DefinitionsError(`definitions repo ${repo}: blob of ${file.path} is not base64 content`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.from(blob.content, "base64"));
    }
    writeFileSync(join(partial, ".fetched"), sha);
    rmSync(dir, { recursive: true, force: true });
    renameSync(partial, dir);
  } catch (e) {
    rmSync(partial, { recursive: true, force: true });
    throw e;
  }
  return { dir, sha };
}

/**
 * Downloads commit `sha` into a scratch folder, calls `use` with it and removes the folder. The watch's
 * folder (definitionFolder) is never written here, so a check cannot race the watch's own download.
 */
export async function withScratchCommit<T>(gh: GitHubApi, source: DefinitionSource, sha: string, use: (from: FetchedDefinitions) => T): Promise<T> {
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
  const lines: string[] = [];
  const code = validate([dir], { out: (l) => void lines.push(l), err: (l) => void lines.push(l) });
  return code === 0 ? null : lines.join("\n");
}

/**
 * Check the branch every `pollSeconds` until a new commit is ready to run. `build` does what a start
 * does with a folder and throws when it cannot. Resolves true once the new commit is recorded for the
 * next start, false when `signal` stops the watch.
 */
export async function watchDefinitions(gh: GitHubApi, source: DefinitionSource, runningSha: string, build: (from: FetchedDefinitions) => void, signal: AbortSignal): Promise<boolean> {
  const log = getLogger("factory");
  let rejectedSha: string | null = null;
  for (;;) {
    try {
      await sleep(source.pollSeconds * 1000, undefined, { signal });
    } catch {
      return false;
    }
    try {
      const fetched = await fetchDefinitions(gh, source, runningSha, rejectedSha);
      if (fetched === null) continue;
      const problem = whyRejected(fetched, build);
      if (problem !== null) {
        log.error(`definitions ${source.repo}@${source.branch} commit ${fetched.sha} rejected, still running commit ${runningSha}:\n${problem}`);
        rejectedSha = fetched.sha;
        rmSync(fetched.dir, { recursive: true, force: true });
        continue;
      }
      recordCurrent(source, fetched.sha);
      try {
        pruneFetched(source, [fetched.sha, runningSha]);
      } catch (e) {
        log.warning(`could not prune old definitions folders: ${errorMessage(e)}`);
      }
      return true;
    } catch (e) {
      log.warning(`definitions poll of ${source.repo}@${source.branch} failed, still running commit ${runningSha}; retrying on the next poll: ${errorMessage(e)}`);
    }
  }
}

/** Remove this source's fetched folders, finished or partial, except its commits in `keep` and its record. */
function pruneFetched(source: DefinitionSource, keep: readonly [string, ...string[]]): void {
  const kept = keep.map((sha) => definitionFolder(source, sha));
  const own = join(root(source), sourceKey(source));
  for (const name of readdirSync(own)) {
    const path = join(own, name);
    if (name !== "current.json" && !kept.includes(path)) rmSync(path, { recursive: true, force: true });
  }
}

/** Remove the fetched folders of every source that is not in `sources`: a repo, branch or subfolder no longer in use. */
export function pruneUnusedSources(sources: readonly DefinitionSource[]): void {
  const first = sources[0];
  if (first === undefined || !existsSync(root(first))) return;
  const used = new Set(sources.map(sourceKey));
  for (const name of readdirSync(root(first))) {
    if (/^[0-9a-f]{16}$/.test(name) && !used.has(name)) rmSync(join(root(first), name), { recursive: true, force: true });
  }
}

/** Why this folder must not run: the validator's output or the load error. Null when it can run. */
function whyRejected(from: FetchedDefinitions, build: (from: FetchedDefinitions) => void): string | null {
  try {
    const problems = validationProblems(from.dir);
    if (problems !== null) return problems;
    build(from);
    return null;
  } catch (e) {
    return errorMessage(e);
  }
}
