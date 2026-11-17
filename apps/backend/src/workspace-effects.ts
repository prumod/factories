/**
 * What left the sandbox for GitHub, recorded in the effects table: each push of the run's branch
 * (IMPLEMENT) and the PR the factory opened (OPEN_PR). The keys make a repeat a no-op, so the
 * effect keeps the first time it happened. The dashboard's workspace lane reads them back.
 */
import type { Db } from "./db.js";

export const PUSH = "push";
export const PULL_REQUEST = "pull_request";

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

/** Record that the factory opened (or found) the run's PR; returns the effect's key. */
export async function recordPullRequest(db: Pick<Db, "recordEffect">, runId: string, number: number, url: string): Promise<string> {
  const key = `${runId}:pull_request:${number}`;
  await db.recordEffect(key, runId, PULL_REQUEST, { number, url } satisfies PullRequestValue);
  return key;
}
