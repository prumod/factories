/**
 * Where the factory's config comes from when it is not baked into the image: a definitions repo on
 * GitHub, read with the factory's own App installation. The fetcher turns "the branch's latest
 * commit" into a folder of definition files on the data volume, one folder per source and commit SHA, and the
 * latest folder the factory accepted is recorded by name. It makes only JSON calls (the GitHub client
 * reads every response as text): the branch's ref, the commit's tree, then one blob per file.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { GitHubError, type GitHubApi } from "./adapters/github.js";
import { main as validate } from "./validate.js";

/** The deployment's settings for the definitions repo. */
export interface DefinitionSource {
  /** `owner/name`. */
  repo: string;
  branch: string;
  /** A subfolder of the repo that holds the definitions (one subdirectory per factory); "" for the repo root. */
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

export const DEFAULT_BRANCH = "main";
export const DEFAULT_POLL_SECONDS = 60;

/**
 * The definitions repo from the deployment's environment (FACTORY_DEFINITIONS_REPO, _BRANCH, _PATH,
 * _POLL_SECONDS), or null when no repo is set: the factory then loads the definitions folder in the image.
 */
export function definitionSourceFromEnv(env: Record<string, string | undefined>, dataDir: string): DefinitionSource | null {
  const repo = env.FACTORY_DEFINITIONS_REPO?.trim();
  if (!repo) return null;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) {
    throw new DefinitionsError(`FACTORY_DEFINITIONS_REPO must be owner/name, not ${JSON.stringify(repo)}`);
  }
  const path = (env.FACTORY_DEFINITIONS_PATH ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (path.split("/").some((part) => part === "..")) throw new DefinitionsError(`FACTORY_DEFINITIONS_PATH must stay inside the repo: ${JSON.stringify(path)}`);
  const raw = env.FACTORY_DEFINITIONS_POLL_SECONDS?.trim();
  const pollSeconds = raw ? Number(raw) : DEFAULT_POLL_SECONDS;
  if (!Number.isInteger(pollSeconds) || pollSeconds <= 0) throw new DefinitionsError(`FACTORY_DEFINITIONS_POLL_SECONDS must be a positive integer, not ${JSON.stringify(raw)}`);
  const branch = env.FACTORY_DEFINITIONS_BRANCH?.trim() || DEFAULT_BRANCH;
  if (!/^[\w/.-]+$/.test(branch) || branch.includes("..")) throw new DefinitionsError(`FACTORY_DEFINITIONS_BRANCH must be a branch name, not ${JSON.stringify(branch)}`);
  return { repo, branch, path, pollSeconds, dataDir };
}

const root = (source: DefinitionSource): string => join(source.dataDir, "definitions");
const pointer = (source: DefinitionSource): string => join(root(source), "current.json");

/**
 * The folder holding one commit of one source. The source is part of the path, so a fetch that is
 * rejected can never replace the folder another source (or another subfolder at the same commit) has recorded.
 */
export function definitionFolder(source: DefinitionSource, sha: string): string {
  const key = createHash("sha256").update(JSON.stringify([source.repo, source.branch, source.path])).digest("hex").slice(0, 16);
  return join(root(source), key, sha);
}

/** The newest fetched folder the factory accepted for this source, or null (first boot, or another source was fetched). */
export function currentFetched(source: DefinitionSource): FetchedDefinitions | null {
  try {
    const rec = JSON.parse(readFileSync(pointer(source), "utf-8")) as Record<string, unknown>;
    if (rec.repo !== source.repo || rec.branch !== source.branch || rec.path !== source.path || typeof rec.sha !== "string" || !/^[0-9a-f]{40}$/.test(rec.sha)) return null;
    const dir = definitionFolder(source, rec.sha);
    readFileSync(join(dir, ".fetched"));
    return { dir, sha: rec.sha };
  } catch {
    return null;
  }
}

/** Record `sha`'s folder as the one the next start loads. Call it once the folder has loaded. */
export function recordCurrent(source: DefinitionSource, sha: string): void {
  const tmp = `${pointer(source)}.tmp`;
  writeFileSync(tmp, JSON.stringify({ repo: source.repo, branch: source.branch, path: source.path, sha }));
  renameSync(tmp, pointer(source));
}

/**
 * The branch's latest commit, downloaded to a new folder, or null when it is the commit already
 * loaded (`loadedSha`): then nothing else is requested. The folder holds the repo's files under the
 * source's subfolder, at its root.
 */
export async function fetchDefinitions(gh: GitHubApi, source: DefinitionSource, loadedSha: string | null): Promise<FetchedDefinitions | null> {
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
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new DefinitionsError(`definitions repo ${repo}: GitHub returned no commit for branch ${branch}`);
  if (sha === loadedSha) return null;

  const listing = await gh.json("GET", `/repos/${repo}/git/trees/${sha}`, { params: { recursive: 1 } });
  if (listing?.truncated) throw new DefinitionsError(`definitions repo ${repo}: the tree of ${sha} is too large for GitHub to list in one call`);
  const prefix = source.path === "" ? "" : `${source.path}/`;
  const files: Array<{ path: string; sha: string }> = (listing?.tree ?? [])
    .filter((e: any) => e.type === "blob" && typeof e.path === "string" && e.path.startsWith(prefix))
    .map((e: any) => ({ path: e.path.slice(prefix.length), sha: e.sha }));
  if (files.length === 0) throw new DefinitionsError(`definitions repo ${repo}: no files under ${source.path || "the repo root"} at ${sha}`);

  const dir = definitionFolder(source, sha);
  const partial = `${dir}.partial`;
  rmSync(partial, { recursive: true, force: true });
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
  return { dir, sha };
}

/** The definitions validator, in this process: null when `dir` is valid, else its output. */
export function validationProblems(dir: string): string | null {
  const lines: string[] = [];
  const code = validate([dir], { out: (l) => void lines.push(l), err: (l) => void lines.push(l) });
  return code === 0 ? null : lines.join("\n");
}
