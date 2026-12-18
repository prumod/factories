/**
 * Git operations on the orchestrator side: the push broker (orchestrator/gitops.py).
 *
 * Agents never receive the GitHub token. The orchestrator clones the target repo,
 * hands the sandbox a tarball, takes the agent's commits back as a git bundle, checks
 * them against policy, and is the only writer to GitHub. It pushes only to branches
 * under the configured prefix, never to the base branch, and refuses changes to
 * protected paths.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { DATA_DIR } from "./config.js";
import { protectedPathViolations } from "./guardrails.js";
import type { TokenSource } from "./github-app.js";

export class PolicyError extends Error {
  override name = "PolicyError";
}

export class GitError extends Error {
  override name = "GitError";
}

export const BRANCH_PREFIX = "factory/";
const GIT_TIMEOUT_MS = 600_000;
const MAX_OUTPUT = 512 * 1024 * 1024;

/**
 * factory/issue-<n>-<slug>-<run id without its `run-` prefix>: a run's own Workspace, and the only branches the push
 * broker writes (plus their -evidence twins). The run id keeps two runs for one issue off each other's branch.
 */
export function runBranch(number: number, title: string, runId: string): string {
  const slug =
    title
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "change";
  return `${BRANCH_PREFIX}issue-${Math.trunc(number)}-${slug}-${runId.replace(/^run-/, "")}`;
}

/**
 * The environment of every factory-side git process: the token goes in an HTTP header for
 * github.com only (never in a URL or a config file), and git never prompts.
 */
export function gitEnv(token: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    ...process.env,
    ...extra,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run git with args; never throws for a non-zero exit. */
export function gitRun(args: Array<string>, env: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { env, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_OUTPUT, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== "number") {
          // Not an exit status: git missing, killed by the timeout, or output too large.
          reject(new GitError(`git ${args[0]} failed: ${err.killed ? "timed out" : err.message.slice(-400)}`));
          return;
        }
        resolve({ code: err ? (err.code as number) : 0, stdout, stderr });
      },
    );
  });
}

/** git -C repo args; its stdout, stripped. Throws GitError on a non-zero exit. */
export async function git(
  repo: string,
  args: Array<string>,
  opts: { env: NodeJS.ProcessEnv; check?: boolean },
): Promise<string> {
  const r = await gitRun(["-C", repo, ...args], opts.env);
  if ((opts.check ?? true) && r.code !== 0) {
    // git never echoes the extraheader; keep stderr short anyway.
    throw new GitError(`git ${args[0]} failed (${r.code}): ${r.stderr.trim().slice(-400)}`);
  }
  return r.stdout.trim();
}

export interface WorkspaceOptions {
  /** The GitHub token for every fetch and push; asked for at each git command, so it can be refreshed. */
  tokens: TokenSource;
  /** Run data root (default config.DATA_DIR); the clone lives in <dataDir>/runs/<run>/repo. */
  dataDir?: string;
  /** The repository's git URL (default https://github.com/<repo>.git). */
  remote?: string;
  /** GIT_AUTHOR_* and GIT_COMMITTER_* for the commits the factory makes itself (the evidence branch). */
  authorEnv?: Record<string, string>;
}

/** The orchestrator's clone of the target repo for one run. */
export class Workspace {
  readonly prefix = BRANCH_PREFIX;
  readonly path: string;
  readonly remote: string;
  readonly authorEnv: Record<string, string>;
  private readonly tokens: TokenSource;
  /** The remote branch's head as this workspace last saw it: set by checkoutWorkBranch (null: no such branch) and by each push. Undefined until checkout. */
  private observedRemoteHead?: string | null;

  constructor(
    readonly runId: string,
    readonly repo: string,
    readonly base: string,
    readonly branch: string,
    readonly protectedPaths: Array<string>,
    opts: WorkspaceOptions,
  ) {
    if (!branch.startsWith(BRANCH_PREFIX) || branch === base) throw new PolicyError(`refusing branch ${branch}`);
    this.path = join(opts.dataDir ?? DATA_DIR, "runs", runId, "repo");
    this.remote = opts.remote ?? `https://github.com/${repo}.git`;
    this.authorEnv = opts.authorEnv ?? {};
    this.tokens = opts.tokens;
  }

  /** The git environment for one command, with a token that is valid now. */
  private async env(extra: Record<string, string> = {}): Promise<NodeJS.ProcessEnv> {
    return gitEnv(await this.tokens(), extra);
  }

  private async git(args: Array<string>, check = true): Promise<string> {
    return git(this.path, args, { check, env: await this.env() });
  }

