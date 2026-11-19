/**
 * Runs for the Playwright suite (apps/browser/e2e): written into the suite's Postgres through the
 * backend's own PgDb, the way the engine writes them, with the timestamps the screen should show.
 * The suite's server never advances them (test/e2e/server.ts), so a test owns the state of its runs.
 */
import { PgDb } from "../../src/db.js";

export const REPO = "example-org/example-repo";
export const issueUrl = (n: number) => `https://github.com/${REPO}/issues/${n}`;
export const prUrl = (n: number) => `https://github.com/${REPO}/pull/${n}`;

export interface SeedRun {
  /** The issue's number in REPO. */
  number: number;
  title: string;
  /** A state of the machine (engine.ts). */
  state: string;
  /** When the run started. */
  startedAt: Date;
  /** When it reached its state; defaults to now. */
  enteredAt?: Date;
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

  /** Insert a run in `run.state`; returns its id. */
  async add(run: SeedRun): Promise<string> {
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
    if (run.state !== "RECEIVED") await this.db.transition(id, run.state, "seeded");
    const pr = run.prUrl ? { url: run.prUrl, number: Number(run.prUrl.split("/").pop()), done: run.done ?? false } : {};
    await this.db.updateRun(id, { fix_attempts: run.fixAttempts ?? 0, pr });
    await this.stamp(id, run.startedAt, run.enteredAt ?? new Date());
    return id;
  }

  /** What the engine does to a run: move it to `state` now. */
  async move(id: string, state: string, reason = "seeded"): Promise<void> {
    await this.db.transition(id, state, reason);
  }

  async close(): Promise<void> {
    await this.db.close();
  }

  private async stamp(id: string, startedAt: Date, enteredAt: Date): Promise<void> {
    await this.db.q("UPDATE runs SET created_at = $2, arrival_at = $2, state_entered_at = $3, updated_at = $3 WHERE id = $1", id, startedAt, enteredAt);
    await this.db.q("UPDATE run_states SET at = $2 WHERE run_id = $1 AND id = (SELECT max(id) FROM run_states WHERE run_id = $1)", id, enteredAt);
  }
}
