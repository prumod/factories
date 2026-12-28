import type { Ticket } from "../../src/adapters/intake.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { RECORD_ROLE } from "../../src/blueprint.js";
import type { Harness } from "../../src/config.js";
import { j, PgDb } from "../../src/db.js";
import type { AccessRequestRow, CitedLine, CodeHostConnection, ConnectionDraft, Registration } from "../../src/db.js";
import type { AttachmentKind, Grade, Phase } from "../../src/schedule.js";
import type { StakeCheck } from "../../src/stakes.js";
import { eventId } from "../../src/event-id.js";
import type { NewEvent } from "../../src/events.js";
import { pullRequestOpenedEvent, pushedEvent } from "../../src/push-broker.js";

const WAIT_CAUSE: Record<string, { stage: string; outcome: Record<string, unknown> }> = {
  AWAIT_GATE: {
    stage: "implement",
    outcome: { skill: "gate", gate: "Review", prompt: "Is the change ready?", outputs: "Review feedback" },
  },
  AWAIT_ANSWER: { stage: "triage", outcome: { skill: "question", prompt: "Which endpoint should it use?" } },
};

const STATE_ROLE: Record<string, string> = {
  triage: RECORD_ROLE.triage,
  plan: RECORD_ROLE.plan,
  implement: RECORD_ROLE.implement,
  verify: RECORD_ROLE.verify,
  grade: RECORD_ROLE.grade,
};

export const REPO = "example-org/example-repo";
export const issueUrl = (n: number) => `https://github.com/${REPO}/issues/${n}`;
export const prUrl = (n: number) => `https://github.com/${REPO}/pull/${n}`;

export interface SeedMove {
  state: string;
  at: Date;
  reason?: string;
  attempt?: number;
  tries?: Array<SeedTry>;
  baselineSha?: string | null;
}

export interface SeedTry {
  status: string;
  startedAt: Date;
  finishedAt?: Date;
  outcome?: Record<string, unknown>;
  error?: string;
  role?: string;
  model?: string;
  provider?: Harness;
  transcript?: string;
  stderr?: string;
  reattaches?: Array<Date>;
}

function withWaitCauses(history: Array<SeedMove>): Array<SeedMove> {
  const out: Array<SeedMove> = [];
  for (const move of history) {
    const cause = Object.hasOwn(WAIT_CAUSE, move.state) ? WAIT_CAUSE[move.state] : undefined;
    if (cause) {
      const before = new Date(move.at.getTime() - 1000);
      const done: SeedTry = { status: "succeeded", startedAt: before, finishedAt: before, outcome: cause.outcome };
      const prev = out.at(-1);
      const stage = prev && /^[a-z][a-z0-9_-]*$/.test(prev.state) ? prev.state : cause.stage;
      if (prev?.state === stage) {
        if (!(prev.tries ?? []).some((t) => t.status === "succeeded"))
          out[out.length - 1] = { ...prev, tries: [...(prev.tries ?? []), done] };
      } else {
        out.push({ state: stage, at: before, reason: "seeded", tries: [done] });
      }
    }
    out.push(move);
  }
  return out;
}

export interface SeedRun {
  number: number;
  factory?: string;
  automation?: string;
  title: string;
  historical?: boolean;
  comments?: Ticket["comments"];
  state?: string;
  enteredAt?: Date;
  history?: Array<SeedMove>;
  startedAt: Date;
  branch?: string;
  baseSha?: string;
  headSha?: string;
  fixAttempts?: number;
  plan?: Record<string, unknown>;
  prUrl?: string;
  done?: boolean;
  pushes?: Array<{ sha: string; at: Date }>;
  prOpenedAt?: Date;
  attachments?: Array<SeedStakeAttachment>;
  resumeState?: string | null;
}

export interface SeedStakeAttachment {
  stake: string;
  kind: AttachmentKind;
  rule: string;
  check: StakeCheck;
  attachedAt: Date;
  grade?: Grade;
  violationCount?: number;
  citedLines?: Array<CitedLine>;
  reason?: string;
}

export interface SeedStakeSchedule {
  factory?: string;
  stake: string;
  phase: Phase;
  stepIndex?: number;
  gapDays: number;
  easePercent: number;
  lapses: number;
  dueAt: Date;
  reviewedAt?: Date | null;
  contentHash?: string | null;
}

export class Seed {
  private readonly db: PgDb;
  private readonly dataDir: string | undefined;
  private readonly factory: string;

  constructor({
    databaseUrl = process.env.FACTORY_TEST_DATABASE_URL,
    dataDir,
    factory,
  }: {
    databaseUrl?: string;
    dataDir?: string;
    factory: string;
  }) {
    if (!databaseUrl)
      throw new Error("FACTORY_TEST_DATABASE_URL is not set: run under apps/backend/test/with-postgres.sh");
    this.db = new PgDb({ connectionString: databaseUrl });
    this.dataDir = dataDir;
    this.factory = factory;
  }

  async reset(): Promise<void> {
    await this.db.migrate();
    await this.db.q(
      "TRUNCATE foreman_follow_ups, run_threads, stake_attachments, stake_schedules, session_snapshot_releases, effects, events, incidents, steps, run_states, runs",
    );
  }

