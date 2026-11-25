/**
 * The one door from a run to its GitHub branch. The broker builds the run's Workspace, resolves the
 * Revert target, records what left for GitHub (the effects table), and serializes every write to a run's
 * clone. The git work itself stays in gitops.ts.
 *
 * A Revert has a durable claim between its push and its move. claimRevert pins the target sha on the run
 * and fences the run's moves, without moving its state. The push follows. finishRevert then clears the
 * claim, makes the move and records the push in one transaction. A crash after the push and before the
 * finish leaves the claim: recover() pushes the pinned sha again and finishes. A refused push releases it.
 */
import { randomUUID } from "node:crypto";

import type { WorkspaceEvent } from "@factory/api";

import type { Config } from "./config.js";
import type { Db, Effect, RevertPending, Run, RunFields, RunState } from "./db.js";
import type { TokenSource } from "./github-app.js";
import { GitError, issueBranch, PolicyError, Workspace } from "./gitops.js";

/** An effect's kind is the kind of the workspace marker the dashboard draws for it. */
const PUSH: WorkspaceEvent["kind"] = "push";
const PULL_REQUEST: WorkspaceEvent["kind"] = "pull_request";

export interface PushValue {
  branch: string;
  sha: string;
}

export interface PullRequestValue {
  number: number;
  url: string;
}

/** Record a push of `sha` to the run's `branch`; returns the effect's key. */
export async function recordPush(db: Pick<Db, "recordEffect">, runId: string, branch: string, sha: string): Promise<string> {
  const key = `${runId}:push:${sha}`;
  await db.recordEffect(key, runId, PUSH, { branch, sha } satisfies PushValue);
  return key;
}

/** The key of a Revert's push: one per claim, named by the claim's token. */
export function revertKey(runId: string, token: string): string {
  return `${runId}:revert:${token}`;
}

/** The effect a finished Revert records: its push of `sha` to `branch`. Written in the same transaction as the move. */
export function revertEffect(runId: string, token: string, branch: string, sha: string): { key: string; kind: string; value: PushValue } {
  return { key: revertKey(runId, token), kind: PUSH, value: { branch, sha } satisfies PushValue };
}

/** Record that the factory opened (or found) the run's PR; returns the effect's key. */
export async function recordPullRequest(db: Pick<Db, "recordEffect">, runId: string, number: number, url: string): Promise<string> {
  const key = `${runId}:pull_request:${number}`;
  await db.recordEffect(key, runId, PULL_REQUEST, { number, url } satisfies PullRequestValue);
  return key;
}

const fields = (e: Pick<Effect, "value">): Record<string, unknown> => (e.value !== null && typeof e.value === "object" ? (e.value as Record<string, unknown>) : {});

/** A push effect's value; null for another kind or a value of the wrong shape. */
export function pushOf(e: Pick<Effect, "kind" | "value">): PushValue | null {
  const { branch, sha } = fields(e);
  return e.kind === PUSH && typeof branch === "string" && typeof sha === "string" ? { branch, sha } : null;
}

/** A pull_request effect's value; null for another kind or a value of the wrong shape. */
export function pullRequestOf(e: Pick<Effect, "kind" | "value">): PullRequestValue | null {
  const { number, url } = fields(e);
  return e.kind === PULL_REQUEST && typeof number === "number" && typeof url === "string" ? { number, url } : null;
}

/** A Revert an operator asked for: the step to return to, the move that follows the push, and what stops first. */
export interface RevertRequest {
  /** The step the rewind or rerun names. Its last baseline sha is the target; the run's base sha is the fallback. */
  step: string;
  /** The run's state history, for that baseline. */
  states: Array<RunState>;
  /** The move made once the branch is pushed. The pushed sha becomes the run's head_sha. */
  move: { state: string; reason: string; fields: RunFields };
  /** Runs after the claim and before the push: stops the step's sandbox. */
  beforePush: () => Promise<void>;
}

export interface PushBroker {
  /** The run's workspace on its issue branch: where the steps push. */
  workspace(run: Run): Workspace;
  /**
   * Run `work` under the run's push lock, after `fence` has read the run's current row. `fence` throws to refuse
   * (the steps throw Superseded once the run has moved on or a Revert is pending).
   */
  fenced<T>(runId: string, fence: (current: Run) => void, work: () => Promise<T>): Promise<T>;
  /**
   * Reset the run's factory branch to the Revert target and make `req.move`. Needs `run.branch`. False, with nothing
   * pushed, when the claim lost: another move or Revert came first at `run.state_seq`. Throws PolicyError when the
   * target is refused or the run has no recorded head (before any claim). Throws GitError when the remote branch is no
   * longer at the run's head or the push is refused; the claim is released. The push is a lease on that head, so it
   * never overwrites a newer commit.
   */
  revert(run: Run, req: RevertRequest): Promise<boolean>;
  /**
   * Finish a Revert a crash left pending: stop the sandbox, push the pinned sha, and make the move. False when no
   * claim is pending. Skips the push when the remote branch is already at the pinned sha. A failed fetch throws and
   * keeps the claim. When the pinned sha is refused (PolicyError) or missing (GitError), or the remote branch is at
   * neither the pinned sha nor the claimed head (GitError), releases the claim and throws; the run stays where it was.
   * Otherwise throws when a later step fails; the claim stays, and the next call tries again.
   */
  recover(run: Run, beforePush: () => Promise<void>): Promise<boolean>;
}

