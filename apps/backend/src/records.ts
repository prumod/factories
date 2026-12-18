/** Run records: the JSON that scripts/run-record.sh prints (schemas/run-record.schema.json). */

import type { EventKind } from "./events.js";
import { runPhase } from "./engine.js";
import type { AttachmentKind, Grade } from "./schedule.js";

type Instant = Date | string | null;

// Rows keep the database column names (snake_case), as orchestrator/db.py returns them.
export interface RunRow {
  id: string;
  factory: string;
  issue_ref: string;
  ticket: unknown;
  factory_version: string;
  state: string;
  plan: unknown;
  verdict: unknown;
  verdict_history: Array<unknown> | null;
  fix_attempts: number;
  pr: {
    url?: string | null;
    number?: number | null;
    branch?: string | null;
    head_sha?: string | null;
    merged_at?: string | null;
    merge_commit_sha?: string;
    merged_by?: string | null;
    risk?: unknown;
    ci?: unknown;
    done?: boolean;
  } | null;
  created_at: Instant;
  updated_at: Instant;
}

export interface StepRow {
  id: string;
  role: string | null;
  model: string | null;
  models_used: Array<string> | null;
  state: string;
  status: string;
  try: number;
  error: string | null;
  transcripts: Array<string> | null;
  evidence: Array<string> | null;
  started_at: Instant;
  finished_at: Instant;
}

export interface RunStateRow {
  state: string;
  at: Instant;
  reason: string | null;
  attempt: number | null;
}

export interface EventPayloadRow {
  payload: unknown;
}

export interface AttachmentRow {
  run_id: string;
  stake: string;
  kind: AttachmentKind;
  grade: Grade | null;
  violation_count: number | null;
  cited_lines: Array<{ path: string; line: number }> | null;
  reason: string | null;
}

/** The database reads a run record needs. */
export interface RecordStore {
  stepsForRun(runId: string): Promise<Array<StepRow>>;
  states(runId: string): Promise<Array<RunStateRow>>;
  eventsForRun(runId: string, kind: EventKind): Promise<Array<EventPayloadRow>>;
  attachmentsForRun(runId: string): Promise<Array<AttachmentRow>>;
}

/** The part of Config a run record uses (Config.agent_for_role). */
export interface AgentLookup {
  workerForRole(role: string): { name: string } | null | undefined;
}

function iso(v: Instant): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString() : v;
}

export async function build(
  run: RunRow,
  store: RecordStore,
  cfg?: AgentLookup | null,
): Promise<Record<string, unknown>> {
  const steps = await store.stepsForRun(run.id);
  const agents: Array<Record<string, unknown>> = [];
  const transcripts: Array<string> = [];
  const evidence: Array<string> = [];
  for (const s of steps) {
    if (s.role) {
      const a: Record<string, unknown> = {
        role: s.role,
        model: s.model,
        models_used: s.models_used || [],
        state: s.state,
        step_id: s.id,
        status: s.status,
      };
      const agent = cfg ? cfg.workerForRole(s.role) : null;
      if (agent) a.agent = agent.name;
      agents.push(a);
    }
    transcripts.push(...(s.transcripts || []));
    evidence.push(...(s.evidence || []));
  }
  const pr = run.pr || {};
  const status = runPhase(run);
  const states = await store.states(run.id);
  const notifications = await store.eventsForRun(run.id, "notification");
  const attachments = await store.attachmentsForRun(run.id);
  return {
    run_id: run.id,
    factory: run.factory,
    issue: run.issue_ref,
    ticket: run.ticket,
    factory_version: run.factory_version,
    status,
    states: states.map((s) => ({ state: s.state, at: iso(s.at), reason: s.reason, attempt: s.attempt })),
    agents,
    plan: run.plan,
    verdicts: { verifier: run.verdict, history: run.verdict_history || [] },
    fix_attempts: run.fix_attempts,
    attachments: attachments.map((a) => ({
      run_id: a.run_id,
      stake: a.stake,
      kind: a.kind,
      ...(a.grade === null
        ? {}
        : { grade: a.grade, violation_count: a.violation_count, cited_lines: a.cited_lines ?? [], reason: a.reason }),
    })),
    pr: {
      url: pr.url ?? null,
      number: pr.number ?? null,
      branch: pr.branch ?? null,
      head_sha: pr.head_sha ?? null,
      merged_at: pr.merged_at ?? null,
      ...(pr.merge_commit_sha ? { merge_commit_sha: pr.merge_commit_sha, merged_by: pr.merged_by ?? null } : {}),
      ci: pr.ci ?? null,
      ...(pr.risk ? { risk: pr.risk } : {}),
    },
    steps: steps.map((s) => ({
      id: s.id,
      state: s.state,
      try: s.try,
      status: s.status,
      error: s.error,
      started_at: iso(s.started_at),
      finished_at: iso(s.finished_at),
    })),
    transcripts,
    evidence,
    notifications: notifications.map((e) => e.payload),
    created_at: iso(run.created_at),
    updated_at: iso(run.updated_at),
  };
}
