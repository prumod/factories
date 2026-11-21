/** Postgres persistence: runs, state transitions, steps and idempotent effects (orchestrator/db.py). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

import type { ChatHistoryItem } from "@factory/api";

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
  head_sha TEXT,
  pr JSONB NOT NULL DEFAULT '{}',
  automation TEXT,
  waiting_since TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS run_states (
  id BIGSERIAL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  state TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reason TEXT,
  attempt INTEGER
);
CREATE TABLE IF NOT EXISTS steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  state TEXT NOT NULL,
  state_seq INTEGER NOT NULL,
  try INTEGER NOT NULL,
  role TEXT,
  model TEXT,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  outcome JSONB,
  error TEXT,
  sandbox_id TEXT,
  models_used JSONB NOT NULL DEFAULT '[]',
  transcripts JSONB NOT NULL DEFAULT '[]',
  evidence JSONB NOT NULL DEFAULT '[]',
  UNIQUE (run_id, state_seq, try)
);
CREATE TABLE IF NOT EXISTS effects (
  key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value JSONB,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE runs ADD COLUMN IF NOT EXISTS automation TEXT;
-- The factory (definition name) a run belongs to: one process runs every definition's engine.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS factory TEXT;
CREATE INDEX IF NOT EXISTS runs_factory ON runs (factory, arrival_at);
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
-- The dashboard chat. History: one row per message of a thread, in the order first appended (seq).
-- message and run_config are the JSON the client's history adapter sends, kept as data.
CREATE TABLE IF NOT EXISTS chat_messages (
  thread_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  seq BIGSERIAL NOT NULL,
  parent_id TEXT,
  message JSONB NOT NULL,
  run_config JSONB,
  PRIMARY KEY (thread_id, message_id)
);
CREATE INDEX IF NOT EXISTS chat_messages_thread_seq ON chat_messages (thread_id, seq);
-- The chat agent's session per thread, with its pending approval, so a paused approval survives a restart.
CREATE TABLE IF NOT EXISTS chat_session_bindings (
  thread_id TEXT PRIMARY KEY,
  binding JSONB NOT NULL
);
`;

export const RUN_JSON: readonly string[] = ["ticket", "plan", "verdict", "verdict_history", "feedback", "pr"];
export const STEP_JSON: readonly string[] = ["outcome", "models_used", "transcripts", "evidence"];
const MIGRATE_LOCK = 4242;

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
  fix_attempts: number;
  plan: Dict | null;
  verdict: Dict | null;
  verdict_history: Dict[] | null;
  feedback: Dict | null;
  branch: string | null;
  head_sha: string | null;
  pr: Dict | null;
  automation: string | null;
  waiting_since: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface Step {
  id: string;
  run_id: string;
  state: string;
  state_seq: number;
  try: number;
  role: string | null;
  model: string | null;
  status: string;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  outcome: Dict | null;
  error: string | null;
  sandbox_id: string | null;
  models_used: string[] | null;
  transcripts: string[] | null;
  evidence: string[] | null;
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
}

export interface Effect {
  key: string;
  run_id: string;
  kind: string;
  value: unknown;
  at: Date;
}

/** Columns update_run may set (db.py takes them as keyword arguments). */
export type RunFields = Partial<Omit<Run, "id" | "factory" | "created_at" | "updated_at">>;
export type StepFields = Partial<Omit<Step, "id" | "run_id">>;

/** What one save of a chat message writes: the message (null: nothing) and new content for other stored messages. */
export type ChatMessageMerge = (
  stored: ChatHistoryItem["message"][],
  incoming: ChatHistoryItem["message"],
) => { message: ChatHistoryItem["message"] | null; rewrite: ChatHistoryItem["message"][] };

