import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { GitHubError } from "./adapters/github.js";
import type { GitHubApi } from "./adapters/github.js";
import type { GitHubFolder } from "./config.js";
import { getLogger } from "./log.js";
import { main as validate } from "./validate.js";

export interface DefinitionSource {
  repo: string;
  branch: string;
  path: string;
  pollSeconds: number;
  dataDir: string;
}

export interface FetchedDefinitions extends GitHubFolder {
  dir: string;
}

export class DefinitionsError extends Error {
  override name = "DefinitionsError";
}

export class NoFilesError extends DefinitionsError {
  override name = "NoFilesError";
}

export const DEFAULT_POLL_SECONDS = 60;

export function definitionsBranchFromEnv(env: Record<string, string | undefined>): string | undefined {
  return env.FACTORY_DEFINITIONS_BRANCH?.trim() || undefined;
}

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

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const sourceIdentity = (source: DefinitionSource) => ({ repo: source.repo, branch: source.branch, path: source.path });

const sourceKey = (source: DefinitionSource): string =>
  createHash("sha256")
    .update(JSON.stringify(Object.values(sourceIdentity(source))))
    .digest("hex")
    .slice(0, 16);

export const sameSource = (a: DefinitionSource, b: DefinitionSource): boolean => sourceKey(a) === sourceKey(b);

const root = (source: DefinitionSource): string => join(source.dataDir, "definitions");
const pointer = (source: DefinitionSource): string => join(root(source), sourceKey(source), "current.json");

export function definitionFolder(source: DefinitionSource, sha: string): string {
  return join(root(source), sourceKey(source), sha);
}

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

export function recordCurrent(source: DefinitionSource, sha: string): void {
  mkdirSync(dirname(pointer(source)), { recursive: true });
  const tmp = `${pointer(source)}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...sourceIdentity(source), sha }));
  renameSync(tmp, pointer(source));
}

const refPath = (repo: string, branch: string): string =>
  `/repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;

export async function hasBranch(gh: GitHubApi, repo: string, branch: string): Promise<boolean> {
  try {
    await gh.json("GET", refPath(repo, branch));
    return true;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return false;
    throw error;
  }
}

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
    for (const file of files) {
      const target = resolve(partial, file.path);
      if (!target.startsWith(resolve(partial) + sep))
        throw new DefinitionsError(`definitions repo ${repo}: unsafe path ${JSON.stringify(file.path)}`);
      const blob = await gh.json("GET", `/repos/${repo}/git/blobs/${file.sha}`);
      if (blob?.encoding !== "base64" || typeof blob.content !== "string")
        throw new DefinitionsError(`definitions repo ${repo}: blob of ${file.path} is not base64 content`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.from(blob.content, "base64"));
    }
    writeFileSync(join(partial, ".fetched"), sha);
    rmSync(dir, { recursive: true, force: true });
    renameSync(partial, dir);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
  return { dir, repo, path: source.path, sha };
}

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

export function validationProblems(dir: string): string | null {
  const lines: Array<string> = [];
  const code = validate([dir], { out: (l) => void lines.push(l), err: (l) => void lines.push(l) });
  return code === 0 ? null : lines.join("\n");
}

export async function watchDefinitions(
  gh: GitHubApi,
  source: DefinitionSource,
  runningSha: string,
  build: (from: FetchedDefinitions) => void,
  signal: AbortSignal,
): Promise<boolean> {
  const log = getLogger("factory");
  let loaded: DefinitionSource = { ...source };
  let rejected: { source: DefinitionSource; sha: string } | null = null;
  for (;;) {
    try {
      await sleep(source.pollSeconds * 1000, undefined, { signal });
    } catch {
      return false;
    }
    const polled = { ...source };
    try {
      const fetched = await fetchDefinitions(
        gh,
        polled,
        sameSource(polled, loaded) ? runningSha : null,
        rejected !== null && sameSource(polled, rejected.source) ? rejected.sha : null,
      );
      if (fetched === null) continue;
      if (!sameSource(polled, source)) {
        if (currentFetched(polled)?.sha !== fetched.sha) rmSync(fetched.dir, { recursive: true, force: true });
        continue;
      }
      const problem = whyRejected(fetched, build);
      if (problem !== null) {
        log.error(
          `definitions ${polled.repo}@${polled.branch} commit ${fetched.sha} rejected, still running commit ${runningSha}:\n${problem}`,
        );
        rejected = { source: polled, sha: fetched.sha };
        rmSync(fetched.dir, { recursive: true, force: true });
        continue;
      }
      recordCurrent(polled, fetched.sha);
      try {
        pruneFetched(polled, [fetched.sha, runningSha]);
      } catch (error) {
        log.warning(`could not prune old definitions folders: ${errorMessage(error)}`);
      }
      if (fetched.sha !== runningSha) return true;
      loaded = polled;
    } catch (error) {
      log.warning(
        `definitions poll of ${polled.repo}@${polled.branch} failed, still running commit ${runningSha}; retrying on the next poll: ${errorMessage(error)}`,
      );
    }
  }
}

function pruneFetched(source: DefinitionSource, keep: readonly [string, ...Array<string>]): void {
  const kept = new Set(keep.map((sha) => definitionFolder(source, sha)));
  const own = join(root(source), sourceKey(source));
  for (const name of readdirSync(own)) {
    const path = join(own, name);
    if (name !== "current.json" && !kept.has(path)) rmSync(path, { recursive: true, force: true });
  }
}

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