export interface PushBrokerOptions {
  db: Db;
  cfg: Pick<Config, "targetRepo" | "baseBranch" | "protectedPaths" | "gitAuthorEnv">;
  /** The GitHub token source for fetch and push. Defaults to an empty token. */
  githubToken?: TokenSource;
  /** Run data root (the clones live under it). Same value as the step ctx's dataDir. */
  dataDir?: string;
  /** The git URL of a repo. Same value as the step ctx's gitRemote. */
  gitRemote?: (repo: string) => string;
}

export function createPushBroker(opts: PushBrokerOptions): PushBroker {
  const { db, cfg } = opts;
  // In-process lock per run. One engine serves a factory, so one lock orders every write to a run's clone.
  const locks = new Map<string, Promise<void>>();

  async function locked<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => held);
    locks.set(runId, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (locks.get(runId) === tail) locks.delete(runId);
    }
  }

  async function currentRun(runId: string): Promise<Run> {
    const run = await db.getRun(runId);
    if (!run) throw new Error(`run ${runId} not found`);
    return run;
  }

  function workspaceOn(run: Run, branch: string): Workspace {
    return new Workspace(run.id, cfg.targetRepo, cfg.baseBranch, branch, cfg.protectedPaths, {
      tokens: opts.githubToken ?? (async () => ""),
      dataDir: opts.dataDir,
      remote: opts.gitRemote ? opts.gitRemote(cfg.targetRepo) : undefined,
      authorEnv: cfg.gitAuthorEnv,
    });
  }

  return {
    workspace(run) {
      const t = run.ticket;
      return workspaceOn(run, issueBranch(t.number, t.title));
    },

    fenced(runId, fence, work) {
      return locked(runId, async () => {
        fence(await currentRun(runId));
        return work();
      });
    },

    revert(run, req) {
      if (!run.branch) throw new Error(`run ${run.id} has no branch to revert`);
      const branch = run.branch;
      return locked(run.id, async () => {
        // The head the run pushed, read under the push lock: the remote branch must still be here for the Revert to rewrite it.
        const expectedHead = (await currentRun(run.id)).head_sha;
        if (!expectedHead) throw new PolicyError(`run ${run.id} has no recorded head to revert from`);
        const ws = workspaceOn(run, branch);
        const target = req.states.findLast((s) => s.state === req.step)?.baseline_sha ?? run.base_sha ?? null;
        const sha = await ws.revertTarget(target);
        // Before the claim and before the sandbox stops: a commit pushed after the run's head refuses the Revert outright.
        await ws.assertRemoteHead(expectedHead);
        const token = randomUUID();
        const pending: RevertPending = {
          token,
          sha,
          expected_head: expectedHead,
          branch,
          state_seq: run.state_seq,
          move: { state: req.move.state, reason: req.move.reason, attempt: null, fields: req.move.fields as RevertPending["move"]["fields"] },
        };
        if (!(await db.claimRevert(run.id, run.state_seq, pending))) return false;
        try {
          await req.beforePush();
          await ws.pushRevert(sha, expectedHead);
        } catch (error) {
          await db.releaseRevert(run.id, token);
          throw error;
        }
        return db.finishRevert(run.id, token, revertEffect(run.id, token, branch, sha));
      });
    },

    recover(run, beforePush) {
      return locked(run.id, async () => {
        const current = await currentRun(run.id);
        const pending = current.revert_pending;
        if (!pending) return false;
        const workspace = workspaceOn(current, pending.branch);
        // A failed fetch is transient: the claim stays, and the next call tries again.
        await workspace.sync();
        try {
          await workspace.checkTarget(pending.sha);
        } catch (error) {
          // The pinned sha is refused or missing after a good fetch: no retry can push it. Drop the claim, so the run can move again.
          if (error instanceof PolicyError || error instanceof GitError) await db.releaseRevert(run.id, pending.token);
          throw error;
        }
        // Read after the sync. The push may have landed before a crash: then only the move is left to make.
        const remote = await workspace.remoteBranchSha();
        if (remote !== pending.sha && remote !== pending.expected_head) {
          // Someone else moved the branch: do not rewrite it. Release the claim before the sandbox stops; the run stays where it was.
          await db.releaseRevert(run.id, pending.token);
          throw new GitError(`${pending.branch} is at ${remote ?? "nothing"} on the remote, not at ${pending.expected_head}: the revert is dropped`);
        }
        await beforePush();
        if (remote !== pending.sha) await workspace.pushRevert(pending.sha, pending.expected_head);
        return db.finishRevert(run.id, pending.token, revertEffect(run.id, pending.token, pending.branch, pending.sha));
      });
    },
  };
}