/** Every database operation the engine and the step handlers use; one method per db.py function. */
export interface Db {
  /** Run one statement ($1, $2... placeholders); its rows, or [] when it returns none. */
  q<T = Dict>(sql: string, ...args: unknown[]): Promise<T[]>;
  one<T = Dict>(sql: string, ...args: unknown[]): Promise<T | null>;
  migrate(): Promise<void>;
  /**
   * Insert a RECEIVED run of `factory` for a ticket. With `after` (the id of the issue's latest run, or null for
   * none) the run is created only if that is still the issue's latest run; null when another run came first.
   */
  createRun(runId: string, factory: string, ticket: Dict, version: string, automation: string, after?: string | null): Promise<Run | null>;
  getRun(runId: string): Promise<Run | null>;
  runForIssue(ref: string): Promise<Run | null>;
  /** The factory's runs that are not over, oldest first. */
  openRuns(factory: string): Promise<Run[]>;
  /** Every run of every factory, newest first (the dashboard's Runs list). */
  listRuns(): Promise<Run[]>;
  updateRun(runId: string, fields: RunFields): Promise<void>;
  /**
   * Move a run to a new state. With `fromSeq` the move applies only if the run is still at that
   * state_seq (no other move came first); false when it is not, with nothing changed.
   */
  transition(runId: string, state: string, reason?: string | null, attempt?: number | null, fields?: RunFields, fromSeq?: number): Promise<boolean>;
  states(runId: string): Promise<RunState[]>;
  currentStep(run: Pick<Run, "id" | "state_seq">): Promise<Step | null>;
  createStep(run: Pick<Run, "id" | "state" | "state_seq">, role: string | null, model: string | null, tryNo: number): Promise<Step>;
  getStep(stepId: string): Promise<Step | null>;
  updateStep(stepId: string, fields: StepFields): Promise<void>;
  claimStep(stepId: string): Promise<boolean>;
  stepsForRun(runId: string): Promise<Step[]>;
  /** The factory's steps that are running. */
  runningSteps(factory: string): Promise<Step[]>;
  /** The factory's latest steps whose role is one of `roles`, newest first, with their run's issue. */
  recentSteps(factory: string, roles: string[], limit: number): Promise<StepOfRun[]>;
  effect(key: string): Promise<Effect | null>;
  recordEffect(key: string, runId: string, kind: string, value: unknown): Promise<void>;
  effectsForRun(runId: string, kind?: string | null): Promise<Effect[]>;
  /**
   * Store a chat message, one save of a thread at a time; one with the same thread and message id is
   * replaced in place (it keeps its position). `merge` decides what is stored from the thread's stored
   * messages; null stores `item` as it is, without reading them.
   */
  appendChatMessage(threadId: string, item: ChatHistoryItem, merge: ChatMessageMerge | null): Promise<void>;
  /** A thread's chat messages, in the order they were first appended. */
  chatMessages(threadId: string): Promise<ChatHistoryItem[]>;
  /** The chat session binding of a thread (JSON), or null. */
  loadChatSessionBinding(threadId: string): Promise<Dict | null>;
  /** Store a thread's chat session binding, replacing the earlier one. */
  saveChatSessionBinding(threadId: string, binding: Dict): Promise<void>;
  /** Forget a thread's chat session binding. */
  deleteChatSessionBinding(threadId: string): Promise<void>;
  /** The engine is running at `at`. A gap of more than `gapS` seconds since the last heartbeat is stored as downtime. */
  heartbeat(at: Date, gapS: number): Promise<void>;
  /** Seconds of stored downtime between `from` and `to`. */
  downtimeS(from: Date, to: Date): Promise<number>;
}

/** FACTORY_DATABASE_URL when set; otherwise the compose database with the generated password. */
export function connectArgs(env: NodeJS.ProcessEnv = process.env): pg.PoolConfig {
  const url = env.FACTORY_DATABASE_URL;
  if (url) return { connectionString: url };
  const secretsDir = env.FACTORY_SECRETS_DIR ?? "/run/factory-secrets";
  const password = readFileSync(join(secretsDir, "postgres-password"), "utf-8").trim();
  return { host: "postgres", port: 5432, database: "factory", user: "postgres", password };
}

export function now(): Date {
  return new Date();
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
  query(text: string, values?: unknown[]): Promise<pg.QueryResult>;
}

