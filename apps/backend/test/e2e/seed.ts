/**
 * Runs for the Playwright suite (apps/browser/e2e): written into the suite's Postgres through the
 * backend's own PgDb, the way the engine writes them, with the timestamps the screen should show.
 * The suite's server never advances them (test/e2e/server.ts), so a test owns the state of its runs.
 */
import { PgDb } from "../../src/db.js";

export const REPO = "example-org/example-repo";
export const issueUrl = (n: number) => `https://github.com/${REPO}/issues/${n}`;
export const prUrl = (n: number) => `https://github.com/${REPO}/pull/${n}`;

/** One move of the state machine: the run entered `state` at `at`, as the engine records it in run_states. */
export interface SeedMove {
  state: string;
  at: Date;
  reason?: string;
  /** The step's try the move starts (the engine's `attempt`), when it records one. */
  attempt?: number;
}

export interface SeedRun {
  /** The issue's number in REPO. */
  number: number;
  title: string;
  /** A state of the machine (engine.ts), entered at `enteredAt`. Give it or `history`. */
  state?: string;
  /** When it reached `state`; defaults to now. */
  enteredAt?: Date;
  /** Every state the run entered after RECEIVED, in order; the last one is its state. */
  history?: SeedMove[];
  /** When the run started (entered RECEIVED). */
  startedAt: Date;
  /** The run's branch on REPO. */
  branch?: string;
  fixAttempts?: number;
  /** The PR's URL, once one is open. */
  prUrl?: string;
  /** For OPEN_PR: the PR's CI has finished (`pr.done`), so the run succeeded. */
  done?: boolean;
}

export class Seed {
  private readonly db: PgDb;

  /** Connects to the suite's database: FACTORY_TEST_DATABASE_URL, set by test/with-postgres.sh. */
  constructor(databaseUrl = process.env.FACTORY_TEST_DATABASE_URL) {
    if (!databaseUrl) throw new Error("FACTORY_TEST_DATABASE_URL is not set: run under apps/backend/test/with-postgres.sh");
    this.db = new PgDb({ connectionString: databaseUrl });
  }

  /** Remove every run, as a fresh factory has none. */
  async reset(): Promise<void> {
    await this.db.migrate();
    for (const table of ["effects", "steps", "run_states", "runs"]) await this.db.q(`DELETE FROM ${table}`);
  }

  /** Insert a run that went through `run.history` (or straight to `run.state`); returns its id. */
  async add(run: SeedRun): Promise<string> {
    const history = run.history ?? (run.state ? [{ state: run.state, at: run.enteredAt ?? new Date(), reason: "seeded" }] : null);
    if (!history) throw new Error("seed: give a run its state or its history");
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
      comments: [],
    };
    await this.db.createRun(id, ticket, "e2e", "e2e");
    await this.stampLatestState(id, run.startedAt);
    for (const move of history) {
      if (move.state === "RECEIVED") continue;
      await this.db.transition(id, move.state, move.reason ?? null, move.attempt ?? null);
      await this.stampLatestState(id, move.at);
    }
    const pr = run.prUrl ? { url: run.prUrl, number: Number(run.prUrl.split("/").pop()), done: run.done ?? false } : {};
    await this.db.updateRun(id, { fix_attempts: run.fixAttempts ?? 0, pr, branch: run.branch ?? null });
    const enteredAt = history.at(-1)!.state === "RECEIVED" ? run.startedAt : history.at(-1)!.at;
    await this.db.q("UPDATE runs SET created_at = $2, arrival_at = $2, state_entered_at = $3, updated_at = $3 WHERE id = $1", id, run.startedAt, enteredAt);
    return id;
  }

  /** What the engine does to a run: move it to `state` now. */
  async move(id: string, state: string, reason = "seeded"): Promise<void> {
    await this.db.transition(id, state, reason);
  }

  async close(): Promise<void> {
    await this.db.close();
  }

  /** Date the run's latest run_states row. */
  private async stampLatestState(id: string, at: Date): Promise<void> {
    await this.db.q("UPDATE run_states SET at = $2 WHERE run_id = $1 AND id = (SELECT max(id) FROM run_states WHERE run_id = $1)", id, at);
  }
}
