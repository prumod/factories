/** Postgres persistence: runs, state moves, steps and the events outbox (orchestrator/db.py). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

import type { ForemanAction } from "@factory/api";
import { isTerminalState, TERMINAL_STATES } from "@factory/api/run-states";

import type { Harness, SchedulerSettings } from "./config.js";
import type { RepositoryIdentity } from "./adapters/intake.js";
import { isScheduleRef, PREFIX as SCHEDULE_PREFIX } from "./adapters/schedule.js";
import { eventId } from "./event-id.js";
import { effectAsEvent, EVENT_KINDS } from "./events.js";
import type { EffectRow, EventKind, EventRow, NewEvent } from "./events.js";
import { getLogger } from "./log.js";
import { DROP_DASHBOARD_CHAT } from "./migrations/drop-dashboard-chat.js";
import { codepointCompare } from "./paths.js";
import { MAX_REATTACHES } from "./reattach.js";
import { attachmentKind } from "./schedule.js";
import type { AttachmentKind, Grade, Phase, Schedule } from "./schedule.js";
import type { StakeCheck } from "./stakes.js";

/** Every valid lifecycle status of a step row (steps.status CHECK constraint). */
export const STEP_STATUSES = ["pending", "running", "succeeded", "failed", "interrupted"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  factory TEXT NOT NULL,
  issue_ref TEXT NOT NULL,
  ticket JSONB NOT NULL,
  state TEXT NOT NULL,
  state_seq INTEGER NOT NULL DEFAULT 0,
  state_entered_at TIMESTAMPTZ NOT NULL,
  arrival_at TIMESTAMPTZ NOT NULL,
  factory_version TEXT NOT NULL,
  fix_attempts INTEGER NOT NULL DEFAULT 0,
  plan JSONB,
  verdict JSONB,
  verdict_history JSONB NOT NULL DEFAULT '[]',
  feedback JSONB,
  branch TEXT,
  base_sha TEXT,
  head_sha TEXT,
  pr JSONB NOT NULL DEFAULT '{}',
  automation TEXT,
  waiting_since TIMESTAMPTZ,
  resume_state TEXT,
  stakes_attached_at TIMESTAMPTZ,
  stakes_scheduled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revert_pending JSONB,
  wait_snapshot_id TEXT,
  rework_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  rework_start_seq INTEGER,
  scope_handoff JSONB,
  fix_credit_scope TEXT,
  definition_format TEXT
);
CREATE TABLE IF NOT EXISTS run_states (
  id BIGSERIAL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  state TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reason TEXT,
  attempt INTEGER,
  baseline_sha TEXT
);
CREATE TABLE IF NOT EXISTS foreman_follow_ups (
  id UUID PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  author TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decision TEXT CHECK (decision IN ('applying', 'approved', 'rejected', 'failed'))
);
CREATE INDEX IF NOT EXISTS foreman_follow_ups_run ON foreman_follow_ups (run_id, created_at, id);
CREATE TABLE IF NOT EXISTS steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  state TEXT NOT NULL,
  state_seq INTEGER NOT NULL,
  try INTEGER NOT NULL,
  role TEXT,
  model TEXT,
  status TEXT NOT NULL CONSTRAINT steps_status_check CHECK (status IN (${STEP_STATUSES.map((status) => `'${status}'`).join(", ")})),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  outcome JSONB,
  error TEXT,
  sandbox_id TEXT,
  models_used JSONB NOT NULL DEFAULT '[]',
  transcripts JSONB NOT NULL DEFAULT '[]',
  evidence JSONB NOT NULL DEFAULT '[]',
  provider TEXT NOT NULL DEFAULT 'claude',
  reattaches TIMESTAMPTZ[] NOT NULL DEFAULT '{}',
  agent_commands JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(agent_commands) = 'array'),
  session_snapshot_id TEXT,
  follow_up_id UUID REFERENCES foreman_follow_ups(id),
  follow_up_repo_digest TEXT,
  session_scope TEXT,
  comment_undelivered JSONB,
  UNIQUE (run_id, state_seq, try)
);
CREATE TABLE IF NOT EXISTS effects (
  key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value JSONB,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The outbox of engine-recorded facts. The effects table above is no longer written; migrate() copies its rows here.
CREATE TABLE IF NOT EXISTS events (
  id UUID PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL CHECK (kind IN (${EVENT_KINDS.map((kind) => `'${kind}'`).join(", ")})),
  payload JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS events_pending ON events (created_at) WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS events_run ON events (run_id, created_at);
-- The incident issues the factory filed, one per run and escalation (key). state_seq is the run's after that
-- escalation: while the run is still there, it waits for the incident's fix.
CREATE TABLE IF NOT EXISTS incidents (
  key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  state_seq INTEGER NOT NULL,
  repository TEXT NOT NULL,
  number INTEGER NOT NULL,
  url TEXT NOT NULL,
  filed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE runs ADD COLUMN IF NOT EXISTS automation TEXT;
-- The Harness that wrote a step's transcript: it picks how the transcript is read.
ALTER TABLE steps ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'claude';
-- When each Orchestrator restart re-attached the step to its sandbox, oldest first.
ALTER TABLE steps ADD COLUMN IF NOT EXISTS reattaches TIMESTAMPTZ[] NOT NULL DEFAULT '{}';
-- The agent commands the step started in its sandbox, oldest first: an Orchestrator restart reads their status from these.
ALTER TABLE steps ADD COLUMN IF NOT EXISTS agent_commands JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(agent_commands) = 'array');
ALTER TABLE steps ADD COLUMN IF NOT EXISTS session_snapshot_id TEXT;
ALTER TABLE steps ADD COLUMN IF NOT EXISTS session_scope TEXT;
CREATE INDEX IF NOT EXISTS steps_session_snapshots ON steps (run_id, state_seq DESC, try DESC)
  WHERE session_snapshot_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS session_snapshot_releases (
  snapshot_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id)
);
-- The factory (definition name) a run belongs to: one process runs every definition's engine.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS factory TEXT;
CREATE INDEX IF NOT EXISTS runs_factory ON runs (factory, arrival_at);
CREATE INDEX IF NOT EXISTS runs_newest ON runs (created_at DESC, arrival_at DESC, id);
-- An issue may have several runs: reassigning it after a run ended starts a new one.
ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_issue_ref_key;
CREATE INDEX IF NOT EXISTS runs_issue_ref ON runs (issue_ref, created_at);
-- The last moment the engine was running (one row), and the stretches it was not
-- (host suspended or off, factory stopped). State timeouts do not count downtime.
CREATE TABLE IF NOT EXISTS heartbeat (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS downtime (
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL
);
-- When the run took its stakes, on first entering IMPLEMENT. Set even when it took none: later steps of the run take no more.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS stakes_attached_at TIMESTAMPTZ;
-- State to resume into on Continue (recorded when entering STOPPED or ESCALATED, cleared on Continue).
ALTER TABLE runs ADD COLUMN IF NOT EXISTS resume_state TEXT;
-- Initial base branch SHA recorded when the run creates its factory branch (Revert fallback for early steps).
ALTER TABLE runs ADD COLUMN IF NOT EXISTS base_sha TEXT;
-- Branch commit SHA at the moment the run entered this state (Revert target for reached steps).
ALTER TABLE run_states ADD COLUMN IF NOT EXISTS baseline_sha TEXT;
-- A Revert in flight: the branch reset is claimed and pinned to a sha. The run's move waits for the push (finishRevert).
ALTER TABLE runs ADD COLUMN IF NOT EXISTS revert_pending JSONB;
-- The snapshot of the sandbox a wait paused (the run's wait record): restored when the wait's answer arrives, deleted when the resumed Stage finishes or the run ends.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS wait_snapshot_id TEXT;
-- How many send-backs each Stage has taken in the run, keyed by Stage id. A move that sends the run back raises its Stage's count in the same transaction.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS rework_counts JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS rework_start_seq INTEGER;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS scope_handoff JSONB;
-- The Scope a fix attempt re-entered whose first implement entry is still unpaid (the fix credit). NULL means no credit, which is also what a run already in flight has.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS fix_credit_scope TEXT;
-- A NULL format marks a run from before the cutover. Finished 0.1 runs already stored on
-- staging or production also remain NULL and become read-only. Leave all existing rows as stored.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS definition_format TEXT;
-- One row per (factory, stake): where the stake stands in its schedule. A stake whose file is gone keeps its row.
CREATE TABLE IF NOT EXISTS stake_schedules (
  factory TEXT NOT NULL,
  stake TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'learning' CHECK (phase IN ('learning', 'review', 'relearning')),
  step_index INTEGER NOT NULL DEFAULT 0,
  gap_days DOUBLE PRECISION NOT NULL DEFAULT 0,
  ease_percent DOUBLE PRECISION NOT NULL,
  lapses INTEGER NOT NULL DEFAULT 0,
  due_at TIMESTAMPTZ NOT NULL,
  reviewed_at TIMESTAMPTZ,
  content_hash TEXT,
  PRIMARY KEY (factory, stake)
);
-- One row per stake attached to a run. The rule and check are the file's text when the run took the stake.
CREATE TABLE IF NOT EXISTS stake_attachments (
  run_id TEXT NOT NULL REFERENCES runs(id),
  stake TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('enforced', 'unaided')),
  rule TEXT NOT NULL,
  stake_check JSONB NOT NULL,
  grade TEXT CHECK (grade IN ('again', 'hard', 'good', 'easy')),
  violation_count INTEGER,
  cited_lines JSONB,
  reason TEXT,
  attached_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (run_id, stake)
);
ALTER TABLE stake_attachments ADD COLUMN IF NOT EXISTS cited_lines JSONB;
-- When the run moved the schedules of the stakes it carried: once, when its PR finished.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS stakes_scheduled_at TIMESTAMPTZ;
-- When a run last moved the stake's schedule. A run that took the stake before then does not move it again.
ALTER TABLE stake_schedules ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
-- Hash of the stake's rule text and check: changing either restarts a stuck stake at learning.
ALTER TABLE stake_schedules ADD COLUMN IF NOT EXISTS content_hash TEXT;
-- A run's thread (0..1): the run's conversation with the operator. Its milestones are read from run_states and the run's PR, never stored.
CREATE UNIQUE INDEX IF NOT EXISTS runs_id_factory ON runs (id, factory);
CREATE TABLE IF NOT EXISTS run_threads (
  id TEXT PRIMARY KEY,
  factory TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (run_id, factory) REFERENCES runs (id, factory)
);
CREATE INDEX IF NOT EXISTS run_threads_factory ON run_threads (factory, created_at DESC);
ALTER TABLE steps ADD COLUMN IF NOT EXISTS follow_up_id UUID REFERENCES foreman_follow_ups(id);
ALTER TABLE steps ADD COLUMN IF NOT EXISTS follow_up_repo_digest TEXT;
ALTER TABLE steps ADD COLUMN IF NOT EXISTS comment_undelivered JSONB;
CREATE INDEX IF NOT EXISTS steps_follow_up ON steps (follow_up_id, state_seq DESC, try DESC)
  WHERE follow_up_id IS NOT NULL;
-- The registry: the Code host connections, the repositories registered on them, and the drafts of a connect flow in progress.
CREATE TABLE IF NOT EXISTS code_host_connections (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  installation_id BIGINT NOT NULL,
  account_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (kind, installation_id)
);
-- The repository a factory's definition named, by GitHub's id: a name can later belong to another repository.
CREATE TABLE IF NOT EXISTS factory_targets (
  factory TEXT NOT NULL,
  repo TEXT NOT NULL,
  repo_id BIGINT NOT NULL,
  PRIMARY KEY (factory, repo)
);
CREATE TABLE IF NOT EXISTS registrations (
  id SERIAL PRIMARY KEY,
  repo TEXT NOT NULL,
  connection_id INTEGER NOT NULL REFERENCES code_host_connections (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  repo_id BIGINT
);
-- GitHub repository names ignore letter case.
CREATE UNIQUE INDEX IF NOT EXISTS registrations_repo ON registrations (lower(repo));
-- GitHub keeps a repository's id when it renames the repository; the registry poller fills it in for older rows.
ALTER TABLE registrations ADD COLUMN IF NOT EXISTS repo_id BIGINT;
CREATE UNIQUE INDEX IF NOT EXISTS registrations_repo_id ON registrations (repo_id);
CREATE TABLE IF NOT EXISTS connection_drafts (
  id TEXT PRIMARY KEY,
  owner_login TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
-- Dashboard access requests: non-owner GitHub users who signed in, one row per login (case-insensitive).
CREATE TABLE IF NOT EXISTS access_requests (
  id SERIAL PRIMARY KEY,
  login TEXT NOT NULL,
  name TEXT NOT NULL,
  avatar_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS access_requests_login ON access_requests (lower(login));
-- The events kinds follow EVENT_KINDS: a database created with fewer kinds gets the current list.
ALTER TABLE events DROP CONSTRAINT IF EXISTS events_kind_check;
ALTER TABLE events ADD CONSTRAINT events_kind_check CHECK (kind IN (${EVENT_KINDS.map((kind) => `'${kind}'`).join(", ")}));
-- Enforce the allowed step statuses on databases created before steps_status_check existed.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'steps_status_check' AND conrelid = 'steps'::regclass
  ) THEN
    ALTER TABLE steps ADD CONSTRAINT steps_status_check CHECK (status IN (${STEP_STATUSES.map((status) => `'${status}'`).join(", ")}));
  END IF;
END $$;
`;

export const RUN_JSON: ReadonlyArray<string> = [
  "ticket",
  "plan",
  "verdict",
  "verdict_history",
  "feedback",
  "pr",
  "rework_counts",
  "scope_handoff",
];
export const STEP_JSON: ReadonlyArray<string> = ["outcome", "models_used", "transcripts", "evidence"];
const MIGRATE_LOCK = 4242;
const log = getLogger("factory.db");
/** installation_id is a BIGINT, which the driver would return as text. */
const CONNECTION_COLUMNS = "id, kind, installation_id::float8 AS installation_id, account_name, created_at";
/** repo_id is a BIGINT too. */
const REGISTRATION_COLUMNS = "id, repo, repo_id::float8 AS repo_id, connection_id, created_at";

type Dict = Record<string, any>;

// Rows keep the database column names (snake_case), as db.py returns them. TIMESTAMPTZ
// columns come back as Date, JSONB columns parsed.
export interface Run {
  id: string;
  /** The definition's `name` (factory.yaml): which factory's engine owns the run. */
  factory: string;
  issue_ref: string;
  ticket: Dict;
  state: string;
  state_seq: number;
  state_entered_at: Date;
  arrival_at: Date;
  factory_version: string;
  definition_format: string | null;
  fix_attempts: number;
  rework_counts?: Record<string, number>;
  /** The state sequence of the latest 0.1 Rewind or Rerun. */
  rework_start_seq?: number | null;
  /** A nested Scope has ended and its enclosing Scope is ready to route on its output. */
  scope_handoff?: { stage: string; outputs: unknown } | null;
  /** The Scope a fix attempt re-entered, while its first implement entry is still unpaid; null when no credit is held. */
  fix_credit_scope?: string | null;
  plan: Dict | null;
  verdict: Dict | null;
  verdict_history: Array<Dict> | null;
  feedback: Dict | null;
  branch: string | null;
  base_sha?: string | null;
  head_sha: string | null;
  pr: Dict | null;
  automation: string | null;
  waiting_since: Date | null;
  resume_state: string | null;
  /** A Revert claimed but not yet pushed or finished. Set while the branch reset is pending; cleared by finishRevert or releaseRevert. */
  revert_pending?: RevertPending | null;
  /** The snapshot of the sandbox the run's wait paused; null when no wait holds one. */
  wait_snapshot_id?: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Cursor for paging runs in `ORDER BY created_at DESC, arrival_at DESC, id` order. */
export interface RunCursor {
  /** Microsecond-precision UTC ISO timestamp of `created_at`. */
  createdAt: string;
  /** Microsecond-precision UTC ISO timestamp of `arrival_at`. */
  arrivalAt: string;
  id: string;
}

/** Server-side state class predicate, derived from `stateClass` in run-views.ts. */
export type RunStateFilter =
  | { kind: "exact"; state: string }
  | { kind: "running"; exactStates: ReadonlyArray<string>; pattern: string }
  | { kind: "waiting"; excludedStates: ReadonlyArray<string>; excludedPattern: string };

/** Projected columns of `runs` needed for a `RunSummary` and its paging cursor. */
export type RunSummaryRow = Pick<
  Run,
  | "id"
  | "factory"
  | "issue_ref"
  | "state"
  | "state_seq"
  | "state_entered_at"
  | "created_at"
  | "fix_attempts"
  | "ticket"
  | "pr"
> & {
  created_at_cursor: string;
  arrival_at_cursor: string;
};

export interface RunPageQuery {
  factory?: string;
  stateFilter?: RunStateFilter;
  cursor?: RunCursor;
  limit: number;
  /** When polling with older pages loaded, also return runs updated since this ISO timestamp (with overlap margin) down to `refreshUntil`. */
  updatedSince?: string;
  /** Inclusive lower cursor bound for `updatedSince` refresh; omit when the client already loaded through the oldest run. */
  refreshUntil?: RunCursor;
}

export interface RunPage {
  runs: Array<RunSummaryRow>;
  nextCursor: RunCursor | null;
  hasAnyRuns: boolean;
  /** Runs updated since `updatedSince` within the loaded range, excluding rows already in `runs`. */
  updatedRuns?: Array<RunSummaryRow>;
  /** Postgres statement timestamp (`now()`) when this page was read, microsecond UTC ISO 8601. */
  syncedAt?: string;
}

/** The Revert claim: which sha the branch will be reset to, and the move that completes it. */
export interface RevertPending {
  /** Unique per claim. Names the event that records the push. */
  token: string;
  sha: string;
  /** The run's head_sha when the claim was taken: the push goes through only while the remote branch is still here. */
  expected_head: string;
  branch: string;
  /** The state_seq the claim was taken at; the claim fences moves from that state. */
  state_seq: number;
  /** The move that runs after the push: the state, the reason, the attempt and the fields. */
  move: { state: string; reason: string | null; attempt: number | null; fields: Dict };
}

export interface FollowUp {
  id: string;
  run_id: string;
  author: string;
  text: string;
  created_at: Date;
  decision: "applying" | "approved" | "rejected" | "failed" | null;
}

export const MAX_FOLLOW_UP_ATTEMPTS = 3;

export interface FollowUpTurn extends FollowUp {
  failure_count: number;
  step: {
    id: string;
    state_seq: number;
    try: number;
    status: StepStatus;
    finished_at: string | null;
    outcome: { reply: string; action?: ForemanAction } | null;
  } | null;
}

export interface Step {
  id: string;
  run_id: string;
  state: string;
  state_seq: number;
  try: number;
  role: string | null;
  model: string | null;
  provider: Harness;
  status: StepStatus;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  outcome: Dict | null;
  error: string | null;
  sandbox_id: string | null;
  /** The stored Harness session this inline Stage hands back to its Scope. */
  follow_up_id?: string | null;
  follow_up_repo_digest?: string | null;
  /** The comment this Stage's `comment` names that the Code host refused for good, kept apart from the Worker's result. Null when delivered or none. */
  comment_undelivered?: CommentUndelivered | null;
  session_snapshot_id?: string | null;
  session_scope?: string | null;
  models_used: Array<string> | null;
  transcripts: Array<string> | null;
  evidence: Array<string> | null;
  /** When each Orchestrator restart re-attached the step to its sandbox, oldest first. */
  reattaches: Array<Date>;
  /** The agent commands the step started in its sandbox, oldest first. */
  agent_commands: Array<AgentCommand>;
}

/** A Stage's comment the Code host refused for good: the output `comment` names and the redacted reason. */
export interface CommentUndelivered {
  output: string;
  reason: string;
}

/**
 * One agent command a step started in its sandbox (a background command, sandbox-runner.ts). It is recorded with no id
 * before the command starts, and its id is set once the server returns it: an entry with no id is a start whose outcome is
 * unknown. `turn` counts the agent calls of the step from 1; `relaunch` is 0 for a turn's launch and n for the step's nth relaunch of a dead agent.
 */
export interface AgentCommand {
  id: string | null;
  turn: number;
  relaunch: number;
}

/** A step with the run it belongs to: the dashboard's "recent tries" of an agent. */
export interface StepOfRun extends Step {
  issue_ref: string;
  ticket: Dict;
}

export interface RunState {
  state: string;
  at: Date;
  reason: string | null;
  attempt: number | null;
  baseline_sha?: string | null;
}

interface RunHistory {
  states: Map<string, Array<RunState>>;
  events: Map<string, Array<EventRow>>;
  steps: Map<string, Array<Step>>;
}

function groupByRun<Row extends { run_id: string }>(rows: Array<Row>): Map<string, Array<Row>> {
  const groups = new Map<string, Array<Row>>();
  for (const row of rows) {
    const group = groups.get(row.run_id);
    if (group) group.push(row);
    else groups.set(row.run_id, [row]);
  }
  return groups;
}

/** One stake ready to attach: `rule` and `check` are already redacted for storage; `content_hash` is from the raw file. */
export interface AttachableStake {
  name: string;
  rule: string;
  check: StakeCheck;
  content_hash: string;
}

/** One stake attached to one run. `rule` and `stake_check` do not follow later edits of the stake file. */
export interface StakeAttachment {
  run_id: string;
  stake: string;
  kind: AttachmentKind;
  rule: string;
  stake_check: StakeCheck;
  grade: Grade | null;
  violation_count: number | null;
  cited_lines: Array<CitedLine> | null;
  reason: string | null;
  attached_at: Date;
}

/** One line of the run's head commit that breaks a rule. */
export interface CitedLine {
  path: string;
  line: number;
}

/** The grader's result for one unaided attachment. */
export interface StakeGrade {
  stake: string;
  grade: Grade;
  violation_count: number;
  cited_lines: Array<CitedLine>;
  reason: string;
}

/** One row of `stake_schedules`: where a stake stands in its schedule (active or deleted). */
export interface StakeScheduleRow extends Schedule {
  factory: string;
  stake: string;
  reviewed_at: Date | null;
  content_hash: string | null;
}

/** One graded unaided attachment of a factory, with the run that produced it (newest first). */
export interface StakeGradeEntry {
  run_id: string;
  stake: string;
  issue_ref: string;
  ticket: Dict;
  grade: Grade;
  violation_count: number;
  cited_lines: Array<CitedLine>;
  reason: string;
  attached_at: Date;
}

/** Columns update_run may set (db.py takes them as keyword arguments). */
export type RunFields = Partial<Omit<Run, "id" | "factory" | "created_at" | "updated_at" | "definition_format">>;

/** A run to insert: its id, factory, ticket snapshot, factory version and automation. */
export interface NewRun {
  runId: string;
  factory: string;
  ticket: Dict;
  version: string;
  automation: string | null;
  /** The branch of an earlier run that this run continues (its Workspace); absent or null: the run names a branch of its own when it first pushes. */
  branch?: string | null;
}
export type StepFields = Partial<Omit<Step, "id" | "run_id" | "reattaches" | "agent_commands">>;

/** How a claimed step ended: what it produced, or why it failed or was interrupted, and when. */
export type StepEnd =
  | {
      status: "succeeded";
      outcome: Dict;
      finished_at: Date;
      session_snapshot_id?: string;
      session_scope?: string | null;
    }
  | { status: "failed"; error: string; finished_at: Date; outcome?: Dict }
  | { status: "interrupted"; error: string; finished_at: Date };

/** A run's thread, with the run it is bound to. */
export interface RunThread {
  id: string;
  created_at: Date;
  run: Run;
}

/** One GitHub account that has allowed the factory's App to see its repositories. */
export interface CodeHostConnection {
  id: number;
  /** The Code host: "github". */
  kind: string;
  installation_id: number;
  /** The account's name; null when GitHub could not tell it. */
  account_name: string | null;
  created_at: Date;
}

export type { RepositoryIdentity };

/** A repository the owner registered, on the connection that holds it. */
export interface Registration {
  id: number;
  /** The repository's name when last seen. A rename changes it; `repo_id` does not. */
  repo: string;
  /** GitHub's id of the repository; null for a registration older than the id, until the registry poller fills it in. */
  repo_id: number | null;
  connection_id: number;
  created_at: Date;
}

/** The state of a connect flow while the owner is on GitHub; only `id` leaves the factory. */
export interface ConnectionDraft {
  id: string;
  owner_login: string;
  expires_at: Date;
}

export type AccessStatus = "pending" | "approved" | "denied";

/** A non-owner GitHub user's request to use the dashboard. */
export interface AccessRequestRow {
  id: number;
  login: string;
  name: string;
  avatar_url: string;
  status: AccessStatus;
  requested_at: Date;
  decided_at: Date | null;
}

export type DecideAccessOutcome =
  | { kind: "decided"; request: AccessRequestRow }
  | { kind: "not_found" }
  | { kind: "already_decided"; request: AccessRequestRow };

/** Every database operation the engine and the step handlers use; one method per db.py function. */
/** An incident issue filed for a run's escalation (`key`), and the state_seq that escalation gave the run. */
export interface Incident {
  key: string;
  run_id: string;
  state_seq: number;
  repository: string;
  number: number;
  url: string;
}

export interface Db {
  /** Run one statement ($1, $2... placeholders); its rows, or [] when it returns none. */
  q<T = Dict>(sql: string, ...args: Array<unknown>): Promise<Array<T>>;
  one<T = Dict>(sql: string, ...args: Array<unknown>): Promise<T | null>;
  migrate(): Promise<void>;
  /** The threads of `factory`, newest first. */
  runThreads(factory: string): Promise<Array<RunThread>>;
  /** One thread of `factory`; null when it has no such thread. */
  runThread(factory: string, threadId: string): Promise<RunThread | null>;
  /** A thread by its id alone, whichever factory holds it; null when there is none. */
  /** The thread bound to a run of `factory`, if any. */
  runThreadOfRun(factory: string, runId: string): Promise<RunThread | null>;
  /** The run's thread, created under `id` when it has none; null when `factory` has no such run. */
  getOrCreateRunThread(factory: string, runId: string, id: string): Promise<RunThread | null>;
  /** The ids of `factory`'s runs now in one of `states` that have no thread, oldest first. */
  runsWithoutThread(factory: string, states: ReadonlyArray<string>): Promise<Array<string>>;
  /**
   * Insert a RECEIVED run of `factory` for a ticket. With `after` (the id of the issue's latest run, or null for
   * none) the run is created only if that is still the issue's latest run; null when another run came first.
   */
  createRun(
    runId: string,
    factory: string,
    ticket: Dict,
    version: string,
    automation: string | null,
    after?: string | null,
    branch?: string | null,
    approvalId?: string,
  ): Promise<Run | null>;
  /**
   * Cancel a run and insert its replacement in one transaction, so the run is never cancelled without it. With
   * `fromSeq` the cancel applies only if the run is still at that state_seq; null, with nothing written, when it is not.
   * Throws, with nothing written, when the replacement cannot be inserted.
   */
  createQuestionRun(run: NewRun, turn: Pick<FollowUp, "id" | "author" | "text">): Promise<Run>;
  replaceRun(runId: string, fromSeq: number, reason: string, fields: RunFields, next: NewRun): Promise<Run | null>;
  getRun(runId: string): Promise<Run | null>;
  /**
   * The ref's latest run. With `factory`, a schedule ref answers for that factory only (see scopeOf); any other ref, and
   * no factory, answers across the database.
   */
  runForIssue(ref: string, factory?: string): Promise<Run | null>;
  /** The factory's runs that are not over, oldest first. */
  openRuns(factory: string): Promise<Array<Run>>;
  /** Every run of every factory, newest first. */
  listRuns(factory?: string, limit?: number): Promise<Array<Run>>;
  /** One cursor-paged, optionally filtered page of projected runs for the dashboard's Runs list. */
  listRunPage(query: RunPageQuery): Promise<RunPage>;
  /** Ordered histories for the requested runs. */
  runHistory(runIds: Array<string>): Promise<RunHistory>;
  /** Update the run's fields and record `events` for them, in one transaction: both land or neither does. */
  updateRun(runId: string, fields: RunFields, events?: Array<NewEvent>): Promise<void>;
  /** Clear the finished wait's snapshot and reply while the run is still in the same Stage visit. */
  clearWait(runId: string, stateSeq: number, snapshot: string | null): Promise<boolean>;
  /**
   * Move a run to a new state. With `fromSeq` the move applies only if the run is still at that
   * state_seq (no other move came first); false when it is not, with nothing changed. `events` are recorded in the
   * move's transaction, only when the move applies. With `rework`, the move also adds one send-back to that Stage's count.
   */
  move(
    runId: string,
    state: string,
    reason?: string | null,
    attempt?: number | null,
    fields?: RunFields,
    fromSeq?: number,
    events?: Array<NewEvent>,
    rework?: string | null,
  ): Promise<boolean>;
  /** How many send-backs the run has sent to `stage`: the counts `move` raises with `rework`. Zero when there are none. */
  reworkCount(runId: string, stage: string): Promise<number>;
  /**
   * Claim a Revert: pin `pending` on the run when it is still at `fromSeq` and no claim is pending. The run's state
   * does not move. False, with nothing written, when either check fails. While a claim is pending, move() refuses.
   */
  claimRevert(runId: string, fromSeq: number, pending: RevertPending): Promise<boolean>;
  /**
   * Finish the claim `token`: clear it, make its move with `head_sha` set to the claimed sha, and record `event`, all in
   * one transaction. False, with nothing written, when `token` is not the pending claim.
   */
  finishRevert(runId: string, token: string, event: NewEvent): Promise<boolean>;
  /** Drop the claim `token` after its push was refused. The run's state and head do not change. */
  releaseRevert(runId: string, token: string): Promise<void>;
  /** The factory's runs with a Revert claim pending, oldest first. */
  pendingReverts(factory: string): Promise<Array<Run>>;
  states(runId: string): Promise<Array<RunState>>;
  pendingFollowUpRuns(factory: string): Promise<Array<Run>>;
  followUps(runId: string): Promise<Array<FollowUpTurn>>;
  addFollowUp(runId: string, id: string, author: string, text: string): Promise<void>;
  getFollowUp(id: string): Promise<FollowUp | null>;
  claimFollowUpDecision(turn: FollowUpTurn, decision: "applying" | "rejected"): Promise<boolean>;
  finishFollowUpDecision(id: string, result: "approved" | "failed"): Promise<void>;
  recoverFollowUpDecisions(factory: string): Promise<void>;
  workflowStep(runId: string, stateSeq: number): Promise<Step | null>;
  currentStep(run: Pick<Run, "id" | "state_seq">): Promise<Step | null>;
  /**
   * The step of one try of the run's current state, created `pending`. Only while the run is still at the state and
   * state_seq `run` names and no Revert is pending: otherwise null, with nothing written. A step that already exists
   * for that try is returned as it is.
   */
  createStep(
    run: Pick<Run, "id" | "state" | "state_seq">,
    role: string | null,
    model: string | null,
    tryNo: number,
    provider: Harness,
    followUpId?: string,
  ): Promise<Step | null>;
  getStep(stepId: string): Promise<Step | null>;
  /** Update fields of a `running` step. False, with nothing changed, when the step is not running. */
  updateStep(stepId: string, fields: StepFields): Promise<boolean>;
  /**
   * Record that the Stage's comment was refused for good (`undelivered`), or, with null, that it was delivered after all.
   * Fenced as recordAgentCommands is: false, with nothing changed, unless the Step is running or succeeded and its run is
   * still in the visit it ran in (same state_seq) with no Revert pending, so a Move or Rewind keeps the history it made.
   */
  recordCommentDelivery(seen: Step, undelivered: CommentUndelivered | null): Promise<boolean>;
  /** Interrupt a step that is `running` or `pending`. False, with nothing changed, when it has already ended. */
  interruptStep(stepId: string, error: string): Promise<boolean>;
  /** Record how a claimed step ended. Only a `running` step takes it: false, with nothing changed, when the step has already ended. */
  completeStep(stepId: string, end: StepEnd): Promise<boolean>;
  pendingSessionSnapshotReleases(factory: string): Promise<Array<string>>;
  recordSessionSnapshotRelease(snapshotId: string): Promise<void>;
  /**
   * Record that an Orchestrator restart re-attached the step at `at`. Fenced on the step as the decision saw it `seen`:
   * false, with nothing changed, unless the step still runs on its sandbox at the same state, state_seq and re-attach
   * count, and its run is still at that state and state_seq with no Revert pending.
   */
  recordReattach(seen: Step, at: Date): Promise<boolean>;
  /**
   * Replace the step's agent commands. Fenced as recordReattach is: false, with nothing changed, unless the step still runs
   * at the state and state_seq `seen` has, and its run is still there with no Revert pending.
   */
  recordAgentCommands(seen: Step, commands: Array<AgentCommand>): Promise<boolean>;
  claimStep(stepId: string): Promise<boolean>;
  stepsForRun(runId: string): Promise<Array<Step>>;
  /** The factory's steps that are running. */
  runningSteps(factory: string): Promise<Array<Step>>;
  /** The factory's latest steps whose role is one of `roles` and whose state is one of `states`, newest first, with their run's issue. */
  recentSteps(factory: string, roles: Array<string>, states: Array<string>, limit: number): Promise<Array<StepOfRun>>;
  /** The run's events, oldest first. */
  eventsForRun(runId: string, kind?: EventKind | null): Promise<Array<EventRow>>;
  /** The factory's events not yet delivered, oldest first. */
  pendingEvents(factory: string, limit: number): Promise<Array<EventRow>>;
  /** Set delivered_at on a pending event. */
  markEventDelivered(id: string, at: Date): Promise<void>;
  /** Count a failed delivery of a pending event and keep its error. */
  markEventFailed(id: string, error: string): Promise<void>;
  /** Record an incident issue the tracker filed; recording the key again changes nothing. */
  recordIncident(incident: Incident): Promise<void>;
  /**
   * The factory's incidents whose run is still ESCALATED at the state_seq it escalated to and is still its ref's latest
   * run (see scopeOf): they wait for a fix. A run that a newer run of its issue replaced (a retry, a new run) waits no more.
   */
  awaitingIncidents(factory: string): Promise<Array<Incident>>;
  /**
   * The first call for a run starts a schedule for each new stake, restarts any stuck stake whose rule or check
   * changed at learning, skips stakes that are stuck, and attaches every remaining stake that is due at `at`:
   * enforced while learning or relearning, unaided in review. Later calls for the run change nothing.
   * Returns the run's attachments.
   */
  attachStakes(
    run: Pick<Run, "id" | "factory">,
    stakes: Array<AttachableStake>,
    scheduler: Pick<SchedulerSettings, "starting_ease_percent" | "stuck_threshold_lapses">,
    at: Date,
  ): Promise<Array<StakeAttachment>>;
  /** The run's attachments, by stake name. */
  attachmentsForRun(runId: string): Promise<Array<StakeAttachment>>;
  /** Every stored schedule row for a factory (including stakes whose file was deleted), by stake name. */
  stakeSchedules(factory: string): Promise<Array<StakeScheduleRow>>;
  /** Graded unaided attachments of a factory (including deleted stakes), newest first. */
  stakeGradeHistory(factory: string): Promise<Array<StakeGradeEntry>>;
  /** Store the grades on the run's attachments, if the run is still in this GRADE state. False when it has moved on, and nothing is stored. */
  recordGrades(run: Pick<Run, "id" | "state_seq">, grades: Array<StakeGrade>): Promise<boolean>;
  /**
   * Move the schedule of each stake the run carries to `next(schedule, attachment)`, at `at`, if the run is still in
   * this OPEN_PR state. A run moves schedules once: later calls change nothing. A stake whose schedule another run
   * moved after this run took it keeps its schedule. False when the run has moved on, and nothing changes.
   */
  scheduleStakes(
    run: Pick<Run, "id" | "state_seq">,
    at: Date,
    next: (schedule: Schedule, attachment: StakeAttachment) => Schedule,
  ): Promise<boolean>;
  /** The engine is running at `at`. A gap of more than `gapS` seconds since the last heartbeat is stored as downtime. */
  heartbeat(at: Date, gapS: number): Promise<void>;
  /** Seconds of stored downtime between `from` and `to`. */
  downtimeS(from: Date, to: Date): Promise<number>;
  /** Every Code host connection, oldest first. */
  codeHostConnections(): Promise<Array<CodeHostConnection>>;
  /** Store a connection. An installation already stored keeps its row, which is returned unchanged. */
  addCodeHostConnection(
    connection: Pick<CodeHostConnection, "kind" | "installation_id" | "account_name">,
  ): Promise<CodeHostConnection>;
  /**
   * The id GitHub gave the repository that the name `repo` in the factory's definition meant when the factory
   * first read it, or null before then. The name can later belong to another repository; the id cannot.
   */
  targetRepoId(factory: string, repo: string): Promise<number | null>;
  /** Remember that `repo`, in the definition of `factory`, is the repository with id `repoId`. Keeps an earlier answer. */
  pinTargetRepo(factory: string, repo: string, repoId: number): Promise<void>;
  /** The repository names that the refs of GitHub runs without a repository id begin with. */
  unclaimedRepoNames(): Promise<Array<string>>;
  /** Record that the GitHub runs without a repository id whose ref names `name` belong to repository `repoId`. */
  claimRuns(name: string, repoId: number): Promise<void>;
  /** Bring the runs that carry the id of `repo` up to its current name, in `issue_ref` and in the ticket. */
  followRepoRename(repo: RepositoryIdentity): Promise<void>;
  /** Every registration, oldest first. */
  registrations(): Promise<Array<Registration>>;
  /** Register `repo` on a stored connection; null when the repository is already registered, under any name or letter case. */
  addRegistration(repo: RepositoryIdentity, connectionId: number): Promise<Registration | null>;
  /** Record the name and id GitHub gives registration `id` now. */
  updateRegistration(id: number, repo: RepositoryIdentity): Promise<void>;
  addConnectionDraft(draft: ConnectionDraft): Promise<void>;
  /** The draft, unless it is unknown or has expired at `at`. */
  connectionDraft(id: string, at: Date): Promise<ConnectionDraft | null>;
  deleteConnectionDraft(id: string): Promise<void>;
  /** Every access request, oldest first. */
  accessRequests(): Promise<Array<AccessRequestRow>>;
  /** One access request by GitHub login (case-insensitive), or null. */
  accessRequest(login: string): Promise<AccessRequestRow | null>;
  /** Record a pending access request if none exists for `login` (case-insensitive); returns the stored row. */
  recordAccessRequest(
    user: Pick<AccessRequestRow, "login" | "name" | "avatar_url">,
    at?: Date,
  ): Promise<AccessRequestRow>;
  /** Approve or deny a pending request once. */
  decideAccessRequest(login: string, decision: "approved" | "denied", at?: Date): Promise<DecideAccessOutcome>;
}

/** The access-requests part of the store. */
export type AccessStore = Pick<Db, "accessRequests" | "accessRequest" | "recordAccessRequest" | "decideAccessRequest">;

/** The registry's part of the store. */
export type RegistryStore = Pick<
  Db,
  | "codeHostConnections"
  | "addCodeHostConnection"
  | "registrations"
  | "addRegistration"
  | "updateRegistration"
  | "addConnectionDraft"
  | "connectionDraft"
  | "deleteConnectionDraft"
>;

/** FACTORY_DATABASE_URL when set; otherwise the compose database with the generated password. */
export function connectArgs(env: NodeJS.ProcessEnv = process.env): pg.PoolConfig {
  const url = env.FACTORY_DATABASE_URL;
  if (url) return { connectionString: url };
  const secretsDir = env.FACTORY_SECRETS_DIR ?? "/run/factory-secrets";
  const password = readFileSync(join(secretsDir, "postgres-password"), "utf8").trim();
  return { host: "postgres", port: 5432, database: "factory", user: "postgres", password };
}

export function now(): Date {
  return new Date();
}

/** Seconds the factory was running from `from` to `at`: wall time minus the stored downtime (heartbeat gaps) between them. */
export async function runningSinceS(
  downtimeS: (from: Date, to: Date) => Promise<number>,
  from: Date,
  at: Date = now(),
): Promise<number> {
  return (at.getTime() - from.getTime()) / 1000 - (await downtimeS(from, at));
}

/** A JSONB parameter (psycopg's Jsonb). Always JSON text, so null is the JSON value null and arrays stay JSON arrays. */
export function j(v: unknown): string {
  return JSON.stringify(v ?? null);
}

/** json.dumps(v, default=str): Dates become strings. */
export function dumps(v: unknown): string {
  return JSON.stringify(v);
}

interface Queryable {
  query(text: string, values?: Array<unknown>): Promise<pg.QueryResult>;
}

/**
 * The factory a ref's runs are unique within, or null when they are unique across the database. A schedule ref names an
 * automation, which two factories can share, so each factory keeps its own run for a firing. An issue ref is shared by every
 * factory that works it (one branch), so a second factory must not start a run for it.
 */
function scopeOf(ref: string, factory: string | undefined): string | null {
  return factory !== undefined && isScheduleRef(ref) ? factory : null;
}

/**
 * The Postgres store. Every statement autocommits on a pooled connection (db.py's autocommit
 * connection per thread); move() checks out one connection for its transaction, and
 * migrate() holds one connection for the session-level advisory lock.
 */
export class PgDb implements Db {
  readonly pool: pg.Pool;

  constructor(config: pg.PoolConfig = connectArgs()) {
    this.pool = new pg.Pool(config);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async exec<T>(c: Queryable, sql: string, args: Array<unknown>): Promise<Array<T>> {
    const r = await c.query(sql, args.length ? args : undefined);
    // A multi-statement simple query returns one result per statement.
    if (Array.isArray(r)) return [];
    return r.fields?.length ? (r.rows as Array<T>) : [];
  }

  q<T = Dict>(sql: string, ...args: Array<unknown>): Promise<Array<T>> {
    return this.exec<T>(this.pool, sql, args);
  }

  async one<T = Dict>(sql: string, ...args: Array<unknown>): Promise<T | null> {
    const rows = await this.q<T>(sql, ...args);
    return rows[0] ?? null;
  }

  async migrate(): Promise<void> {
    const c = await this.pool.connect();
    try {
      await c.query(`SELECT pg_advisory_lock(${MIGRATE_LOCK})`);
      try {
        await c.query(SCHEMA);
        await c.query(DROP_DASHBOARD_CHAT);
        const migrated = await c.query(
          `UPDATE runs SET state = 'DONE', state_entered_at = updated_at
           WHERE state = 'OPEN_PR' AND COALESCE(pr->>'done', 'false') = 'true'`,
        );
        if (migrated.rowCount) log.info(`migrated ${migrated.rowCount} finished OPEN_PR run(s) to DONE`);
        await this.copyEffectsToEvents(c);
      } finally {
        await c.query(`SELECT pg_advisory_unlock(${MIGRATE_LOCK})`);
      }
    } finally {
      c.release();
    }
  }

  /**
   * Copy the push, pull_request and notification rows of the effects table into events, as delivered (nothing is sent
   * again). One INSERT ... SELECT with the deterministic id, so a repeated migrate adds nothing. The ids are computed
   * here: Postgres has no UUID v5 without an extension. The effects rows stay. A row of a run that no longer exists
   * has no event: events.run_id is a foreign key.
   */
  private async copyEffectsToEvents(c: Queryable): Promise<void> {
    const effects = await this.exec<EffectRow>(
      c,
      "SELECT key, run_id, kind, value, at FROM effects WHERE kind IN ('push', 'pull_request', 'notification')",
      [],
    );
    const copies = effects.flatMap((effect) => {
      const event = effectAsEvent(effect);
      return event
        ? [
            {
              id: event.id,
              run_id: effect.run_id,
              kind: event.kind,
              payload: event.payload,
              at: effect.at.toISOString(),
            },
          ]
        : [];
    });
    if (copies.length === 0) return;
    await c.query(
      `INSERT INTO events (id, run_id, kind, payload, created_at, delivered_at)
       SELECT m.id, m.run_id, m.kind, m.payload, m.at, m.at
       FROM jsonb_to_recordset($1::jsonb) AS m(id uuid, run_id text, kind text, payload jsonb, at timestamptz)
       WHERE EXISTS (SELECT 1 FROM runs WHERE runs.id = m.run_id)
       ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(copies)],
    );
  }

  // ---- runs ----

  async createRun(
    runId: string,
    factory: string,
    ticket: Dict,
    version: string,
    automation: string | null,
    after?: string | null,
    branch?: string | null,
    approvalId?: string,
  ): Promise<Run | null> {
    const created = await this.inTx(async (connection) => {
      if (!(await this.insertRunOn(connection, { runId, factory, ticket, version, automation, branch }, after))) {
        return false;
      }
      // A Restart of a terminal run inserts its replacement without moving the original.
      if (approvalId !== undefined) {
        await connection.query(
          "UPDATE foreman_follow_ups SET decision = 'approved' WHERE id = $1 AND run_id = $2 AND decision = 'applying'",
          [approvalId, after],
        );
      }
      return true;
    });
    return created ? this.getRun(runId) : null;
  }

  async createQuestionRun(run: NewRun, turn: Pick<FollowUp, "id" | "author" | "text">): Promise<Run> {
    return this.inTx(async (c) => {
      await this.insertRunOn(c, run);
      await c.query("INSERT INTO run_threads (id, factory, run_id) VALUES ($1, $2, $3)", [
        turn.id,
        run.factory,
        run.runId,
      ]);
      await c.query("INSERT INTO foreman_follow_ups (id, run_id, author, text) VALUES ($1, $2, $3, $4)", [
        turn.id,
        run.runId,
        turn.author,
        turn.text,
      ]);
      return (await this.exec<Run>(c, "SELECT * FROM runs WHERE id = $1", [run.runId]))[0]!;
    });
  }

  async replaceRun(
    runId: string,
    fromSeq: number,
    reason: string,
    fields: RunFields,
    next: NewRun,
  ): Promise<Run | null> {
    const replaced = await this.inTx(async (c) => {
      if (!(await this.moveRunOn(c, runId, "CANCELLED", reason, null, fields, fromSeq))) return false;
      return this.insertRunOn(c, next);
    });
    return replaced ? this.getRun(next.runId) : null;
  }

  /**
   * Insert a RECEIVED run on the caller's transaction. With `after` the run is inserted only if `after` is still the
   * ref's latest run in its scope (see scopeOf); false, with nothing written, when it is not.
   */
  private async insertRunOn(c: Queryable, run: NewRun, after?: string | null): Promise<boolean> {
    const t = now();
    if (after !== undefined) {
      const ref = run.ticket.ref;
      const scope = scopeOf(ref, run.factory);
      // Runs for one ref in one scope are created one at a time, so two callers cannot both see the same latest run.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [scope === null ? ref : `${scope}:${ref}`]);
      const latest = await this.exec<{ id: string }>(
        c,
        "SELECT id FROM runs WHERE issue_ref = $1 AND ($2::text IS NULL OR factory = $2::text) ORDER BY created_at DESC, arrival_at DESC LIMIT 1",
        [ref, scope],
      );
      if ((latest[0]?.id ?? null) !== after) return false;
    }
    await c.query(
      `INSERT INTO runs (id, factory, issue_ref, ticket, state, state_seq, state_entered_at, arrival_at, factory_version, automation, branch, definition_format)
       VALUES ($1, $2, $3, $4, 'RECEIVED', 1, $5, $6, $7, $8, $9, '0.1')`,
      [
        run.runId,
        run.factory,
        run.ticket.ref,
        j(run.ticket),
        t,
        run.ticket.created_at,
        run.version,
        run.automation,
        run.branch ?? null,
      ],
    );
    await c.query("INSERT INTO run_states (run_id, state, at, reason) VALUES ($1, 'RECEIVED', $2, $3)", [
      run.runId,
      t,
      run.ticket.source === "question"
        ? "question submitted"
        : run.automation === null
          ? "task submitted"
          : "labelled issue",
    ]);
    return true;
  }

  /** Run `work` in one transaction on one connection: committed when it returns, rolled back when it throws. */
  private async inTx<T>(work: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const result = await work(c);
      await c.query("COMMIT");
      return result;
    } catch (error) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }

  getRun(runId: string): Promise<Run | null> {
    return this.one<Run>("SELECT * FROM runs WHERE id = $1", runId);
  }

  /** The ref's latest run in its scope (see scopeOf and the Db interface). */
  runForIssue(ref: string, factory?: string): Promise<Run | null> {
    const scope = scopeOf(ref, factory);
    return this.one<Run>(
      "SELECT * FROM runs WHERE issue_ref = $1 AND ($2::text IS NULL OR factory = $2::text) ORDER BY created_at DESC, arrival_at DESC LIMIT 1",
      ref,
      scope,
    );
  }

  openRuns(factory: string): Promise<Array<Run>> {
    return this.q<Run>(
      `SELECT * FROM runs WHERE factory = $1 AND NOT (state = ANY($2))
                ORDER BY arrival_at, created_at`,
      factory,
      TERMINAL_STATES,
    );
  }

  listRuns(factory?: string, limit?: number): Promise<Array<Run>> {
    return this.q<Run>(
      "SELECT * FROM runs WHERE ($1::text IS NULL OR factory = $1) ORDER BY created_at DESC, arrival_at DESC, id LIMIT $2",
      factory ?? null,
      limit ?? null,
    );
  }

  async listRunPage(query: RunPageQuery): Promise<RunPage> {
    const where: Array<string> = [];
    const params: Array<unknown> = [];
    const push = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    if (query.factory !== undefined) {
      where.push(`factory = ${push(query.factory)}`);
    }
    if (query.stateFilter) {
      const filter = query.stateFilter;
      if (filter.kind === "exact") {
        where.push(`state = ${push(filter.state)}`);
      } else if (filter.kind === "running") {
        const statesParam = push([...filter.exactStates]);
        const patternParam = push(filter.pattern);
        where.push(`(state = ANY(${statesParam}::text[]) OR state ~ ${patternParam})`);
      } else {
        const statesParam = push([...filter.excludedStates]);
        const patternParam = push(filter.excludedPattern);
        where.push(`(NOT (state = ANY(${statesParam}::text[])) AND state !~ ${patternParam})`);
      }
    }
    if (query.cursor) {
      const createdParam = push(query.cursor.createdAt);
      const arrivalParam = push(query.cursor.arrivalAt);
      const idParam = push(query.cursor.id);
      where.push(
        `created_at <= ${createdParam}::timestamptz AND (` +
          `created_at < ${createdParam}::timestamptz ` +
          `OR (created_at = ${createdParam}::timestamptz AND arrival_at < ${arrivalParam}::timestamptz) ` +
          `OR (created_at = ${createdParam}::timestamptz AND arrival_at = ${arrivalParam}::timestamptz AND id > ${idParam})` +
          `)`,
      );
    }
    const limitParam = push(query.limit + 1);
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = await this.q<RunSummaryRow & { synced_at: string }>(
      `SELECT id, factory, issue_ref, state, state_seq, state_entered_at, created_at, fix_attempts,
         jsonb_build_object('source', ticket->'source', 'number', ticket->'number', 'title', ticket->'title', 'url', ticket->'url') AS ticket,
         jsonb_build_object('url', pr->'url', 'number', pr->'number') AS pr,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor,
         to_char(arrival_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS arrival_at_cursor,
         to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS synced_at
       FROM runs ${whereSql}
       ORDER BY created_at DESC, arrival_at DESC, id
       LIMIT ${limitParam}`,
      ...params,
    );
    const hasMore = rows.length > query.limit;
    const runs = hasMore ? rows.slice(0, query.limit) : rows;
    const last = runs.at(-1);
    const nextCursor =
      hasMore && last ? { createdAt: last.created_at_cursor, arrivalAt: last.arrival_at_cursor, id: last.id } : null;
    let syncedAt = rows[0]?.synced_at;
    let hasAnyRuns: boolean;
    if (runs.length > 0) {
      hasAnyRuns = true;
    } else if (query.factory === undefined && query.stateFilter === undefined && query.cursor === undefined) {
      hasAnyRuns = false;
      syncedAt = (
        await this.one<{ synced_at: string }>(
          "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS synced_at",
        )
      )?.synced_at;
    } else {
      const check = await this.one<{ exists: boolean; synced_at: string }>(
        `SELECT EXISTS (SELECT 1 FROM runs) AS exists,
           to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS synced_at`,
      );
      hasAnyRuns = check?.exists ?? false;
      syncedAt = check?.synced_at;
    }
    let updatedRuns: Array<RunSummaryRow> | undefined;
    if (query.updatedSince !== undefined && nextCursor !== null) {
      const deltaWhere: Array<string> = [];
      const deltaParams: Array<unknown> = [];
      const pushDelta = (value: unknown) => {
        deltaParams.push(value);
        return `$${deltaParams.length}`;
      };
      if (query.factory !== undefined) {
        deltaWhere.push(`factory = ${pushDelta(query.factory)}`);
      }
      const sinceParam = pushDelta(query.updatedSince);
      // 30 s lookback absorbs any short in-flight transaction whose updated_at = now() started before updatedSince.
      deltaWhere.push(`updated_at >= ${sinceParam}::timestamptz - interval '30 seconds'`);
      if (query.refreshUntil) {
        const createdParam = pushDelta(query.refreshUntil.createdAt);
        const arrivalParam = pushDelta(query.refreshUntil.arrivalAt);
        const idParam = pushDelta(query.refreshUntil.id);
        deltaWhere.push(
          `created_at >= ${createdParam}::timestamptz AND (` +
            `created_at > ${createdParam}::timestamptz ` +
            `OR (created_at = ${createdParam}::timestamptz AND arrival_at > ${arrivalParam}::timestamptz) ` +
            `OR (created_at = ${createdParam}::timestamptz AND arrival_at = ${arrivalParam}::timestamptz AND id <= ${idParam})` +
            `)`,
        );
      }
      const headIds = new Set(runs.map((run) => run.id));
      const changedRows = await this.q<RunSummaryRow>(
        `SELECT id, factory, issue_ref, state, state_seq, state_entered_at, created_at, fix_attempts,
           jsonb_build_object('source', ticket->'source', 'number', ticket->'number', 'title', ticket->'title', 'url', ticket->'url') AS ticket,
           jsonb_build_object('url', pr->'url', 'number', pr->'number') AS pr,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor,
           to_char(arrival_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS arrival_at_cursor
         FROM runs
         WHERE ${deltaWhere.join(" AND ")}
         ORDER BY created_at DESC, arrival_at DESC, id`,
        ...deltaParams,
      );
      updatedRuns = changedRows.filter((row) => !headIds.has(row.id));
    }
    return { runs, nextCursor, hasAnyRuns, ...(updatedRuns !== undefined ? { updatedRuns } : {}), syncedAt };
  }

  private async updateRunOn(c: Queryable, runId: string, fields: RunFields): Promise<void> {
    const entries = Object.entries(fields);
    if (entries.length === 0) return;
    const cols: Array<string> = [];
    const vals: Array<unknown> = [];
    for (const [k, v] of entries) {
      vals.push(RUN_JSON.includes(k) ? j(v) : (v ?? null));
      cols.push(`${k} = $${vals.length}`);
    }
    vals.push(runId);
    await this.exec(c, `UPDATE runs SET ${cols.join(", ")}, updated_at = now() WHERE id = $${vals.length}`, vals);
  }

  async updateRun(runId: string, fields: RunFields, events: Array<NewEvent> = []): Promise<void> {
    if (events.length === 0) return this.updateRunOn(this.pool, runId, fields);
    await this.inTx(async (c) => {
      await this.updateRunOn(c, runId, fields);
      await this.insertEventsOn(c, runId, events);
    });
  }

  async clearWait(runId: string, stateSeq: number, snapshot: string | null): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE runs SET wait_snapshot_id = NULL, updated_at = now(),
         feedback = CASE WHEN feedback->>'source' = 'wait' THEN NULL ELSE feedback END
       WHERE id = $1 AND state_seq = $2 AND wait_snapshot_id IS NOT DISTINCT FROM $3
         AND revert_pending IS NULL`,
      [runId, stateSeq, snapshot],
    );
    return result.rowCount === 1;
  }

  /** Record events on the caller's transaction. One that exists (same run, kind and subject) is left as it is. */
  private async insertEventsOn(c: Queryable, runId: string, events: Array<NewEvent>): Promise<void> {
    for (const event of events) {
      // clock_timestamp(), not now(): the events of one transaction keep their order.
      await c.query(
        "INSERT INTO events (id, run_id, kind, payload, created_at) VALUES ($1, $2, $3, $4, clock_timestamp()) ON CONFLICT (id) DO NOTHING",
        [eventId(runId, event.kind, event.subject), runId, event.kind, j(event.payload)],
      );
    }
  }

  /** Move a run to a new state. Every move bumps state_seq; steps belong to one seq. */
  move(
    runId: string,
    state: string,
    reason: string | null = null,
    attempt: number | null = null,
    fields: RunFields = {},
    fromSeq?: number,
    events: Array<NewEvent> = [],
    rework: string | null = null,
  ): Promise<boolean> {
    return this.inTx(async (c) => {
      const moved = await this.moveRunOn(c, runId, state, reason, attempt, fields, fromSeq, rework);
      if (moved) await this.insertEventsOn(c, runId, events);
      return moved;
    });
  }

  async reworkCount(runId: string, stage: string): Promise<number> {
    const row = await this.one<{ count: number }>(
      "SELECT COALESCE((rework_counts ->> $2::text)::int, 0) AS count FROM runs WHERE id = $1",
      runId,
      stage,
    );
    return row?.count ?? 0;
  }

  /**
   * The move on the caller's transaction. With `fromSeq` it applies only if the run is still at that state_seq;
   * false, with nothing written, when it is not. A move that applies with `rework` adds one to that Stage's count.
   */
  private async moveRunOn(
    c: Queryable,
    runId: string,
    state: string,
    reason: string | null,
    attempt: number | null,
    fields: RunFields,
    fromSeq?: number,
    rework: string | null = null,
  ): Promise<boolean> {
    const current = await this.exec<{ state_seq: number; head_sha: string | null; revert_pending: unknown }>(
      c,
      "SELECT state_seq, head_sha, revert_pending FROM runs WHERE id = $1 FOR UPDATE",
      [runId],
    );
    if (fromSeq !== undefined && current[0]?.state_seq !== fromSeq) return false;
    // A pending Revert fences every move: its push decides the next state (finishRevert).
    if (current[0]?.revert_pending) return false;
    const moved = await this.moveOn(c, runId, state, reason, attempt, fields, current[0]?.head_sha ?? null);
    if (moved && rework !== null) {
      await c.query(
        "UPDATE runs SET rework_counts = jsonb_set(rework_counts, ARRAY[$2::text], to_jsonb(COALESCE((rework_counts ->> $2::text)::int, 0) + 1)) WHERE id = $1",
        [runId, rework],
      );
    }
    return moved;
  }

  /** The move itself, on a transaction that already holds the run's row lock. `headBefore` is the head the move leaves. */
  private async moveOn(
    c: Queryable,
    runId: string,
    state: string,
    reason: string | null,
    attempt: number | null,
    fields: RunFields,
    headBefore: string | null,
  ): Promise<boolean> {
    const t = now();
    const baselineSha = fields.head_sha !== undefined ? fields.head_sha : headBefore;
    await this.updateRunOn(c, runId, { state, state_entered_at: t, ...fields });
    await c.query("UPDATE runs SET state_seq = state_seq + 1 WHERE id = $1", [runId]);
    await c.query(
      "INSERT INTO run_states (run_id, state, at, reason, attempt, baseline_sha) VALUES ($1, $2, $3, $4, $5, $6)",
      [runId, state, t, reason, attempt, baselineSha],
    );
    await this.queueSessionSnapshotReleases(c, runId, state);
    // A grade holds for the commit that goes to the PR and survives completion. Any other move drops it: a fix attempt is graded again, and an escalated or rejected run has none.
    if (state !== "OPEN_PR" && state !== "DONE") {
      await c.query(
        "UPDATE stake_attachments SET grade = NULL, violation_count = NULL, cited_lines = NULL, reason = NULL WHERE run_id = $1 AND grade IS NOT NULL",
        [runId],
      );
    }
    return true;
  }

  /** Keep each Scope’s latest snapshot between Stages and release all snapshots when the run ends. */
  private async queueSessionSnapshotReleases(c: Queryable, runId: string, state: string): Promise<void> {
    await c.query(
      `WITH retired AS MATERIALIZED (
         SELECT id, session_snapshot_id FROM (
           SELECT id, session_snapshot_id, row_number() OVER (PARTITION BY session_scope ORDER BY state_seq DESC, try DESC) AS position
           FROM steps WHERE run_id = $1 AND session_snapshot_id IS NOT NULL
         ) snapshots WHERE position > $2
       ), cleared AS (
         UPDATE steps SET session_snapshot_id = NULL FROM retired WHERE steps.id = retired.id
         RETURNING retired.session_snapshot_id
       )
       INSERT INTO session_snapshot_releases (run_id, snapshot_id)
       SELECT $1, session_snapshot_id FROM cleared ON CONFLICT DO NOTHING`,
      [runId, isTerminalState(state) ? 0 : 1],
    );
  }

  async pendingSessionSnapshotReleases(factory: string): Promise<Array<string>> {
    const rows = await this.q<{ snapshot_id: string }>(
      `SELECT snapshot_id FROM session_snapshot_releases JOIN runs ON runs.id = run_id
       WHERE runs.factory = $1 ORDER BY snapshot_id`,
      factory,
    );
    return rows.map(({ snapshot_id: snapshotId }) => snapshotId);
  }

  async recordSessionSnapshotRelease(snapshotId: string): Promise<void> {
    await this.q("DELETE FROM session_snapshot_releases WHERE snapshot_id = $1", snapshotId);
  }

  claimRevert(runId: string, fromSeq: number, pending: RevertPending): Promise<boolean> {
    return this.pool
      .query(
        "UPDATE runs SET revert_pending = $1, updated_at = now() WHERE id = $2 AND state_seq = $3 AND revert_pending IS NULL",
        [j(pending), runId, fromSeq],
      )
      .then((r) => r.rowCount === 1);
  }

  finishRevert(runId: string, token: string, event: NewEvent): Promise<boolean> {
    return this.inTx(async (c) => {
      const rows = await this.exec<{ head_sha: string | null; revert_pending: RevertPending | null }>(
        c,
        "SELECT head_sha, revert_pending FROM runs WHERE id = $1 FOR UPDATE",
        [runId],
      );
      const pending = rows[0]?.revert_pending;
      if (!pending || pending.token !== token) return false;
      // SQL NULL, not the JSON value null: claimRevert tests for SQL NULL.
      await c.query("UPDATE runs SET revert_pending = NULL WHERE id = $1", [runId]);
      await this.moveOn(
        c,
        runId,
        pending.move.state,
        pending.move.reason,
        pending.move.attempt,
        { ...(pending.move.fields as RunFields), head_sha: pending.sha },
        rows[0]?.head_sha ?? null,
      );
      await this.insertEventsOn(c, runId, [event]);
      return true;
    });
  }

  async releaseRevert(runId: string, token: string): Promise<void> {
    await this.pool.query(
      "UPDATE runs SET revert_pending = NULL, updated_at = now() WHERE id = $1 AND revert_pending->>'token' = $2",
      [runId, token],
    );
  }

  pendingReverts(factory: string): Promise<Array<Run>> {
    return this.q<Run>(
      "SELECT * FROM runs WHERE factory = $1 AND revert_pending IS NOT NULL ORDER BY arrival_at, created_at",
      factory,
    );
  }

  states(runId: string): Promise<Array<RunState>> {
    return this.q<RunState>(
      "SELECT state, at, reason, attempt, baseline_sha FROM run_states WHERE run_id = $1 ORDER BY id",
      runId,
    );
  }

  async runHistory(runIds: Array<string>): Promise<RunHistory> {
    const [states, events, steps] = await Promise.all([
      this.q<RunState & { run_id: string }>(
        "SELECT run_id, state, at, reason, attempt, baseline_sha FROM run_states WHERE run_id = ANY($1::text[]) ORDER BY id",
        runIds,
      ),
      this.q<EventRow>("SELECT * FROM events WHERE run_id = ANY($1::text[]) ORDER BY created_at, id", runIds),
      this.q<Step>("SELECT * FROM steps WHERE run_id = ANY($1::text[]) ORDER BY created_at, try", runIds),
    ]);
    return { states: groupByRun(states), events: groupByRun(events), steps: groupByRun(steps) };
  }

  // ---- steps ----

  pendingFollowUpRuns(factory: string): Promise<Array<Run>> {
    return this.q<Run>(
      `SELECT DISTINCT r.* FROM runs r JOIN foreman_follow_ups f ON f.run_id = r.id
       WHERE r.factory = $1 AND r.state = ANY ($2::text[]) AND NOT EXISTS (
         SELECT 1 FROM steps s WHERE s.follow_up_id = f.id GROUP BY s.follow_up_id
         HAVING bool_or(s.status = 'succeeded') OR count(*) FILTER (WHERE s.status = 'failed') >= $3
       )`,
      factory,
      TERMINAL_STATES,
      MAX_FOLLOW_UP_ATTEMPTS,
    );
  }

  followUps(runId: string): Promise<Array<FollowUpTurn>> {
    return this.q<FollowUpTurn>(
      `SELECT f.*, COALESCE(turn.failure_count, 0) AS failure_count, row_to_json(turn) AS step FROM foreman_follow_ups f
       LEFT JOIN LATERAL (
         SELECT id, state_seq, try, status, finished_at, outcome,
           (count(*) FILTER (WHERE status = 'failed') OVER ())::int AS failure_count
         FROM steps WHERE follow_up_id = f.id ORDER BY state_seq DESC, try DESC LIMIT 1
       ) turn ON true WHERE f.run_id = $1 ORDER BY f.created_at, f.id`,
      runId,
    );
  }

  async addFollowUp(runId: string, id: string, author: string, text: string): Promise<void> {
    await this.q(
      "INSERT INTO foreman_follow_ups (run_id, id, author, text) VALUES ($1, $2, $3, $4)",
      runId,
      id,
      author,
      text,
    );
  }

  getFollowUp(id: string): Promise<FollowUp | null> {
    return this.one<FollowUp>("SELECT * FROM foreman_follow_ups WHERE id = $1", id);
  }

  async claimFollowUpDecision(turn: FollowUpTurn, decision: "applying" | "rejected"): Promise<boolean> {
    const rows = await this.q(
      `UPDATE foreman_follow_ups f SET decision = $3 FROM runs r
       WHERE f.id = $1 AND f.decision IS NULL AND r.id = f.run_id AND r.state_seq = $2
         AND r.revert_pending IS NULL RETURNING f.id`,
      turn.id,
      turn.step?.state_seq,
      decision,
    );
    return rows.length > 0;
  }

  async finishFollowUpDecision(id: string, result: "approved" | "failed"): Promise<void> {
    await this.q("UPDATE foreman_follow_ups SET decision = $2 WHERE id = $1 AND decision = 'applying'", id, result);
  }

  async recoverFollowUpDecisions(factory: string): Promise<void> {
    // The first move after the proposal is the only one that could have passed its state_seq fence.
    await this.q(
      `WITH applied AS (
         SELECT f.id
         FROM foreman_follow_ups f JOIN runs r ON r.id = f.run_id
         JOIN LATERAL (
           SELECT state_seq, outcome->'action' AS action
           FROM steps WHERE follow_up_id = f.id AND status = 'succeeded'
           ORDER BY state_seq DESC, try DESC LIMIT 1
         ) proposal ON r.state_seq > proposal.state_seq
         JOIN LATERAL (
           SELECT state, reason FROM run_states WHERE run_id = r.id
           ORDER BY id OFFSET proposal.state_seq LIMIT 1
         ) move ON true
         WHERE r.factory = $1 AND f.decision = 'applying' AND CASE proposal.action->>'name'
           WHEN 'stop' THEN move.state = 'STOPPED' AND move.reason = 'stopped by operator'
           WHEN 'cancel' THEN move.state = 'CANCELLED' AND move.reason = 'cancelled by operator'
           WHEN 'restart' THEN move.state = 'CANCELLED' AND move.reason = 'cancelled by operator (restarted)'
           WHEN 'rewind' THEN move.state = 'STOPPED' AND move.reason = 'rewound to ' || (proposal.action->>'stage') || ' by operator'
           WHEN 'rerun' THEN move.reason = 'rerun from ' || (proposal.action->>'stage') || ' by operator'
           ELSE false
         END
       )
       UPDATE foreman_follow_ups f
       SET decision = CASE WHEN f.id IN (SELECT id FROM applied) THEN 'approved' ELSE 'failed' END
       FROM runs r WHERE r.id = f.run_id AND r.factory = $1 AND f.decision = 'applying'`,
      factory,
    );
  }

  workflowStep(runId: string, stateSeq: number): Promise<Step | null> {
    return this.one<Step>(
      "SELECT * FROM steps WHERE run_id = $1 AND state_seq = $2 AND follow_up_id IS NULL ORDER BY try DESC LIMIT 1",
      runId,
      stateSeq,
    );
  }

  currentStep(run: Pick<Run, "id" | "state_seq">): Promise<Step | null> {
    return this.one<Step>(
      "SELECT * FROM steps WHERE run_id = $1 AND state_seq = $2 ORDER BY try DESC LIMIT 1",
      run.id,
      run.state_seq,
    );
  }

  createStep(
    run: Pick<Run, "id" | "state" | "state_seq">,
    role: string | null,
    model: string | null,
    tryNo: number,
    provider: Harness,
    followUpId?: string,
  ): Promise<Step | null> {
    const sid = `${run.id}-s${run.state_seq}-t${tryNo}`;
    return this.inTx(async (c) => {
      // FOR SHARE holds the run's row until this transaction ends: a move (FOR UPDATE) waits, so none lands between the check and the insert.
      const fenced = await this.exec(
        c,
        "SELECT 1 FROM runs WHERE id = $1 AND state = $2 AND state_seq = $3 AND revert_pending IS NULL FOR SHARE",
        [run.id, run.state, run.state_seq],
      );
      if (fenced.length === 0) return null;
      await c.query(
        `INSERT INTO steps (id, run_id, state, state_seq, try, role, model, provider, follow_up_id, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending') ON CONFLICT DO NOTHING`,
        [sid, run.id, run.state, run.state_seq, tryNo, role, model, provider, followUpId ?? null],
      );
      return (await this.exec<Step>(c, "SELECT * FROM steps WHERE id = $1", [sid]))[0] ?? null;
    });
  }

  getStep(stepId: string): Promise<Step | null> {
    return this.one<Step>("SELECT * FROM steps WHERE id = $1", stepId);
  }

  updateStep(stepId: string, fields: StepFields): Promise<boolean> {
    return this.setStep(stepId, fields, "status = 'running'");
  }

  recordCommentDelivery(seen: Step, undelivered: CommentUndelivered | null): Promise<boolean> {
    return this.inTx(async (c) => {
      const fenced = await this.exec(
        c,
        "SELECT 1 FROM runs WHERE id = $1 AND state_seq = $2 AND revert_pending IS NULL FOR SHARE",
        [seen.run_id, seen.state_seq],
      );
      if (fenced.length === 0) return false;
      const rows = await this.exec(
        c,
        "UPDATE steps SET comment_undelivered = $2 WHERE id = $1 AND status IN ('pending', 'running', 'succeeded', 'failed', 'interrupted') AND state_seq = $3 RETURNING id",
        [seen.id, undelivered && j(undelivered), seen.state_seq],
      );
      return rows.length > 0;
    });
  }

  interruptStep(stepId: string, error: string): Promise<boolean> {
    return this.setStep(
      stepId,
      { status: "interrupted", error, finished_at: now() },
      "status IN ('running', 'pending')",
    );
  }

  completeStep(stepId: string, end: StepEnd): Promise<boolean> {
    if (end.status !== "succeeded" || end.session_snapshot_id === undefined)
      return this.setStep(stepId, end, "status = 'running'");
    return this.inTx(async (connection) => {
      // A Move must see this snapshot or win the fence before the Step can record it.
      const [current] = await this.exec<{ run_id: string; state: string; follow_up_id: string | null }>(
        connection,
        `SELECT steps.run_id, steps.state, steps.follow_up_id FROM runs JOIN steps ON steps.run_id = runs.id
         WHERE steps.id = $1 AND runs.state_seq = steps.state_seq AND runs.revert_pending IS NULL
         FOR SHARE OF runs`,
        [stepId],
      );
      if (!current || !(await this.setStep(stepId, end, "status = 'running'", connection))) return false;
      if (current.follow_up_id) await this.queueSessionSnapshotReleases(connection, current.run_id, current.state);
      return true;
    });
  }

  recordReattach(seen: Step, at: Date): Promise<boolean> {
    return this.inTx(async (c) => {
      // FOR SHARE holds the run's row until this transaction ends, as createStep does: a move (FOR UPDATE) waits for it.
      const fenced = await this.exec(
        c,
        "SELECT 1 FROM runs WHERE id = $1 AND state = $2 AND state_seq = $3 AND revert_pending IS NULL FOR SHARE",
        [seen.run_id, seen.state, seen.state_seq],
      );
      if (fenced.length === 0) return false;
      const rows = await this.exec(
        c,
        `UPDATE steps SET reattaches = array_append(reattaches, $2::timestamptz)
           WHERE id = $1 AND status = 'running' AND sandbox_id = $3 AND state = $4 AND state_seq = $5
             AND cardinality(reattaches) = $6 AND cardinality(reattaches) < $7
         RETURNING id`,
        [seen.id, at, seen.sandbox_id, seen.state, seen.state_seq, seen.reattaches.length, MAX_REATTACHES],
      );
      return rows.length > 0;
    });
  }

  recordAgentCommands(seen: Step, commands: Array<AgentCommand>): Promise<boolean> {
    return this.inTx(async (c) => {
      const fenced = await this.exec(
        c,
        "SELECT 1 FROM runs WHERE id = $1 AND state = $2 AND state_seq = $3 AND revert_pending IS NULL FOR SHARE",
        [seen.run_id, seen.state, seen.state_seq],
      );
      if (fenced.length === 0) return false;
      const rows = await this.exec(
        c,
        `UPDATE steps SET agent_commands = $2
           WHERE id = $1 AND status = 'running' AND state = $3 AND state_seq = $4 AND cardinality(reattaches) = $5
         RETURNING id`,
        [seen.id, j(commands), seen.state, seen.state_seq, seen.reattaches.length],
      );
      return rows.length > 0;
    });
  }

  /** Set the fields of a step where `guard` (an SQL condition; "" for none) holds. True when the step was updated. */
  private async setStep(
    stepId: string,
    fields: StepFields,
    guard: string,
    connection: Queryable = this.pool,
  ): Promise<boolean> {
    const cols: Array<string> = [];
    const vals: Array<unknown> = [];
    for (const [k, v] of Object.entries(fields)) {
      vals.push(STEP_JSON.includes(k) ? j(v) : (v ?? null));
      cols.push(`${k} = $${vals.length}`);
    }
    vals.push(stepId);
    const where = guard === "" ? "" : ` AND ${guard}`;
    const rows = await this.exec(
      connection,
      `UPDATE steps SET ${cols.join(", ")} WHERE id = $${vals.length}${where} RETURNING id`,
      vals,
    );
    return rows.length > 0;
  }

  /** Atomically move a step to running. False when someone else already started it. */
  async claimStep(stepId: string): Promise<boolean> {
    const rows = await this.q(
      `UPDATE steps SET status = 'running', started_at = now()
                     WHERE id = $1 AND status = 'pending' RETURNING id`,
      stepId,
    );
    return rows.length > 0;
  }

  stepsForRun(runId: string): Promise<Array<Step>> {
    return this.q<Step>("SELECT * FROM steps WHERE run_id = $1 ORDER BY created_at, try", runId);
  }

  runningSteps(factory: string): Promise<Array<Step>> {
    return this.q<Step>(
      "SELECT s.* FROM steps s JOIN runs r ON r.id = s.run_id WHERE r.factory = $1 AND s.status = 'running'",
      factory,
    );
  }

  recentSteps(factory: string, roles: Array<string>, states: Array<string>, limit: number): Promise<Array<StepOfRun>> {
    return this.q<StepOfRun>(
      `SELECT s.*, r.issue_ref, r.ticket FROM steps s JOIN runs r ON r.id = s.run_id
       WHERE r.factory = $1 AND s.role = ANY($2::text[]) AND s.state = ANY($3::text[])
       ORDER BY COALESCE(s.started_at, s.created_at) DESC, s.id LIMIT $4`,
      factory,
      roles,
      states,
      limit,
    );
  }

  // ---- events (the outbox) ----

  eventsForRun(runId: string, kind: EventKind | null = null): Promise<Array<EventRow>> {
    if (kind)
      return this.q<EventRow>(
        "SELECT * FROM events WHERE run_id = $1 AND kind = $2 ORDER BY created_at, id",
        runId,
        kind,
      );
    return this.q<EventRow>("SELECT * FROM events WHERE run_id = $1 ORDER BY created_at, id", runId);
  }

  pendingEvents(factory: string, limit: number): Promise<Array<EventRow>> {
    return this.q<EventRow>(
      "SELECT e.* FROM events e JOIN runs r ON r.id = e.run_id WHERE e.delivered_at IS NULL AND r.factory = $1 ORDER BY e.created_at, e.id LIMIT $2",
      factory,
      limit,
    );
  }

  async markEventDelivered(id: string, at: Date): Promise<void> {
    await this.q("UPDATE events SET delivered_at = $2 WHERE id = $1 AND delivered_at IS NULL", id, at);
  }

  async recordIncident({ key, run_id: runId, state_seq: stateSeq, repository, number, url }: Incident): Promise<void> {
    await this.q(
      `INSERT INTO incidents (key, run_id, state_seq, repository, number, url) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (key) DO NOTHING`,
      key,
      runId,
      stateSeq,
      repository,
      number,
      url,
    );
  }

  awaitingIncidents(factory: string): Promise<Array<Incident>> {
    return this.q<Incident>(
      `SELECT i.key, i.run_id, i.state_seq, i.repository, i.number, i.url FROM incidents i JOIN runs r ON r.id = i.run_id
       WHERE r.factory = $1 AND r.state = 'ESCALATED' AND r.state_seq = i.state_seq
         AND NOT EXISTS (SELECT 1 FROM runs n WHERE n.issue_ref = r.issue_ref
                           AND (n.factory = r.factory OR r.issue_ref NOT LIKE $2)
                           AND (n.created_at, n.arrival_at) > (r.created_at, r.arrival_at))
       ORDER BY i.filed_at, i.key`,
      factory,
      `${SCHEDULE_PREFIX}%`,
    );
  }

  async markEventFailed(id: string, error: string): Promise<void> {
    await this.q(
      "UPDATE events SET attempts = attempts + 1, last_error = $2 WHERE id = $1 AND delivered_at IS NULL",
      id,
      error,
    );
  }

  // ---- stakes ----

  async attachStakes(
    run: Pick<Run, "id" | "factory">,
    stakes: Array<AttachableStake>,
    scheduler: Pick<SchedulerSettings, "starting_ease_percent" | "stuck_threshold_lapses">,
    at: Date,
  ): Promise<Array<StakeAttachment>> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const first = await c.query(
        "UPDATE runs SET stakes_attached_at = $2 WHERE id = $1 AND stakes_attached_at IS NULL RETURNING id",
        [run.id, at],
      );
      if (first.rowCount === 1) {
        // Lock stake_schedules in codepoint order to match scheduleStakes() and avoid lock-order deadlocks.
        const ordered = [...stakes].sort((a, b) => codepointCompare(a.name, b.name));
        for (const s of ordered) {
          const hash = s.content_hash;
          await c.query(
            `INSERT INTO stake_schedules (factory, stake, ease_percent, due_at, content_hash)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT DO NOTHING`,
            [run.factory, s.name, scheduler.starting_ease_percent, at, hash],
          );
          const found = await c.query<{ phase: Phase; lapses: number; due_at: Date; content_hash: string | null }>(
            "SELECT phase, lapses, due_at, content_hash FROM stake_schedules WHERE factory = $1 AND stake = $2 FOR UPDATE",
            [run.factory, s.name],
          );
          const row = found.rows[0]!;
          let phase = row.phase;
          let dueAt = row.due_at;
          let lapses = row.lapses;
          if (row.content_hash !== hash) {
            if (row.content_hash !== null && row.lapses >= scheduler.stuck_threshold_lapses) {
              await c.query(
                `UPDATE stake_schedules
                 SET phase = 'learning', step_index = 0, gap_days = 0, ease_percent = $3, lapses = 0, due_at = $4, reviewed_at = NULL, content_hash = $5
                 WHERE factory = $1 AND stake = $2`,
                [run.factory, s.name, scheduler.starting_ease_percent, at, hash],
              );
              phase = "learning";
              dueAt = at;
              lapses = 0;
            } else {
              await c.query("UPDATE stake_schedules SET content_hash = $3 WHERE factory = $1 AND stake = $2", [
                run.factory,
                s.name,
                hash,
              ]);
            }
          }
          if (lapses >= scheduler.stuck_threshold_lapses || dueAt > at) continue;
          await c.query(
            `INSERT INTO stake_attachments (run_id, stake, kind, rule, stake_check, attached_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [run.id, s.name, attachmentKind(phase), s.rule, j(s.check), at],
          );
        }
      }
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
    return this.attachmentsForRun(run.id);
  }

  attachmentsForRun(runId: string): Promise<Array<StakeAttachment>> {
    return this.q<StakeAttachment>(
      `SELECT * FROM stake_attachments WHERE run_id = $1 ORDER BY stake COLLATE "C"`,
      runId,
    );
  }

  stakeSchedules(factory: string): Promise<Array<StakeScheduleRow>> {
    return this.q<StakeScheduleRow>(
      `SELECT factory, stake, phase, step_index, gap_days, ease_percent, lapses, due_at, reviewed_at, content_hash
       FROM stake_schedules WHERE factory = $1 ORDER BY stake COLLATE "C"`,
      factory,
    );
  }

  stakeGradeHistory(factory: string): Promise<Array<StakeGradeEntry>> {
    return this.q<StakeGradeEntry>(
      `SELECT sa.run_id, sa.stake, r.issue_ref, r.ticket, sa.grade, sa.violation_count,
              COALESCE(sa.cited_lines, '[]'::jsonb) AS cited_lines, sa.reason, sa.attached_at
       FROM stake_attachments sa JOIN runs r ON r.id = sa.run_id
       WHERE r.factory = $1 AND sa.grade IS NOT NULL
       ORDER BY sa.attached_at DESC, sa.run_id DESC, sa.stake COLLATE "C"`,
      factory,
    );
  }

  async recordGrades(run: Pick<Run, "id" | "state_seq">, grades: Array<StakeGrade>): Promise<boolean> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      // The row lock orders this against move(), which drops grades when the run leaves.
      const current = await c.query(
        "SELECT 1 FROM runs WHERE id = $1 AND state = 'GRADE' AND state_seq = $2 FOR UPDATE",
        [run.id, run.state_seq],
      );
      if (current.rowCount === 1) {
        for (const g of grades) {
          await c.query(
            "UPDATE stake_attachments SET grade = $3, violation_count = $4, cited_lines = $5, reason = $6 WHERE run_id = $1 AND stake = $2 AND kind = 'unaided'",
            [run.id, g.stake, g.grade, g.violation_count, j(g.cited_lines), g.reason],
          );
        }
      }
      await c.query("COMMIT");
      return current.rowCount === 1;
    } catch (error) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }

  async scheduleStakes(
    run: Pick<Run, "id" | "state_seq">,
    at: Date,
    next: (schedule: Schedule, attachment: StakeAttachment) => Schedule,
  ): Promise<boolean> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const current = await c.query<{ factory: string; stakes_scheduled_at: Date | null }>(
        "SELECT factory, stakes_scheduled_at FROM runs WHERE id = $1 AND state = 'OPEN_PR' AND state_seq = $2 FOR UPDATE",
        [run.id, run.state_seq],
      );
      const row = current.rows[0];
      if (row !== undefined && row.stakes_scheduled_at === null) {
        await c.query("UPDATE runs SET stakes_scheduled_at = $2 WHERE id = $1", [run.id, at]);
        const attachments = await c.query<StakeAttachment>(
          `SELECT * FROM stake_attachments WHERE run_id = $1 ORDER BY stake COLLATE "C"`,
          [run.id],
        );
        for (const a of attachments.rows) {
          const found = await c.query<Schedule & { reviewed_at: Date | null }>(
            "SELECT phase, step_index, gap_days, ease_percent, lapses, due_at, reviewed_at FROM stake_schedules WHERE factory = $1 AND stake = $2 FOR UPDATE",
            [row.factory, a.stake],
          );
          const old = found.rows[0];
          if (old === undefined || (old.reviewed_at !== null && old.reviewed_at >= a.attached_at)) continue;
          const { reviewed_at: _, ...schedule } = old;
          const s = next(schedule, a);
          if (s === schedule) continue;
          await c.query(
            `UPDATE stake_schedules SET phase = $3, step_index = $4, gap_days = $5, ease_percent = $6, lapses = $7, due_at = $8, reviewed_at = $9
             WHERE factory = $1 AND stake = $2`,
            [row.factory, a.stake, s.phase, s.step_index, s.gap_days, s.ease_percent, s.lapses, s.due_at, at],
          );
        }
      }
      await c.query("COMMIT");
      return row !== undefined;
    } catch (error) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }

  // ---- run threads ----

  private async runThreadRows(where: string, ...args: Array<unknown>): Promise<Array<RunThread>> {
    const rows = await this.q<Run & { thread_id: string; thread_created_at: Date }>(
      `SELECT t.id AS thread_id, t.created_at AS thread_created_at, r.*
       FROM run_threads t JOIN runs r ON r.id = t.run_id
       WHERE ${where} ORDER BY t.created_at DESC, t.id`,
      ...args,
    );
    return rows.map(({ thread_id, thread_created_at, ...run }) => ({
      id: thread_id,
      created_at: thread_created_at,
      run,
    }));
  }

  runThreads(factory: string): Promise<Array<RunThread>> {
    return this.runThreadRows("t.factory = $1", factory);
  }

  async runThread(factory: string, threadId: string): Promise<RunThread | null> {
    return (await this.runThreadRows("t.factory = $1 AND t.id = $2", factory, threadId))[0] ?? null;
  }

  async runThreadOfRun(factory: string, runId: string): Promise<RunThread | null> {
    return (await this.runThreadRows("t.factory = $1 AND t.run_id = $2", factory, runId))[0] ?? null;
  }

  /**
   * The runs of `factory` in `states` that have no thread, oldest first. A run that a newer run of
   * the same issue replaced (a retry) is not listed: the issue's latest run is the one that needs a person.
   */
  async runsWithoutThread(factory: string, states: ReadonlyArray<string>): Promise<Array<string>> {
    const rows = await this.q<{ id: string }>(
      `SELECT r.id FROM runs r LEFT JOIN run_threads t ON t.run_id = r.id
        WHERE r.factory = $1 AND r.state = ANY($2) AND t.id IS NULL
          AND NOT EXISTS (SELECT 1 FROM runs n WHERE n.factory = r.factory AND n.issue_ref = r.issue_ref
                            AND (n.created_at, n.arrival_at) > (r.created_at, r.arrival_at))
        ORDER BY r.arrival_at, r.created_at`,
      factory,
      states,
    );
    return rows.map((r) => r.id);
  }

  /**
   * The run's thread, created under `id` when it has none; null when `factory` has no such run. Two
   * statements: after waiting on a concurrent insert, only a new statement can see that row.
   */
  async getOrCreateRunThread(factory: string, runId: string, id: string): Promise<RunThread | null> {
    await this.q(
      `INSERT INTO run_threads (id, factory, run_id)
       SELECT $1, factory, id FROM runs WHERE id = $2 AND factory = $3
       ON CONFLICT (run_id) DO NOTHING`,
      id,
      runId,
      factory,
    );
    return this.runThreadOfRun(factory, runId);
  }

  // ---- downtime ----

  async heartbeat(at: Date, gapS: number): Promise<void> {
    await this.q(
      `WITH prev AS (SELECT at FROM heartbeat WHERE id = 1),
       gap AS (
         INSERT INTO downtime (started_at, ended_at)
         SELECT at, $1::timestamptz FROM prev WHERE $1::timestamptz - at > make_interval(secs => $2::float8)
         RETURNING 1
       )
       INSERT INTO heartbeat (id, at) VALUES (1, $1::timestamptz)
       ON CONFLICT (id) DO UPDATE SET at = GREATEST(heartbeat.at, EXCLUDED.at)`,
      at,
      gapS,
    );
  }

  async downtimeS(from: Date, to: Date): Promise<number> {
    const r = await this.one<{ s: number }>(
      `SELECT COALESCE(EXTRACT(EPOCH FROM SUM(LEAST(ended_at, $2::timestamptz) - GREATEST(started_at, $1::timestamptz))), 0)::float8 AS s
       FROM downtime WHERE ended_at > $1::timestamptz AND started_at < $2::timestamptz`,
      from,
      to,
    );
    return Number(r?.s ?? 0);
  }

  // ---- the registry ----

  codeHostConnections(): Promise<Array<CodeHostConnection>> {
    return this.q<CodeHostConnection>(`SELECT ${CONNECTION_COLUMNS} FROM code_host_connections ORDER BY id`);
  }

  /** Two statements: after waiting on a concurrent insert, only a new statement can see that row. */
  async addCodeHostConnection({
    kind,
    installation_id,
    account_name,
  }: Pick<CodeHostConnection, "kind" | "installation_id" | "account_name">): Promise<CodeHostConnection> {
    await this.q(
      "INSERT INTO code_host_connections (kind, installation_id, account_name) VALUES ($1, $2, $3) ON CONFLICT (kind, installation_id) DO NOTHING",
      kind,
      installation_id,
      account_name,
    );
    return (await this.one<CodeHostConnection>(
      `SELECT ${CONNECTION_COLUMNS} FROM code_host_connections WHERE kind = $1 AND installation_id = $2`,
      kind,
      installation_id,
    ))!;
  }

  async targetRepoId(factory: string, repo: string): Promise<number | null> {
    const row = await this.one<{ repo_id: number }>(
      "SELECT repo_id::float8 AS repo_id FROM factory_targets WHERE factory = $1 AND lower(repo) = lower($2)",
      factory,
      repo,
    );
    return row?.repo_id ?? null;
  }

  async pinTargetRepo(factory: string, repo: string, repoId: number): Promise<void> {
    await this.q(
      "INSERT INTO factory_targets (factory, repo, repo_id) VALUES ($1, lower($2), $3) ON CONFLICT DO NOTHING",
      factory,
      repo,
      repoId,
    );
  }

  async unclaimedRepoNames(): Promise<Array<string>> {
    const rows = await this.q<{ name: string }>(
      `SELECT DISTINCT left(issue_ref, position('#' in issue_ref) - 1) AS name FROM runs
       WHERE NOT ticket ? 'repo_id' AND ticket->>'source' = 'github' AND position('#' in issue_ref) > 0`,
    );
    return rows.map((r) => r.name);
  }

  async claimRuns(name: string, repoId: number): Promise<void> {
    await this.q(
      `UPDATE runs SET ticket = ticket || jsonb_build_object('repo_id', $2::bigint)
       WHERE NOT ticket ? 'repo_id' AND ticket->>'source' = 'github' AND position('#' in issue_ref) > 0
         AND lower(left(issue_ref, position('#' in issue_ref) - 1)) = lower($1::text)`,
      name,
      repoId,
    );
  }

  async followRepoRename(repo: RepositoryIdentity): Promise<void> {
    await this.q(
      `UPDATE runs SET issue_ref = $2::text || '#' || (ticket->>'number'),
                       ticket = ticket || jsonb_build_object('repo', $2::text, 'ref', $2::text || '#' || (ticket->>'number'))
       WHERE ticket->>'repo_id' = $1::text AND issue_ref <> $2::text || '#' || (ticket->>'number')`,
      String(repo.id),
      repo.name,
    );
  }

  registrations(): Promise<Array<Registration>> {
    return this.q<Registration>(`SELECT ${REGISTRATION_COLUMNS} FROM registrations ORDER BY id`);
  }

  addRegistration(repo: RepositoryIdentity, connectionId: number): Promise<Registration | null> {
    return this.one<Registration>(
      `INSERT INTO registrations (repo, repo_id, connection_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING ${REGISTRATION_COLUMNS}`,
      repo.name,
      repo.id,
      connectionId,
    );
  }

  async updateRegistration(id: number, repo: RepositoryIdentity): Promise<void> {
    await this.q("UPDATE registrations SET repo = $2, repo_id = $3 WHERE id = $1", id, repo.name, repo.id);
  }

  async addConnectionDraft({ id, owner_login, expires_at }: ConnectionDraft): Promise<void> {
    await this.q(
      "INSERT INTO connection_drafts (id, owner_login, expires_at) VALUES ($1, $2, $3)",
      id,
      owner_login,
      expires_at,
    );
  }

  connectionDraft(id: string, at: Date): Promise<ConnectionDraft | null> {
    return this.one<ConnectionDraft>(
      "SELECT id, owner_login, expires_at FROM connection_drafts WHERE id = $1 AND expires_at > $2",
      id,
      at,
    );
  }

  async deleteConnectionDraft(id: string): Promise<void> {
    await this.q("DELETE FROM connection_drafts WHERE id = $1", id);
  }

  // ---- access requests ----

  accessRequests(): Promise<Array<AccessRequestRow>> {
    return this.q<AccessRequestRow>(
      "SELECT id, login, name, avatar_url, status, requested_at, decided_at FROM access_requests ORDER BY id",
    );
  }

  accessRequest(login: string): Promise<AccessRequestRow | null> {
    return this.one<AccessRequestRow>(
      "SELECT id, login, name, avatar_url, status, requested_at, decided_at FROM access_requests WHERE lower(login) = lower($1)",
      login,
    );
  }

  /** Two statements: after waiting on a concurrent insert, only a new statement can see that row. */
  async recordAccessRequest(
    user: Pick<AccessRequestRow, "login" | "name" | "avatar_url">,
    at: Date = now(),
  ): Promise<AccessRequestRow> {
    await this.q(
      `INSERT INTO access_requests (login, name, avatar_url, status, requested_at)
       VALUES ($1, $2, $3, 'pending', $4)
       ON CONFLICT (lower(login)) DO NOTHING`,
      user.login,
      user.name,
      user.avatar_url,
      at,
    );
    return (await this.accessRequest(user.login))!;
  }

  async decideAccessRequest(
    login: string,
    decision: "approved" | "denied",
    at: Date = now(),
  ): Promise<DecideAccessOutcome> {
    const updated = await this.one<AccessRequestRow>(
      `UPDATE access_requests SET status = $2, decided_at = $3
       WHERE lower(login) = lower($1) AND status = 'pending'
       RETURNING id, login, name, avatar_url, status, requested_at, decided_at`,
      login,
      decision,
      at,
    );
    if (updated) return { kind: "decided", request: updated };
    const existing = await this.accessRequest(login);
    return existing ? { kind: "already_decided", request: existing } : { kind: "not_found" };
  }
}