/**
 * The Postgres store. Every statement autocommits on a pooled connection (db.py's autocommit
 * connection per thread); transition() checks out one connection for its transaction, and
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

  private async exec<T>(c: Queryable, sql: string, args: unknown[]): Promise<T[]> {
    const r = await c.query(sql, args.length ? args : undefined);
    // A multi-statement simple query returns one result per statement.
    if (Array.isArray(r)) return [];
    return r.fields?.length ? (r.rows as T[]) : [];
  }

  q<T = Dict>(sql: string, ...args: unknown[]): Promise<T[]> {
    return this.exec<T>(this.pool, sql, args);
  }

  async one<T = Dict>(sql: string, ...args: unknown[]): Promise<T | null> {
    const rows = await this.q<T>(sql, ...args);
    return rows[0] ?? null;
  }

  async migrate(): Promise<void> {
    const c = await this.pool.connect();
    try {
      await c.query(`SELECT pg_advisory_lock(${MIGRATE_LOCK})`);
      try {
        await c.query(SCHEMA);
      } finally {
        await c.query(`SELECT pg_advisory_unlock(${MIGRATE_LOCK})`);
      }
    } finally {
      c.release();
    }
  }

  // ---- runs ----

  async createRun(runId: string, factory: string, ticket: Dict, version: string, automation: string, after?: string | null): Promise<Run | null> {
    const t = now();
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      if (after !== undefined) {
        // Runs for one issue are created one at a time, so two callers cannot both see the same latest run.
        await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ticket.ref]);
        const latest = await this.exec<{ id: string }>(
          c,
          "SELECT id FROM runs WHERE issue_ref = $1 ORDER BY created_at DESC, arrival_at DESC LIMIT 1",
          [ticket.ref],
        );
        if ((latest[0]?.id ?? null) !== after) {
          await c.query("ROLLBACK");
          return null;
        }
      }
      await c.query(
        `INSERT INTO runs (id, factory, issue_ref, ticket, state, state_seq, state_entered_at, arrival_at, factory_version, automation)
         VALUES ($1, $2, $3, $4, 'RECEIVED', 1, $5, $6, $7, $8)`,
        [runId, factory, ticket.ref, j(ticket), t, ticket.created_at, version, automation],
      );
      await c.query("INSERT INTO run_states (run_id, state, at, reason) VALUES ($1, 'RECEIVED', $2, 'labelled issue')", [runId, t]);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
    return this.getRun(runId);
  }

  getRun(runId: string): Promise<Run | null> {
    return this.one<Run>("SELECT * FROM runs WHERE id = $1", runId);
  }

  /** The issue's latest run. */
  runForIssue(ref: string): Promise<Run | null> {
    return this.one<Run>("SELECT * FROM runs WHERE issue_ref = $1 ORDER BY created_at DESC, arrival_at DESC LIMIT 1", ref);
  }

  openRuns(factory: string): Promise<Run[]> {
    return this.q<Run>(
      `SELECT * FROM runs WHERE factory = $1 AND state NOT IN ('REJECTED', 'ESCALATED')
                AND NOT (state = 'OPEN_PR' AND COALESCE(pr->>'done', 'false') = 'true')
                ORDER BY arrival_at, created_at`,
      factory,
    );
  }

  listRuns(): Promise<Run[]> {
    return this.q<Run>("SELECT * FROM runs ORDER BY created_at DESC, arrival_at DESC, id");
  }

  private async updateRunOn(c: Queryable, runId: string, fields: RunFields): Promise<void> {
    const entries = Object.entries(fields);
    if (entries.length === 0) return;
    const cols: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of entries) {
      vals.push(RUN_JSON.includes(k) ? j(v) : (v ?? null));
      cols.push(`${k} = $${vals.length}`);
    }
    vals.push(runId);
    await this.exec(c, `UPDATE runs SET ${cols.join(", ")}, updated_at = now() WHERE id = $${vals.length}`, vals);
  }

  updateRun(runId: string, fields: RunFields): Promise<void> {
    return this.updateRunOn(this.pool, runId, fields);
  }

  /** Move a run to a new state. Every transition bumps state_seq; steps belong to one seq. */
  async transition(
    runId: string,
    state: string,
    reason: string | null = null,
    attempt: number | null = null,
    fields: RunFields = {},
    fromSeq?: number,
  ): Promise<boolean> {
    const t = now();
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      if (fromSeq !== undefined) {
        const row = await this.exec<{ state_seq: number }>(c, "SELECT state_seq FROM runs WHERE id = $1 FOR UPDATE", [runId]);
        if (row[0]?.state_seq !== fromSeq) {
          await c.query("ROLLBACK");
          return false;
        }
      }
      await this.updateRunOn(c, runId, { state, state_entered_at: t, ...fields });
      await c.query("UPDATE runs SET state_seq = state_seq + 1 WHERE id = $1", [runId]);
      await c.query("INSERT INTO run_states (run_id, state, at, reason, attempt) VALUES ($1, $2, $3, $4, $5)", [runId, state, t, reason, attempt]);
      await c.query("COMMIT");
      return true;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  states(runId: string): Promise<RunState[]> {
    return this.q<RunState>("SELECT state, at, reason, attempt FROM run_states WHERE run_id = $1 ORDER BY id", runId);
  }

  // ---- steps ----

  currentStep(run: Pick<Run, "id" | "state_seq">): Promise<Step | null> {
    return this.one<Step>("SELECT * FROM steps WHERE run_id = $1 AND state_seq = $2 ORDER BY try DESC LIMIT 1", run.id, run.state_seq);
  }

  async createStep(run: Pick<Run, "id" | "state" | "state_seq">, role: string | null, model: string | null, tryNo: number): Promise<Step> {
    const sid = `${run.id}-s${run.state_seq}-t${tryNo}`;
    await this.q(
      `INSERT INTO steps (id, run_id, state, state_seq, try, role, model, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending') ON CONFLICT DO NOTHING`,
      sid, run.id, run.state, run.state_seq, tryNo, role, model,
    );
    return (await this.getStep(sid))!;
  }

  getStep(stepId: string): Promise<Step | null> {
    return this.one<Step>("SELECT * FROM steps WHERE id = $1", stepId);
  }

  async updateStep(stepId: string, fields: StepFields): Promise<void> {
    const cols: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(fields)) {
      vals.push(STEP_JSON.includes(k) ? j(v) : (v ?? null));
      cols.push(`${k} = $${vals.length}`);
    }
    vals.push(stepId);
    await this.q(`UPDATE steps SET ${cols.join(", ")} WHERE id = $${vals.length}`, ...vals);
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

  stepsForRun(runId: string): Promise<Step[]> {
    return this.q<Step>("SELECT * FROM steps WHERE run_id = $1 ORDER BY created_at, try", runId);
  }

  runningSteps(factory: string): Promise<Step[]> {
    return this.q<Step>("SELECT s.* FROM steps s JOIN runs r ON r.id = s.run_id WHERE r.factory = $1 AND s.status = 'running'", factory);
  }

  recentSteps(factory: string, roles: string[], limit: number): Promise<StepOfRun[]> {
    return this.q<StepOfRun>(
      `SELECT s.*, r.issue_ref, r.ticket FROM steps s JOIN runs r ON r.id = s.run_id
       WHERE r.factory = $1 AND s.role = ANY($2::text[]) ORDER BY COALESCE(s.started_at, s.created_at) DESC, s.id LIMIT $3`,
      factory,
      roles,
      limit,
    );
  }

  // ---- effects (idempotency) ----

  effect(key: string): Promise<Effect | null> {
    return this.one<Effect>("SELECT * FROM effects WHERE key = $1", key);
  }

  async recordEffect(key: string, runId: string, kind: string, value: unknown): Promise<void> {
    await this.q("INSERT INTO effects (key, run_id, kind, value) VALUES ($1, $2, $3, $4) ON CONFLICT (key) DO NOTHING", key, runId, kind, j(value));
  }

  effectsForRun(runId: string, kind: string | null = null): Promise<Effect[]> {
    if (kind) return this.q<Effect>("SELECT * FROM effects WHERE run_id = $1 AND kind = $2 ORDER BY at", runId, kind);
    return this.q<Effect>("SELECT * FROM effects WHERE run_id = $1 ORDER BY at", runId);
  }

  // ---- chat ----

  async appendChatMessage(threadId: string, item: ChatHistoryItem, merge: ChatMessageMerge | null): Promise<void> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      // One save of a thread at a time, also when the message has no row yet: `merge` reads what the last one stored.
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`chat:${threadId}`]);
      let message: ChatHistoryItem["message"] | null = item.message;
      let rewrite: ChatHistoryItem["message"][] = [];
      if (merge) {
        const rows = await this.exec<{ message: ChatHistoryItem["message"] }>(c, "SELECT message FROM chat_messages WHERE thread_id = $1 ORDER BY seq", [threadId]);
        ({ message, rewrite } = merge(rows.map((r) => r.message), item.message));
      }
      for (const m of rewrite) {
        await c.query("UPDATE chat_messages SET message = $3 WHERE thread_id = $1 AND message_id = $2", [threadId, m.id, j(m)]);
      }
      if (message) {
        await c.query(
          `INSERT INTO chat_messages (thread_id, message_id, parent_id, message, run_config) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (thread_id, message_id) DO UPDATE SET parent_id = EXCLUDED.parent_id, message = EXCLUDED.message, run_config = EXCLUDED.run_config`,
          [threadId, item.message.id, item.parentId, j(message), item.runConfig === undefined ? null : j(item.runConfig)],
        );
      }
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  async chatMessages(threadId: string): Promise<ChatHistoryItem[]> {
    const rows = await this.q<{ parent_id: string | null; message: ChatHistoryItem["message"]; run_config: Dict | null }>(
      "SELECT parent_id, message, run_config FROM chat_messages WHERE thread_id = $1 ORDER BY seq", threadId,
    );
    return rows.map((r) => ({ parentId: r.parent_id, message: r.message, ...(r.run_config ? { runConfig: r.run_config } : {}) }));
  }

  async loadChatSessionBinding(threadId: string): Promise<Dict | null> {
    return (await this.one<{ binding: Dict }>("SELECT binding FROM chat_session_bindings WHERE thread_id = $1", threadId))?.binding ?? null;
  }

  async saveChatSessionBinding(threadId: string, binding: Dict): Promise<void> {
    await this.q(
      `INSERT INTO chat_session_bindings (thread_id, binding) VALUES ($1, $2)
       ON CONFLICT (thread_id) DO UPDATE SET binding = EXCLUDED.binding`,
      threadId, j(binding),
    );
  }

  async deleteChatSessionBinding(threadId: string): Promise<void> {
    await this.q("DELETE FROM chat_session_bindings WHERE thread_id = $1", threadId);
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
}
