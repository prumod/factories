/**
 * What left the sandbox for GitHub, recorded in the effects table: each push of the run's branch
 * (IMPLEMENT) and the PR the factory opened (OPEN_PR). The keys make a repeat a no-op, so the
 * effect keeps the first time it happened. The dashboard's workspace lane reads them back.
 */
import type { WorkspaceEvent } from "@factory/api";

import type { Db, Effect } from "./db.js";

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