  async add(run: SeedRun): Promise<string> {
    const given =
      run.history ?? (run.state ? [{ state: run.state, at: run.enteredAt ?? new Date(), reason: "seeded" }] : null);
    if (!given) throw new Error("seed: give a run its state or its history");
    const history = withWaitCauses(given);
    if (run.done && history.at(-1)?.state !== "DONE") {
      history.push({ state: "DONE", at: history.at(-1)!.at });
    }
    const id = `run-e2e-${run.number}-${Math.random().toString(16).slice(2, 8)}`;
    const ref = `${REPO}#${run.number}`;
    const ticket = {
      source: "github",
      ref,
      repo: REPO,
      number: run.number,
      title: run.title,
      body: "",
      url: issueUrl(run.number),
      author: "alice",
      labels: [],
      created_at: run.startedAt.toISOString(),
      comments: run.comments ?? [],
    };
    await this.db.createRun(id, run.factory ?? this.factory, ticket, "e2e", run.automation ?? "e2e");
    await this.stampLatestState(id, run.startedAt);
    let prevState = "RECEIVED";
    for (const move of history) {
      if (move.state === "RECEIVED") continue;
      const fields =
        move.state === "STOPPED" || move.state === "ESCALATED" ? { resume_state: prevState } : { resume_state: null };
      await this.db.move(id, move.state, move.reason ?? null, move.attempt ?? null, fields);
      await this.stampLatestState(id, move.at);
      if (move.baselineSha !== undefined) {
        await this.db.q(
          "UPDATE run_states SET baseline_sha = $2 WHERE run_id = $1 AND id = (SELECT max(id) FROM run_states WHERE run_id = $1)",
          id,
          move.baselineSha,
        );
      }
      for (const [i, t] of (move.tries ?? []).entries()) await this.addTry(id, i + 1, t);
      prevState = move.state;
    }
    const pr: { url?: string; number?: number; done?: boolean } = run.prUrl
      ? { url: run.prUrl, number: Number(run.prUrl.split("/").pop()), done: run.done ?? false }
      : {};
    await this.db.updateRun(id, {
      fix_attempts: run.fixAttempts ?? 0,
      pr,
      branch: run.branch ?? null,
      ...(run.baseSha !== undefined ? { base_sha: run.baseSha } : {}),
      ...(run.headSha !== undefined ? { head_sha: run.headSha } : {}),
      ...(run.plan ? { plan: run.plan } : {}),
      ...(run.resumeState !== undefined ? { resume_state: run.resumeState } : {}),
    });
    if (run.historical) await this.db.q("UPDATE runs SET definition_format = NULL WHERE id = $1", id);
    const enteredAt = history.at(-1)!.state === "RECEIVED" ? run.startedAt : history.at(-1)!.at;
    for (const push of run.pushes ?? []) {
      if (!run.branch) throw new Error("seed: a push needs the run's branch");
      await this.recordEvent(id, pushedEvent(run.branch, push.sha), push.at);
    }
    if (run.prOpenedAt) {
      if (!run.prUrl) throw new Error("seed: an opened PR needs its prUrl");
      await this.recordEvent(id, pullRequestOpenedEvent(pr.number!, run.prUrl), run.prOpenedAt);
    }
    await this.db.q(
      "UPDATE runs SET created_at = $2, arrival_at = $2, state_entered_at = $3, updated_at = $3 WHERE id = $1",
      id,
      run.startedAt,
      enteredAt,
    );
    for (const a of run.attachments ?? []) {
      await this.db.q(
        `INSERT INTO stake_attachments (run_id, stake, kind, rule, stake_check, grade, violation_count, cited_lines, reason, attached_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        id,
        a.stake,
        a.kind,
        a.rule,
        j(a.check),
        a.grade ?? null,
        a.violationCount ?? null,
        a.citedLines ? j(a.citedLines) : null,
        a.reason ?? null,
        a.attachedAt,
      );
    }
    return id;
  }

  async stakeSchedule(s: SeedStakeSchedule): Promise<void> {
    await this.db.q(
      `INSERT INTO stake_schedules (factory, stake, phase, step_index, gap_days, ease_percent, lapses, due_at, reviewed_at, content_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (factory, stake) DO UPDATE SET
         phase = EXCLUDED.phase,
         step_index = EXCLUDED.step_index,
         gap_days = EXCLUDED.gap_days,
         ease_percent = EXCLUDED.ease_percent,
         lapses = EXCLUDED.lapses,
         due_at = EXCLUDED.due_at,
         reviewed_at = EXCLUDED.reviewed_at,
         content_hash = EXCLUDED.content_hash`,
      s.factory ?? this.factory,
      s.stake,
      s.phase,
      s.stepIndex ?? 0,
      s.gapDays,
      s.easePercent,
      s.lapses,
      s.dueAt,
      s.reviewedAt ?? null,
      s.contentHash ?? null,
    );
  }

  async move(id: string, state: string, reason = "seeded"): Promise<void> {
    await this.db.move(id, state, reason);
  }

  async ticketComments(id: string): Promise<Array<{ author: string; body: string; from_factory: boolean }>> {
    return ((await this.db.getRun(id))!.ticket.comments ?? []) as Array<{
      author: string;
      body: string;
      from_factory: boolean;
    }>;
  }

  async setPlan(id: string, plan: Record<string, unknown>): Promise<void> {
    await this.db.updateRun(id, { plan });
  }

  async issueComments(issue: number): Promise<Array<string>> {
    const rows = await this.db.q<{ value: { body: string } }>(
      "SELECT value FROM effects WHERE run_id = $1 AND kind = 'e2e-issue-comment' ORDER BY at, key",
      `issue#${issue}`,
    );
    return rows.map((r) => r.value.body);
  }

  async bindThread(id: string, factory: string, runId: string): Promise<void> {
    await this.db.q("INSERT INTO run_threads (id, factory, run_id) VALUES ($1, $2, $3)", id, factory, runId);
  }

  connections(): Promise<Array<CodeHostConnection>> {
    return this.db.codeHostConnections();
  }

  async agentRecorded(): Promise<boolean> {
    const rows = await this.db.q<{ agent_commands: Array<{ id: string | null }> }>(
      "SELECT agent_commands FROM steps WHERE status = 'running'",
    );
    return rows.some(
      (row) => row.agent_commands.length > 0 && row.agent_commands.every((command) => command.id !== null),
    );
  }

  async stepStatuses(): Promise<Array<string>> {
    return (await this.db.q<{ status: string }>("SELECT status FROM steps ORDER BY created_at, id")).map(
      (r) => r.status,
    );
  }

  async runState(runId: string): Promise<string | undefined> {
    return (await this.db.getRun(runId))?.state;
  }

  async workerSessions(runId: string) {
    return (await this.db.stepsForRun(runId)).map((step) => {
      const path = step.transcripts?.[0];
      const firstLine = path ? readFileSync(path, "utf8").split("\n")[0] : undefined;
      return {
        stage: step.state,
        sandbox: step.sandbox_id,
        session: firstLine ? JSON.parse(firstLine).session_id : null,
      };
    });
  }

  registrations(): Promise<Array<Registration>> {
    return this.db.registrations();
  }

  drafts(): Promise<Array<ConnectionDraft>> {
    return this.db.q<ConnectionDraft>("SELECT id, owner_login, expires_at FROM connection_drafts ORDER BY id");
  }

  async addDraft(id: string, ownerLogin: string, expiresAt: Date): Promise<void> {
    await this.db.addConnectionDraft({ id, owner_login: ownerLogin, expires_at: expiresAt });
  }

  async clearRegistrations(): Promise<void> {
    await this.db.q("DELETE FROM registrations");
  }

  accessRequests(): Promise<Array<AccessRequestRow>> {
    return this.db.accessRequests();
  }

  async clearAccessRequests(): Promise<void> {
    await this.db.q("DELETE FROM access_requests");
  }

  async close(): Promise<void> {
    await this.db.close();
  }

  private async addTry(id: string, tryNo: number, t: SeedTry): Promise<void> {
    const run = (await this.db.getRun(id))!;
    const role = t.role ?? STATE_ROLE[run.state.toLowerCase()] ?? null;
    const step = (await this.db.createStep(run, role, t.model ?? "e2e-model-small", tryNo, t.provider ?? "claude"))!;
    let paths: Array<string> = [];
    if (t.transcript !== undefined) {
      if (!this.dataDir) throw new Error("seed: a try with a transcript needs the Seed's dataDir");
      const dir = join(this.dataDir, "runs", id, "transcripts");
      mkdirSync(dir, { recursive: true });
      paths = [join(dir, `${step.id}-${role}.jsonl`)];
      writeFileSync(paths[0]!, t.transcript);
      if (t.stderr !== undefined) {
        paths.push(join(dir, `${step.id}-${role}.stderr.txt`));
        writeFileSync(paths[1]!, t.stderr);
      }
    }
    await this.db.q(
      `UPDATE steps
       SET status = $2, created_at = $3, started_at = $4, finished_at = $5, outcome = $6, error = $7, transcripts = $8,
           reattaches = $9
       WHERE id = $1`,
      step.id,
      t.status,
      t.startedAt,
      t.startedAt,
      t.finishedAt ?? null,
      JSON.stringify(t.outcome ?? null),
      t.error ?? null,
      JSON.stringify(paths),
      t.reattaches ?? [],
    );
  }

  private async recordEvent(runId: string, event: NewEvent, at: Date): Promise<void> {
    await this.db.updateRun(runId, {}, [event]);
    await this.db.q("UPDATE events SET created_at = $2 WHERE id = $1", eventId(runId, event.kind, event.subject), at);
  }

  private async stampLatestState(id: string, at: Date): Promise<void> {
    await this.db.q(
      "UPDATE run_states SET at = $2 WHERE run_id = $1 AND id = (SELECT max(id) FROM run_states WHERE run_id = $1)",
      id,
      at,
    );
  }
}
