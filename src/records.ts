/** Run records: the JSON that scripts/run-record.sh prints (schemas/run-record.schema.json). */

// Stage 3 moves these three state sets to src/engine.ts (orchestrator/engine.py:3); import them from there then.
export const AGENT_STATES: readonly string[] = ["TRIAGE", "PLAN", "IMPLEMENT", "VERIFY"];
export const WAIT_STATES: readonly string[] = ["NEEDS_INFO", "AWAIT_PLAN_APPROVAL"];
export const TERMINAL: readonly string[] = ["REJECTED", "ESCALATED"];

type Instant = Date | string | null;
type Json = unknown;

// Rows keep the database column names (snake_case), as orchestrator/db.py returns them.
export interface RunRow {
  id: string;
  issue_ref: string;
  ticket: Json;
  factory_version: string;
  state: string;
  work_order_id: string | null;
  plan: Json;
  verdict: Json;
  verdict_history: Json[] | null;
  fix_attempts: number;
  pr: { url?: string | null; number?: number | null; branch?: string | null; head_sha?: string | null; merged_at?: string | null; ci?: Json; done?: boolean } | null;
  created_at: Instant;
  updated_at: Instant;
}

export interface StepRow {
  id: string;
  role: string | null;
  model: string | null;
  models_used: string[] | null;
  state: string;
  status: string;
  try: number;
  error: string | null;
  transcripts: string[] | null;
  evidence: string[] | null;
  started_at: Instant;
  finished_at: Instant;
}

export interface RunStateRow {
  state: string;
  at: Instant;
  reason: string | null;
  attempt: number | null;
}

export interface EffectRow {
  value: Json;
}

/** The three database reads a run record needs (db.steps_for_run, db.states, db.effects_for_run). */
export interface RecordStore {
  stepsForRun(runId: string): Promise<StepRow[]>;
  states(runId: string): Promise<RunStateRow[]>;
  effectsForRun(runId: string, kind: string): Promise<EffectRow[]>;
}

/** The part of Config a run record uses (Config.agent_for_role). */
export interface AgentLookup {
  agentForRole(role: string): { name: string } | null | undefined;
}

function iso(v: Instant): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString() : v;
}

export async function build(run: RunRow, store: RecordStore, cfg?: AgentLookup | null): Promise<Record<string, unknown>> {
  const steps = await store.stepsForRun(run.id);
  const agents: Record<string, unknown>[] = [];
  const transcripts: string[] = [];
  const evidence: string[] = [];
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
      const agent = cfg ? cfg.agentForRole(s.role) : null;
      if (agent) a.agent = agent.name;
      agents.push(a);
    }
    transcripts.push(...(s.transcripts || []));
    evidence.push(...(s.evidence || []));
  }
  const pr = run.pr || {};
  let status: string;
  if (TERMINAL.includes(run.state) || (run.state === "OPEN_PR" && pr.done)) {
    status = "done";
  } else if (WAIT_STATES.includes(run.state)) {
    status = "waiting";
  } else if (run.state === "RECEIVED") {
    status = "queued";
  } else {
    status = AGENT_STATES.includes(run.state) || run.state === "OPEN_PR" ? "active" : "waiting";
  }
  const states = await store.states(run.id);
  const notifications = await store.effectsForRun(run.id, "notification");
  return {
    run_id: run.id,
    issue: run.issue_ref,
    ticket: run.ticket,
    factory_version: run.factory_version,
    status,
    superplane_work_order_id: run.work_order_id,
    states: states.map((s) => ({ state: s.state, at: iso(s.at), reason: s.reason, attempt: s.attempt })),
    agents,
    plan: run.plan,
    verdicts: { verifier: run.verdict, history: run.verdict_history || [] },
    fix_attempts: run.fix_attempts,
    pr: {
      url: pr.url ?? null,
      number: pr.number ?? null,
      branch: pr.branch ?? null,
      head_sha: pr.head_sha ?? null,
      merged_at: pr.merged_at ?? null,
      ci: pr.ci ?? null,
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
    notifications: notifications.map((e) => e.value),
    created_at: iso(run.created_at),
    updated_at: iso(run.updated_at),
  };
}
