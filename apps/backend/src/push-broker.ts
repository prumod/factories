/**
 * The one door from a run to its GitHub branch. The broker builds the run's Workspace, resolves the
 * Revert target, names what left for GitHub (the events written with the run's change), and serializes every write to a run's
 * clone. The git work itself stays in gitops.ts.
 *
 * A Revert has a durable claim between its push and its move. claimRevert pins the target sha on the run
 * and fences the run's moves, without moving its state. The push follows. finishRevert then clears the
 * claim, makes the move and records the push in one transaction. A crash after the push and before the
 * finish leaves the claim: recover() pushes the pinned sha again and finishes. A refused push releases it.
 */
import { randomUUID } from "node:crypto";

import type { Config } from "./config.js";
import type { Db, RevertPending, Run, RunFields, RunState } from "./db.js";
import type { EventRow, NewEvent } from "./events.js";
import type { TokenSource } from "./github-app.js";
import { GitError, PolicyError, runBranch, Workspace } from "./gitops.js";

export interface PushValue {
  branch: string;
  sha: string;
}

export interface PullRequestValue {
  number: number;
  url: string;
}

/** The fact that `sha` was pushed to the run's `branch`. Record it in the transaction that stores the run's new head. */
export function pushedEvent(branch: string, sha: string): NewEvent {
  return { kind: "pushed", subject: sha, payload: { branch, sha } satisfies PushValue };
}

/** The fact that a finished Revert pushed `sha` to `branch`: one per claim, named by the claim's token. Written in the same transaction as the move. */
export function revertEvent(token: string, branch: string, sha: string): NewEvent {
  return { kind: "pushed", subject: `revert:${token}`, payload: { branch, sha } satisfies PushValue };
}

/** The fact that the factory opened (or found) the run's PR. Record it in the transaction that stores the run's `pr`. */
export function pullRequestOpenedEvent(number: number, url: string): NewEvent {
  return { kind: "pr_opened", subject: String(number), payload: { number, url } satisfies PullRequestValue };
}

/** A pushed event's payload; null for another kind or a payload of the wrong shape. */
export function pushOf(e: Pick<EventRow, "kind" | "payload">): PushValue | null {
  const { branch, sha } = e.payload;
  return e.kind === "pushed" && typeof branch === "string" && typeof sha === "string" ? { branch, sha } : null;
}

/** A pr_opened event's payload; null for another kind or a payload of the wrong shape. */
export function pullRequestOf(e: Pick<EventRow, "kind" | "payload">): PullRequestValue | null {
  const { number, url } = e.payload;
  return e.kind === "pr_opened" && typeof number === "number" && typeof url === "string" ? { number, url } : null;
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
  /**
   * Shutdown: wait until no push holds a run's lock and no step is awaiting its end, for at most `timeoutMs`. True once
   * neither is (a push that queues while it waits is waited for too); false when one is still open at the limit.
   */
  idle(timeoutMs: number): Promise<boolean>;
  /** Whether a push holds a run's lock, or a step is awaiting its end, right now. */
  holds(): boolean;
  /**
   * The step has pushed, and shutdown waits for it to record its end until `endRecorded(stepId)`. Call it inside the step's
   * fenced push, so the lock and this wait overlap: the push's lock is never released with the step's end unaccounted for.
   */
  awaitingEnd(stepId: string): void;
  /** The step's end is recorded or dropped: shutdown stops waiting for it. A step that never awaited its end is a no-op. */
  endRecorded(stepId: string): void;
}

export interface PushBrokerOptions {
  db: Db;
  cfg:
    | Pick<Config, "currentTargetRepo" | "baseBranch" | "protectedPaths" | "gitAuthorEnv">
    | (() => Pick<Config, "currentTargetRepo" | "baseBranch" | "protectedPaths" | "gitAuthorEnv">);
  /** The GitHub token source for fetch and push. Defaults to an empty token. */
  githubToken?: TokenSource;
  /** Run data root (the clones live under it). Same value as the step ctx's dataDir. */
  dataDir?: string;
  /** The git URL of a repo. Same value as the step ctx's gitRemote. */
  gitRemote?: (repo: string) => string;
}

/**
 * Shutdown: wait until no broker holds a push lock or awaits a step's end at the same moment, for at most `timeoutMs`. A
 * broker that was idle when checked can take a lock later, so the check repeats until every broker is idle together. True
 * once they are; false when one is still held at the limit.
 */
export async function idleTogether(brokers: ReadonlyArray<PushBroker>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const held = brokers.filter((broker) => broker.holds());
    if (held.length === 0) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await Promise.all(held.map((broker) => broker.idle(remaining)));
  }
}

export function createPushBroker(opts: PushBrokerOptions): PushBroker {
  const { db } = opts;
  const cfgOrFn = opts.cfg;
  const getCfg = typeof cfgOrFn === "function" ? cfgOrFn : () => cfgOrFn;
  // In-process lock per run. One engine serves a factory, so one lock orders every write to a run's clone.
  const locks = new Map<string, Promise<void>>();
  // Steps past their push whose end is not recorded yet. `recorded` settles at endRecorded.
  const ends = new Map<string, { recorded: Promise<void>; record: () => void }>();

  async function locked<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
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
    const cfg = getCfg();
    return new Workspace(run.id, cfg.currentTargetRepo, cfg.baseBranch, branch, cfg.protectedPaths, {
      tokens: opts.githubToken ?? (async () => ""),
      dataDir: opts.dataDir,
      remote: opts.gitRemote ? opts.gitRemote(cfg.currentTargetRepo) : undefined,
      authorEnv: cfg.gitAuthorEnv,
    });
  }

  return {
    async idle(timeoutMs) {
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      });
      const quiet = (async (): Promise<true> => {
        while (locks.size > 0 || ends.size > 0)
          await Promise.allSettled([...locks.values(), ...Array.from(ends.values(), (end) => end.recorded)]);
        return true;
      })();
      try {
        return await Promise.race([quiet, expired]);
      } finally {
        clearTimeout(timer);
      }
    },

    holds() {
      return locks.size > 0 || ends.size > 0;
    },

    awaitingEnd(stepId) {
      if (ends.has(stepId)) return;
      let record!: () => void;
      const recorded = new Promise<void>((resolve) => {
        record = resolve;
      });
      ends.set(stepId, { recorded, record });
    },

    endRecorded(stepId) {
      const end = ends.get(stepId);
      if (!end) return;
      ends.delete(stepId);
      end.record();
    },

    workspace(run) {
      // A run that continues an earlier run's Workspace has its branch from the start; any other run's is named for it.
      const t = run.ticket;
      return workspaceOn(run, run.branch ?? runBranch(t.number, t.title, run.id));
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
          move: { state: req.move.state, reason: req.move.reason, attempt: null, fields: req.move.fields },
        };
        if (!(await db.claimRevert(run.id, run.state_seq, pending))) return false;
        try {
          await req.beforePush();
          await ws.pushRevert(sha, expectedHead);
        } catch (error) {
          await db.releaseRevert(run.id, token);
          throw error;
        }
        return db.finishRevert(run.id, token, revertEvent(token, branch, sha));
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
          throw new GitError(
            `${pending.branch} is at ${remote ?? "nothing"} on the remote, not at ${pending.expected_head}: the revert is dropped`,
          );
        }
        await beforePush();
        if (remote !== pending.sha) await workspace.pushRevert(pending.sha, pending.expected_head);
        return db.finishRevert(run.id, pending.token, revertEvent(pending.token, pending.branch, pending.sha));
      });
    },
  };
}
