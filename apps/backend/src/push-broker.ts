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

export function pushedEvent(branch: string, sha: string): NewEvent {
  return { kind: "pushed", subject: sha, payload: { branch, sha } satisfies PushValue };
}

export function revertEvent(token: string, branch: string, sha: string): NewEvent {
  return { kind: "pushed", subject: `revert:${token}`, payload: { branch, sha } satisfies PushValue };
}

export function pullRequestOpenedEvent(number: number, url: string): NewEvent {
  return { kind: "pr_opened", subject: String(number), payload: { number, url } satisfies PullRequestValue };
}

export function pushOf(e: Pick<EventRow, "kind" | "payload">): PushValue | null {
  const { branch, sha } = e.payload;
  return e.kind === "pushed" && typeof branch === "string" && typeof sha === "string" ? { branch, sha } : null;
}

export function pullRequestOf(e: Pick<EventRow, "kind" | "payload">): PullRequestValue | null {
  const { number, url } = e.payload;
  return e.kind === "pr_opened" && typeof number === "number" && typeof url === "string" ? { number, url } : null;
}

export interface RevertRequest {
  step: string;
  states: Array<RunState>;
  move: { state: string; reason: string; fields: RunFields };
  beforePush: () => Promise<void>;
}

export interface PushBroker {
  workspace(run: Run): Workspace;
  fenced<T>(runId: string, fence: (current: Run) => void, work: () => Promise<T>): Promise<T>;
  revert(run: Run, req: RevertRequest): Promise<boolean>;
  recover(run: Run, beforePush: () => Promise<void>): Promise<boolean>;
  idle(timeoutMs: number): Promise<boolean>;
  holds(): boolean;
  awaitingEnd(stepId: string): void;
  endRecorded(stepId: string): void;
}

export interface PushBrokerOptions {
  db: Db;
  cfg: Pick<Config, "currentTargetRepo" | "baseBranch" | "protectedPaths" | "gitAuthorEnv">;
  githubToken?: TokenSource;
  dataDir?: string;
  gitRemote?: (repo: string) => string;
}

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
  const { db, cfg } = opts;
  const locks = new Map<string, Promise<void>>();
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
        const expectedHead = (await currentRun(run.id)).head_sha;
        if (!expectedHead) throw new PolicyError(`run ${run.id} has no recorded head to revert from`);
        const ws = workspaceOn(run, branch);
        const target = req.states.findLast((s) => s.state === req.step)?.baseline_sha ?? run.base_sha ?? null;
        const sha = await ws.revertTarget(target);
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
        await workspace.sync();
        try {
          await workspace.checkTarget(pending.sha);
        } catch (error) {
          if (error instanceof PolicyError || error instanceof GitError) await db.releaseRevert(run.id, pending.token);
          throw error;
        }
        const remote = await workspace.remoteBranchSha();
        if (remote !== pending.sha && remote !== pending.expected_head) {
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
