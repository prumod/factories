/** The worker server's local git remote (a bare repository the backend harness made under os.tmpdir()) and a seed clone to commit with. */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

import { workerDataDir } from "./world";

const AUTHOR = {
  GIT_AUTHOR_NAME: "e2e",
  GIT_AUTHOR_EMAIL: "e2e@example.test",
  GIT_COMMITTER_NAME: "e2e",
  GIT_COMMITTER_EMAIL: "e2e@example.test",
};

/** Refuse any remote that is not a bare repository under os.tmpdir(): no spec pushes to a URL, to origin or over the network. */
function assertLocalRemote(remote: string): string {
  // A path under os.tmpdir() means the directory itself or a path below it: a sibling such as /tmp-evil does not start with /tmp/.
  if (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(remote) ||
    /^[^/\s]+@[^/\s]+:/.test(remote) ||
    !isAbsolute(remote) ||
    !resolve(remote).startsWith(resolve(tmpdir()) + sep)
  ) {
    throw new Error(`the e2e git remote must be a local path under ${tmpdir()}, not ${remote}`);
  }
  if (sh(remote, "git rev-parse --is-bare-repository") !== "true")
    throw new Error(`the e2e git remote ${remote} is not a bare repository`);
  return remote;
}

export function workerGit() {
  const dir = workerDataDir();
  return {
    remote: assertLocalRemote(readFileSync(join(dir, "e2e-git-remote"), "utf8").trim()),
    seedRepo: readFileSync(join(dir, "e2e-git-seed"), "utf8").trim(),
    base: readFileSync(join(dir, "e2e-git-base"), "utf8").trim(),
  };
}

function sh(cwd: string, cmd: string): string {
  return execFileSync("sh", ["-c", cmd], { cwd, env: { ...process.env, ...AUTHOR }, encoding: "utf8" }).trim();
}

export function remoteSha(remote: string, ref: string): string | null {
  const r = spawnSync("git", ["-C", remote, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Push a commit on `branch` from `fromSha` in the worker's seed repo and return the new commit SHA. */
export function pushCommit(
  seedRepo: string,
  branch: string,
  fromSha: string,
  file: string,
  content: string,
  message: string,
): string {
  sh(
    seedRepo,
    `git checkout --quiet --force -B ${branch} ${fromSha} && printf '%s' '${content}' > ${file} && git add ${file} && git commit --quiet -m '${message}' && git push --quiet --force origin ${branch}`,
  );
  return sh(seedRepo, "git rev-parse HEAD");
}