  async sync(): Promise<void> {
    if (!existsSync(join(this.path, ".git"))) {
      rmSync(this.path, { recursive: true, force: true });
      mkdirSync(dirname(this.path), { recursive: true });
      const r = await gitRun(["clone", "--quiet", "--no-tags", this.remote, this.path], await this.env());
      if (r.code !== 0) throw new GitError(`git clone failed: ${r.stderr.trim().slice(-400)}`);
    }
    await this.git(["fetch", "--quiet", "--prune", "origin"]);
  }

  async remoteBranchSha(): Promise<string | null> {
    const out = await this.git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${this.branch}`], false);
    return out || null;
  }

  baseSha(): Promise<string> {
    return this.git(["rev-parse", `refs/remotes/origin/${this.base}`]);
  }

  /**
   * Check out the run branch (continuing earlier attempts) or start it from base. Records the remote branch head seen
   * here, which push() leases the remote to.
   */
  async checkoutWorkBranch(): Promise<string> {
    await this.sync();
    const observed = await this.remoteBranchSha();
    const start = observed || (await this.baseSha());
    await this.git(["checkout", "--quiet", "--force", "-B", this.branch, start]);
    await this.git(["clean", "-fdxq"]);
    this.observedRemoteHead = observed;
    return start;
  }

  async checkout(sha: string): Promise<void> {
    await this.sync();
    await this.git(["checkout", "--quiet", "--force", "--detach", sha]);
    await this.git(["clean", "-fdxq"]);
  }

  /** Fetch the agent's commits from a bundle; return the new head SHA. */
  async applyBundle(bundle: Uint8Array, startSha: string): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "factory-bundle-"));
    const path = join(dir, "in.bundle");
    writeFileSync(path, bundle);
    let head: string;
    try {
      await this.git(["fetch", "--quiet", path, "HEAD"]);
      head = await this.git(["rev-parse", "FETCH_HEAD"]);
    } finally {
      unlinkSync(path);
      rmSync(dir, { recursive: true, force: true });
    }
    const anc = await gitRun(["-C", this.path, "merge-base", "--is-ancestor", startSha, head], await this.env());
    if (anc.code !== 0) throw new PolicyError("agent commits do not build on the run branch");
    await this.git(["checkout", "--quiet", "--force", "-B", this.branch, head]);
    return head;
  }

  mergeBase(head: string): Promise<string> {
    return this.git(["merge-base", `refs/remotes/origin/${this.base}`, head]);
  }

  /** (status, path) per changed file; a rename also yields a delete of its old path. */
  async nameStatus(base: string, head: string): Promise<Array<[string, string]>> {
    // Without -z Git quotes paths containing tabs, newlines or non-ASCII bytes.
    const fields = (await this.git(["diff", "--name-status", "-z", "-M", `${base}..${head}`])).split("\0");
    const pairs: Array<[string, string]> = [];
    for (let index = 0; index < fields.length - 1;) {
      const status = fields[index++]!;
      const first = fields[index++]!;
      if (status.startsWith("R")) {
        pairs.push([status, fields[index++]!], ["D" + status.slice(1), first]);
      } else pairs.push([status, first]);
    }
    return pairs;
  }

  diff(base: string, head: string): Promise<string> {
    return this.git(["diff", "-U0", `${base}..${head}`]);
  }

  async reviewInputs(base: string, head: string, policy: boolean) {
    const range = `${base}..${head}`;
    return {
      diff: await this.git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-U3", range]),
      stats: await this.git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", range]),
      commits: await this.git(["log", "--format=%B", range]),
      policy: policy ? JSON.parse(await this.git(["show", `${base}:.pr-risk.json`])) : null,
    };
  }

  async protectedViolations(head: string): Promise<Array<string>> {
    const files = (await this.nameStatus(await this.mergeBase(head), head)).map(([, p]) => p);
    return protectedPathViolations(files, this.protectedPaths);
  }

  /** Refuse a head off the factory/ prefix or touching protected paths. Makes no local change. */
  private async assertPushable(head: string): Promise<void> {
    if (!this.branch.startsWith(this.prefix)) throw new PolicyError(`refusing to push outside ${this.prefix}`);
    const bad = await this.protectedViolations(head);
    if (bad.length > 0) throw new PolicyError(`change touches protected paths: ${bad.join(", ")}`);
  }

  /**
   * Force-push `head` to the work branch, only while the remote branch is still at `expectedRemote` (a lease). An empty
   * `expectedRemote` means the branch must not exist. A moved remote makes git refuse, so nothing is overwritten.
   */
  private async forcePush(head: string, expectedRemote: string): Promise<void> {
    await this.git([
      "push",
      "--quiet",
      `--force-with-lease=refs/heads/${this.branch}:${expectedRemote}`,
      "origin",
      `${head}:refs/heads/${this.branch}`,
    ]);
    this.observedRemoteHead = head;
  }

  /**
   * Force-push `head`, leased to the remote branch head that checkoutWorkBranch observed. Throws GitError when a person
   * pushed to the branch since then, and overwrites nothing.
   */
  async push(head: string): Promise<void> {
    if (this.observedRemoteHead === undefined)
      throw new GitError(`${this.branch} was not checked out, so its remote head is unknown`);
    await this.assertPushable(head);
    await this.forcePush(head, this.observedRemoteHead ?? "");
  }

  /** Merge a newly advanced base without running a checkout's hooks. Conflicts stop delivery. */
  async includeBase(head: string, base: string): Promise<string> {
    await this.assertPushable(head);
    if (this.observedRemoteHead !== head || (await this.baseSha()) !== base)
      throw new GitError("Branch moved before base update");
    const tree = await this.git(["merge-tree", "--write-tree", head, base]);
    if (!/^[0-9a-f]{40}$/.test(tree) || tree === (await this.git(["rev-parse", base + "^{tree}"])))
      throw new PolicyError("Base update has no change to deliver");
    const commit = await git(
      this.path,
      ["commit-tree", tree, "-p", head, "-p", base, "-m", "Update the verified branch for the latest base"],
      { env: await this.env(this.authorEnv) },
    );
    await this.push(commit);
    return commit;
  }

  /** Sync, then check the Revert target (see checkTarget). */
  async revertTarget(targetSha: string | null): Promise<string> {
    await this.sync();
    return this.checkTarget(targetSha);
  }

  /**
   * The sha a Revert resets the branch to: `targetSha`, or the base branch SHA when null, checked against the clone as
   * of the last sync. Makes no local change. Refuses (PolicyError) a sha that would not push: off the factory/ prefix or
   * touching protected paths. A sha the clone does not have throws GitError.
   */
  async checkTarget(targetSha: string | null): Promise<string> {
    const sha = targetSha ?? (await this.baseSha());
    await this.assertPushable(sha);
    return sha;
  }

  /**
   * Throw GitError unless the remote branch is at `expected`, as of the last sync. Run after sync. A person's commit
   * pushed after `expected` makes this fail, so the Revert does not rewrite it away.
   */
  async assertRemoteHead(expected: string): Promise<void> {
    const remote = await this.remoteBranchSha();
    if (remote !== expected)
      throw new GitError(
        `${this.branch} is at ${remote ?? "nothing"} on the remote, not at the run's head ${expected}`,
      );
  }

  /**
   * Reset the local branch to `sha` and force-push it, only while the remote branch is still at `expectedHead`
   * (--force-with-lease): a moved remote head makes git refuse and overwrites nothing. Run after revertTarget; the
   * policy checks are not repeated here.
   */
  async pushRevert(sha: string, expectedHead: string): Promise<void> {
    await this.git(["checkout", "--quiet", "--force", "-B", this.branch, sha]);
    await this.git(["clean", "-fdxq"]);
    await this.forcePush(sha, expectedHead);
  }

  /**
   * The head of `<branch>-evidence` on the remote, read now from `repo` (null when the branch is absent). pushEvidence
   * leases its push to this value.
   */
  async remoteEvidenceSha(repo: string, env: NodeJS.ProcessEnv): Promise<string | null> {
    const out = await git(repo, ["ls-remote", this.remote, `refs/heads/${this.branch}-evidence`], { env });
    return out.split(/\s/)[0] || null;
  }

  /**
   * Publish evidence files on an orphan branch; return the branch name. The push is leased to the evidence head read
   * just before it: a commit pushed after that read makes git refuse, and nothing is overwritten.
   */
  async pushEvidence(files: Map<string, Uint8Array>): Promise<string | null> {
    if (files.size === 0) return null;
    const branch = `${this.branch}-evidence`;
    if (!branch.startsWith(this.prefix)) throw new PolicyError("evidence branch outside prefix");
    const d = mkdtempSync(join(tmpdir(), "factory-evidence-"));
    try {
      const init = await gitRun(["init", "--quiet", "-b", "evidence", d], await this.env());
      if (init.code !== 0) throw new GitError(`git init failed (${init.code}): ${init.stderr.trim().slice(-400)}`);
      for (const [name, data] of files) {
        const p = join(d, name);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, data);
      }
      const env = await this.env(this.authorEnv);
      await git(d, ["add", "-A"], { env });
      await git(d, ["commit", "--quiet", "-m", `Evidence for factory run ${this.runId}`], { env });
      const expected = await this.remoteEvidenceSha(d, env);
      await git(
        d,
        [
          "push",
          "--quiet",
          `--force-with-lease=refs/heads/${branch}:${expected ?? ""}`,
          this.remote,
          `HEAD:refs/heads/${branch}`,
        ],
        { env },
      );
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
    return branch;
  }
}
