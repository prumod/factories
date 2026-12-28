/**
 * Database and view tests for the server-filtered Runs list (`PgDb.newestRuns`, `runViews.runs`).
 * Requires FACTORY_TEST_DATABASE_URL (run via `apps/backend/test/with-postgres.sh`).
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterEach, describe, expect, test } from "vitest";

import type { RunStateClass } from "@factory/api";

import { PgDb } from "../src/db.js";
import { runPhase } from "../src/engine.js";
import { RUN_STATE_CLASS_NAMES, runViews, stateClass, stateClassFilter } from "../src/run-views.js";

const ADMIN_URL = process.env.FACTORY_TEST_DATABASE_URL;
const dbTest = ADMIN_URL ? test : test.skip;

const opened: Array<PgDb> = [];
const created: Array<string> = [];

async function freshDb(): Promise<{ db: PgDb; url: string }> {
  const name = `factory_runs_page_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  created.push(name);
  const target = new URL(ADMIN_URL!);
  target.pathname = `/${name}`;
  const db = new PgDb({ connectionString: target.toString() });
  opened.push(db);
  await db.migrate();
  return { db, url: target.toString() };
}

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  const names = created.splice(0);
  if (!ADMIN_URL || names.length === 0) return;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    for (const name of names) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
});

interface SeedRow {
  id: string;
  factory: string;
  issueNumber: number;
  state: string;
  createdAt: string;
  arrivalAt: string;
}

async function insertRuns(url: string, rows: ReadonlyArray<SeedRow>): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const row of rows) {
      await client.query(
        `INSERT INTO runs (id, factory, issue_ref, ticket, state, state_entered_at, arrival_at, factory_version, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6::timestamptz, $7::timestamptz, 'v1', $6::timestamptz)`,
        [
          row.id,
          row.factory,
          `acme/repo#${row.issueNumber}`,
          JSON.stringify({
            source: "github",
            ref: `acme/repo#${row.issueNumber}`,
            repo: "acme/repo",
            number: row.issueNumber,
            title: `Issue ${row.issueNumber}`,
            url: `https://example.test/acme/repo/issues/${row.issueNumber}`,
            body: "body",
            comments: [],
            labels: [],
          }),
          row.state,
          row.createdAt,
          row.arrivalAt,
        ],
      );
    }
  } finally {
    await client.end();
  }
}

describe("newestRuns: order, limit and server-side filters", () => {
  dbTest(
    "every limit returns the head of the same order across timestamp ties, microsecond differences and id tie-breaks",
    async () => {
      const { db, url } = await freshDb();
      const rows: Array<SeedRow> = [
        // Distinct created_at within the same millisecond (microsecond difference)
        {
          id: "run-us-2",
          factory: "alpha",
          issueNumber: 1,
          state: "DONE",
          createdAt: "2026-05-01T12:00:00.123456Z",
          arrivalAt: "2026-05-01T12:00:00.000000Z",
        },
        {
          id: "run-us-1",
          factory: "alpha",
          issueNumber: 2,
          state: "DONE",
          createdAt: "2026-05-01T12:00:00.123100Z",
          arrivalAt: "2026-05-01T12:00:00.000000Z",
        },
        // Identical created_at, broken by arrival_at DESC
        {
          id: "run-arr-b",
          factory: "alpha",
          issueNumber: 3,
          state: "DONE",
          createdAt: "2026-05-01T11:00:00.000000Z",
          arrivalAt: "2026-05-01T11:00:02.000000Z",
        },
        {
          id: "run-arr-a",
          factory: "alpha",
          issueNumber: 4,
          state: "DONE",
          createdAt: "2026-05-01T11:00:00.000000Z",
          arrivalAt: "2026-05-01T11:00:01.000000Z",
        },
        // Identical created_at AND arrival_at, broken by id ASC
        {
          id: "run-tie-a",
          factory: "alpha",
          issueNumber: 5,
          state: "DONE",
          createdAt: "2026-05-01T10:00:00.000000Z",
          arrivalAt: "2026-05-01T10:00:00.000000Z",
        },
        {
          id: "run-tie-b",
          factory: "alpha",
          issueNumber: 6,
          state: "DONE",
          createdAt: "2026-05-01T10:00:00.000000Z",
          arrivalAt: "2026-05-01T10:00:00.000000Z",
        },
        {
          id: "run-tie-c",
          factory: "alpha",
          issueNumber: 7,
          state: "DONE",
          createdAt: "2026-05-01T10:00:00.000000Z",
          arrivalAt: "2026-05-01T10:00:00.000000Z",
        },
      ];
      await insertRuns(url, rows);

      const expectedOrder = (await db.listRuns()).map((run) => run.id);
      const byLimit = await Promise.all(rows.map((_, index) => db.newestRuns({ limit: index + 1 })));
      const everything = await db.newestRuns({});

      expect(expectedOrder).toEqual([
        "run-us-2",
        "run-us-1",
        "run-arr-b",
        "run-arr-a",
        "run-tie-a",
        "run-tie-b",
        "run-tie-c",
      ]);
      expect(byLimit.map((page) => page.runs.map((run) => run.id))).toEqual(
        rows.map((_, index) => expectedOrder.slice(0, index + 1)),
      );
      expect(byLimit.map((page) => page.hasMore)).toEqual(rows.map((_, index) => index + 1 < rows.length));
      expect(everything.runs.map((run) => run.id)).toEqual(expectedOrder);
      expect(everything.hasMore).toBe(false);
    },
  );

  dbTest(
    "stateClassFilter in SQL agrees with stateClass() and runPhase() for known, unknown, and edge states",
    async () => {
      const { db, url } = await freshDb();
      const states = [
        "RECEIVED",
        "GRADE",
        "OPEN_PR",
        "triage",
        "implement",
        "a",
        "a0",
        "verify_step-2",
        "AWAIT_ANSWER",
        "AWAIT_GATE",
        "AWAIT_REVIEW",
        "PLANNING",
        "LEGACY_UNKNOWN_STATE",
        "STOPPED",
        "DONE",
        "REJECTED",
        "ESCALATED",
        "CANCELLED",
        "",
        "A",
        "Implement",
        "implement\n",
        "\nimplement",
        "implement ",
        "0stage",
        "_stage",
        "-stage",
        "implement.v2",
        "implement/sub",
        "ábc",
        "foo\r\n",
      ];
      await insertRuns(
        url,
        states.map((state, index) => ({
          id: `run-${String(index).padStart(2, "0")}`,
          factory: index % 2 === 0 ? "alpha" : "beta",
          issueNumber: index + 1,
          state,
          createdAt: `2026-05-01T10:${String(index).padStart(2, "0")}:00Z`,
          arrivalAt: `2026-05-01T10:${String(index).padStart(2, "0")}:00Z`,
        })),
      );

      const expectedClassFromEngine = (state: string): RunStateClass => {
        if (state === "STOPPED") return "stopped";
        if (state === "CANCELLED") return "cancelled";
        if (state === "REJECTED") return "rejected";
        if (state === "ESCALATED") return "escalated";
        if (state === "DONE") return "succeeded";
        return runPhase({ state }) === "waiting" ? "waiting" : "running";
      };

      const allRuns = await db.listRuns();
      const engineMismatches = allRuns
        .filter((run) => stateClass(run) !== expectedClassFromEngine(run.state))
        .map(
          (run) =>
            `${JSON.stringify(run.state)}: stateClass=${stateClass(run)} engine=${expectedClassFromEngine(run.state)}`,
        );
      const sqlMismatches: Array<string> = [];
      for (const klass of RUN_STATE_CLASS_NAMES) {
        const page = await db.newestRuns({ stateFilter: stateClassFilter(klass), limit: 100 });
        const sqlIds = page.runs.map((run) => run.id);
        const jsIds = allRuns.filter((run) => expectedClassFromEngine(run.state) === klass).map((run) => run.id);
        if (JSON.stringify(sqlIds) !== JSON.stringify(jsIds)) {
          sqlMismatches.push(`${klass}: sql=${JSON.stringify(sqlIds)} js=${JSON.stringify(jsIds)}`);
        }
      }

      expect(engineMismatches).toEqual([]);
      expect(sqlMismatches).toEqual([]);
    },
  );

  dbTest("server filters reach old runs beyond the first limit and report hasAnyRuns accurately", async () => {
    const { db, url } = await freshDb();
    const emptyUnfiltered = await db.newestRuns({ limit: 2 });
    const emptyFiltered = await db.newestRuns({
      factory: "alpha",
      stateFilter: stateClassFilter("escalated"),
      limit: 2,
    });

    await insertRuns(url, [
      {
        id: "old-match",
        factory: "beta",
        issueNumber: 1,
        state: "ESCALATED",
        createdAt: "2026-05-01T09:00:00Z",
        arrivalAt: "2026-05-01T09:00:00Z",
      },
      {
        id: "new-1",
        factory: "alpha",
        issueNumber: 2,
        state: "DONE",
        createdAt: "2026-05-01T10:01:00Z",
        arrivalAt: "2026-05-01T10:01:00Z",
      },
      {
        id: "new-2",
        factory: "alpha",
        issueNumber: 3,
        state: "DONE",
        createdAt: "2026-05-01T10:02:00Z",
        arrivalAt: "2026-05-01T10:02:00Z",
      },
    ]);

    const views = runViews(
      {
        factories: [
          { name: "alpha", redactor: { text: (text) => text }, definition: { workerForRole: () => null } },
          { name: "beta", redactor: { text: (text) => text }, definition: { workerForRole: () => null } },
        ],
        dataDir: "/nonexistent",
      },
      db,
    );
    const filteredHit = await views.runs({ factory: "beta", state: "escalated", limit: 2 });
    const filteredMiss = await views.runs({ factory: "alpha", state: "rejected", limit: 2 });

    expect(emptyUnfiltered.hasAnyRuns).toBe(false);
    expect(emptyFiltered.hasAnyRuns).toBe(false);
    expect(filteredHit.runs.map((run) => run.id)).toEqual(["old-match"]);
    expect(filteredHit.hasAnyRuns).toBe(true);
    expect(filteredHit.hasMore).toBe(false);
    expect(filteredMiss.runs).toEqual([]);
    expect(filteredMiss.hasAnyRuns).toBe(true);
  });

  dbTest("the list redacts each run as its own factory says", async () => {
    const { db, url } = await freshDb();
    const at = "2026-05-01T09:00:00Z";
    await insertRuns(url, [
      { id: "a", factory: "alpha", issueNumber: 1, state: "DONE", createdAt: at, arrivalAt: at },
      { id: "b", factory: "beta", issueNumber: 1, state: "DONE", createdAt: at, arrivalAt: at },
    ]);
    const factory = (name: string, text: (value: string) => string) => ({
      name,
      redactor: { text },
      definition: { workerForRole: () => null },
    });
    const views = runViews(
      {
        factories: [
          factory("alpha", (text) => text.replaceAll("Issue", "[REDACTED]")),
          factory("beta", (text) => text),
        ],
        dataDir: "/nonexistent",
      },
      db,
    );

    expect((await views.runs()).runs.map((run) => run.issue.title)).toEqual(["[REDACTED] 1", "Issue 1"]);
  });
});
