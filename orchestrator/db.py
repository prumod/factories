"""Postgres persistence: runs, state transitions, steps and idempotent effects."""
from __future__ import annotations

import json
import os
import threading
from datetime import datetime, timezone

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb


SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  issue_ref TEXT NOT NULL UNIQUE,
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
  work_order_id TEXT,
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
  dispatches INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  dispatched_at TIMESTAMPTZ,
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
"""

RUN_JSON = ("ticket", "plan", "verdict", "verdict_history", "feedback", "pr")

_local = threading.local()


def connect_args() -> dict:
    """FACTORY_DATABASE_URL when set; otherwise the compose database with the generated password."""
    url = os.environ.get("FACTORY_DATABASE_URL")
    if url:
        return {"conninfo": url}
    secrets_dir = os.environ.get("FACTORY_SECRETS_DIR", "/run/factory-secrets")
    pw_file = os.path.join(secrets_dir, "postgres-password")
    with open(pw_file) as f:
        return {"host": "postgres", "port": 5432, "dbname": "factory",
                "user": "postgres", "password": f.read().strip()}


def conn() -> psycopg.Connection:
    c = getattr(_local, "conn", None)
    if c is None or c.closed:
        c = psycopg.connect(**connect_args(), autocommit=True, row_factory=dict_row)
        _local.conn = c
    return c


def q(sql: str, *args) -> list[dict]:
    with conn().cursor() as cur:
        cur.execute(sql, args)
        return cur.fetchall() if cur.description else []


def one(sql: str, *args) -> dict | None:
    rows = q(sql, *args)
    return rows[0] if rows else None


def migrate() -> None:
    with conn().cursor() as cur:
        cur.execute("SELECT pg_advisory_lock(4242)")
        try:
            cur.execute(SCHEMA)
        finally:
            cur.execute("SELECT pg_advisory_unlock(4242)")


def now() -> datetime:
    return datetime.now(timezone.utc)


def j(v) -> Jsonb:
    return Jsonb(v)


# ---- runs ----

def create_run(run_id: str, ticket: dict, version: str, automation: str) -> dict | None:
    """Insert a RECEIVED run for a ticket; None when the issue already has a run."""
    t = now()
    rows = q(
        """INSERT INTO runs (id, issue_ref, ticket, state, state_seq, state_entered_at, arrival_at, factory_version, automation)
           VALUES (%s, %s, %s, 'RECEIVED', 1, %s, %s, %s, %s) ON CONFLICT (issue_ref) DO NOTHING RETURNING id""",
        run_id, ticket["ref"], j(ticket), t, ticket["created_at"], version, automation,
    )
    if not rows:
        return None
    q("INSERT INTO run_states (run_id, state, at, reason) VALUES (%s, 'RECEIVED', %s, 'labelled issue')", run_id, t)
    return get_run(run_id)


def get_run(run_id: str) -> dict | None:
    return one("SELECT * FROM runs WHERE id = %s", run_id)


def run_for_issue(ref: str) -> dict | None:
    return one("SELECT * FROM runs WHERE issue_ref = %s", ref)


def run_for_work_order(wo_id: str) -> dict | None:
    return one("SELECT * FROM runs WHERE work_order_id = %s", wo_id)


def open_runs() -> list[dict]:
    return q("""SELECT * FROM runs WHERE state NOT IN ('REJECTED', 'ESCALATED')
                AND NOT (state = 'OPEN_PR' AND COALESCE(pr->>'done', 'false') = 'true')
                ORDER BY arrival_at, created_at""")


def update_run(run_id: str, **fields) -> None:
    if not fields:
        return
    cols, vals = [], []
    for k, v in fields.items():
        cols.append(f"{k} = %s")
        vals.append(j(v) if k in RUN_JSON else v)
    q(f"UPDATE runs SET {', '.join(cols)}, updated_at = now() WHERE id = %s", *vals, run_id)


def transition(run_id: str, state: str, reason: str | None = None, attempt: int | None = None, **fields) -> None:
    """Move a run to a new state. Every transition bumps state_seq; steps belong to one seq."""
    t = now()
    with conn().transaction():
        update_run(run_id, state=state, state_entered_at=t, **fields)
        q("UPDATE runs SET state_seq = state_seq + 1 WHERE id = %s", run_id)
        q("INSERT INTO run_states (run_id, state, at, reason, attempt) VALUES (%s, %s, %s, %s, %s)",
          run_id, state, t, reason, attempt)


def states(run_id: str) -> list[dict]:
    return q("SELECT state, at, reason, attempt FROM run_states WHERE run_id = %s ORDER BY id", run_id)


# ---- steps ----

def current_step(run: dict) -> dict | None:
    return one("SELECT * FROM steps WHERE run_id = %s AND state_seq = %s ORDER BY try DESC LIMIT 1",
               run["id"], run["state_seq"])


def create_step(run: dict, role: str | None, model: str | None, try_no: int) -> dict:
    sid = f"{run['id']}-s{run['state_seq']}-t{try_no}"
    q("""INSERT INTO steps (id, run_id, state, state_seq, try, role, model, status)
         VALUES (%s, %s, %s, %s, %s, %s, %s, 'pending') ON CONFLICT DO NOTHING""",
      sid, run["id"], run["state"], run["state_seq"], try_no, role, model)
    return get_step(sid)


def get_step(step_id: str) -> dict | None:
    return one("SELECT * FROM steps WHERE id = %s", step_id)


def update_step(step_id: str, **fields) -> None:
    cols, vals = [], []
    for k, v in fields.items():
        cols.append(f"{k} = %s")
        vals.append(j(v) if k in ("outcome", "models_used", "transcripts", "evidence") else v)
    q(f"UPDATE steps SET {', '.join(cols)} WHERE id = %s", *vals, step_id)


def claim_step(step_id: str) -> bool:
    """Atomically move a step to running. False when someone else already started it."""
    return bool(q("""UPDATE steps SET status = 'running', started_at = now()
                     WHERE id = %s AND status IN ('pending', 'dispatched') RETURNING id""", step_id))


def steps_for_run(run_id: str) -> list[dict]:
    return q("SELECT * FROM steps WHERE run_id = %s ORDER BY created_at, try", run_id)


def running_steps() -> list[dict]:
    return q("SELECT * FROM steps WHERE status = 'running'")


# ---- effects (idempotency) ----

def effect(key: str) -> dict | None:
    return one("SELECT * FROM effects WHERE key = %s", key)


def record_effect(key: str, run_id: str, kind: str, value) -> None:
    q("INSERT INTO effects (key, run_id, kind, value) VALUES (%s, %s, %s, %s) ON CONFLICT (key) DO NOTHING",
      key, run_id, kind, j(value))


def effects_for_run(run_id: str, kind: str | None = None) -> list[dict]:
    if kind:
        return q("SELECT * FROM effects WHERE run_id = %s AND kind = %s ORDER BY at", run_id, kind)
    return q("SELECT * FROM effects WHERE run_id = %s ORDER BY at", run_id)


def dumps(v) -> str:
    return json.dumps(v, default=str)
