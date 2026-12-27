/**
 * Database and view tests for cursor-paged, server-filtered Runs list (`PgDb.listRunPage`, `runViews.runs`).
 * Requires FACTORY_TEST_DATABASE_URL (run via `apps/backend/test/with-postgres.sh`).
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterEach, describe, expect, test } from "vitest";

import type { RunStateClass } from "@factory/api";

import { PgDb } from "../src/db.js";
import { runPhase } from "../src/engine.js";
import {
  decodeRunCursor,
  encodeRunCursor,
  RUN_STATE_CLASS_NAMES,
  runViews,
  stateClass,
  stateClassFilter,
} from "../src/run-views.js";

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

describe("listRunPage cursor paging and server-side filtering", () => {
  dbTest("pages cleanly across timestamp ties, microsecond differences, and id tie-breaks", async () => {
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
    const collected: Array<string> = [];
    let cursor = undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await db.listRunPage({ limit: 2, cursor });
      collected.push(...page.runs.map((run) => run.id));
      if (!page.nextCursor) break;
      // Round-trip through wire encoding to verify microsecond fidelity.
      cursor = decodeRunCursor(encodeRunCursor(page.nextCursor)) ?? undefined;
    }

    expect(expectedOrder).toEqual([
      "run-us-2",
      "run-us-1",
      "run-arr-b",
      "run-arr-a",
      "run-tie-a",
      "run-tie-b",
      "run-tie-c",
    ]);
    expect(collected).toEqual(expectedOrder);
  });

  dbTest("cursor stays stable when new runs arrive between pages", async () => {
    const { db, url } = await freshDb();
    await insertRuns(url, [
      {
        id: "run-1",
        factory: "alpha",
        issueNumber: 1,
        state: "DONE",
        createdAt: "2026-05-01T10:01:00Z",
        arrivalAt: "2026-05-01T10:01:00Z",
      },
      {
        id: "run-2",
        factory: "alpha",
        issueNumber: 2,
        state: "DONE",
        createdAt: "2026-05-01T10:02:00Z",
        arrivalAt: "2026-05-01T10:02:00Z",
      },
      {
        id: "run-3",
        factory: "alpha",
        issueNumber: 3,
        state: "DONE",
        createdAt: "2026-05-01T10:03:00Z",
        arrivalAt: "2026-05-01T10:03:00Z",
      },
      {
        id: "run-4",
        factory: "alpha",
        issueNumber: 4,
        state: "DONE",
        createdAt: "2026-05-01T10:04:00Z",
        arrivalAt: "2026-05-01T10:04:00Z",
      },
    ]);

    const firstPage = await db.listRunPage({ limit: 2 });
    // Two brand-new runs arrive before the operator clicks "Load more".
    await insertRuns(url, [
      {
        id: "run-5",
        factory: "alpha",
        issueNumber: 5,
        state: "implement",
        createdAt: "2026-05-01T10:05:00Z",
        arrivalAt: "2026-05-01T10:05:00Z",
      },
      {
        id: "run-6",
        factory: "alpha",
        issueNumber: 6,
        state: "RECEIVED",
        createdAt: "2026-05-01T10:06:00Z",
        arrivalAt: "2026-05-01T10:06:00Z",
      },
    ]);
    const secondPage = await db.listRunPage({ limit: 2, cursor: firstPage.nextCursor ?? undefined });

    expect(firstPage.runs.map((run) => run.id)).toEqual(["run-4", "run-3"]);
    expect(secondPage.runs.map((run) => run.id)).toEqual(["run-2", "run-1"]);
    expect(secondPage.nextCursor).toBeNull();
  });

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
        const page = await db.listRunPage({ stateFilter: stateClassFilter(klass), limit: 100 });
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

  dbTest("server filters reach old runs beyond page 1 and report hasAnyRuns accurately", async () => {
    const { db, url } = await freshDb();
    const emptyUnfiltered = await db.listRunPage({ limit: 2 });
    const emptyFiltered = await db.listRunPage({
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
    expect(filteredHit.nextCursor).toBeNull();
    expect(filteredMiss.runs).toEqual([]);
    expect(filteredMiss.hasAnyRuns).toBe(true);
  });

  dbTest(
    "updatedSince returns changed older runs within refreshUntil while excluding unchanged rows and head rows",
    async () => {
      const { db, url } = await freshDb();
      await insertRuns(url, [
        {
          id: "run-1",
          factory: "alpha",
          issueNumber: 1,
          state: "STOPPED",
          createdAt: "2026-05-01T10:01:00Z",
          arrivalAt: "2026-05-01T10:01:00Z",
        },
        {
          id: "run-2",
          factory: "alpha",
          issueNumber: 2,
          state: "STOPPED",
          createdAt: "2026-05-01T10:02:00Z",
          arrivalAt: "2026-05-01T10:02:00Z",
        },
        {
          id: "run-3",
          factory: "alpha",
          issueNumber: 3,
          state: "DONE",
          createdAt: "2026-05-01T10:03:00Z",
          arrivalAt: "2026-05-01T10:03:00Z",
        },
        {
          id: "run-4",
          factory: "alpha",
          issueNumber: 4,
          state: "DONE",
          createdAt: "2026-05-01T10:04:00Z",
          arrivalAt: "2026-05-01T10:04:00Z",
        },
        {
          id: "run-5",
          factory: "alpha",
          issueNumber: 5,
          state: "DONE",
          createdAt: "2026-05-01T10:05:00Z",
          arrivalAt: "2026-05-01T10:05:00Z",
        },
      ]);
      // Put seeded updated_at in the past so only real subsequent mutations match updatedSince.
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await client.query("UPDATE runs SET updated_at = '2026-05-01T10:05:00Z'");
      } finally {
        await client.end();
      }

      const page1 = await db.listRunPage({ limit: 2 });
      const page2 = await db.listRunPage({ limit: 2, cursor: page1.nextCursor ?? undefined });
      // Now move run-2 (on page 2) and run-1 (older than page 2's refreshUntil) and run-5 (on page 1).
      await db.move("run-2", "CANCELLED", "operator cancelled");
      await db.move("run-1", "implement", "operator continued");
      await db.move("run-5", "implement", "moved on head");

      const polledBounded = await db.listRunPage({
        limit: 2,
        updatedSince: page2.syncedAt,
        refreshUntil: page2.nextCursor ?? undefined,
      });
      const polledUnbounded = await db.listRunPage({
        limit: 2,
        updatedSince: page2.syncedAt,
      });

      expect(polledBounded.runs.map((run) => run.id)).toEqual(["run-5", "run-4"]);
      expect(polledBounded.updatedRuns?.map((run) => ({ id: run.id, state: run.state }))).toEqual([
        { id: "run-2", state: "CANCELLED" },
      ]);
      expect(polledUnbounded.updatedRuns?.map((run) => ({ id: run.id, state: run.state }))).toEqual([
        { id: "run-2", state: "CANCELLED" },
        { id: "run-1", state: "implement" },
      ]);
    },
  );
});
