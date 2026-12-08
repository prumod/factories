/**
 * Per-Stage rework counts, stored in Postgres (issue #185): each Stage counts the send-backs to it, per run, in the same
 * transaction as the move that sends the work back. A refused move counts nothing. The escalation at a Stage's rework
 * limit runs through the engine: see blueprint-engine.test.ts.
 * Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { describe, expect } from "vitest";

import type { Ticket } from "../src/adapters/intake.js";
import { PgDb } from "../src/db.js";
import { usePostgres } from "./step-harness.js";

const FACTORY = "factory-test";
const { dbTest, freshDb } = usePostgres("rework-limit.test.ts");

function makeTicket(number: number): Ticket {
  return {
    source: "github",
    ref: `acme/api#${number}`,
    repo: "acme/api",
    number,
    title: "Add subtraction",
    body: "please do it",
    url: `https://example.test/acme/api/issues/${number}`,
    author: "alice",
    labels: ["factory"],
    state: "open",
    created_at: new Date(Date.now() - 60_000).toISOString(),
    comments: [],
  };
}

describe("rework counts per Stage", () => {
  dbTest("a Stage that no send-back has reached has a count of zero", async () => {
    const { db } = await freshDb();
    const run = await db.createRun("run-1", FACTORY, makeTicket(1), "v", "issue-assigned");
    expect(await db.reworkCount(run!.id, "implement")).toBe(0);
  });

  dbTest("a send-back adds one to the target Stage's count, and to no other Stage's", async () => {
    const { db } = await freshDb();
    const run = (await db.createRun("run-1", FACTORY, makeTicket(1), "v", "issue-assigned"))!;
    await db.transition(run.id, "implement", "entered", null, {}, undefined, [], null);
    expect(await db.transition(run.id, "verify", "checked", null, {}, undefined, [], "implement")).toBe(true);
    expect(await db.reworkCount(run.id, "implement")).toBe(1);
    expect(await db.reworkCount(run.id, "verify")).toBe(0);
    expect(await db.transition(run.id, "implement", "sent back again", null, {}, undefined, [], "implement")).toBe(
      true,
    );
    expect(await db.reworkCount(run.id, "implement")).toBe(2);
  });

  dbTest("a run's counts are its own: another run's Stage starts at zero", async () => {
    const { db } = await freshDb();
    const first = (await db.createRun("run-1", FACTORY, makeTicket(1), "v", "issue-assigned"))!;
    const second = (await db.createRun("run-2", FACTORY, makeTicket(2), "v", "issue-assigned"))!;
    await db.transition(first.id, "verify", "checked", null, {}, undefined, [], "implement");
    expect(await db.reworkCount(first.id, "implement")).toBe(1);
    expect(await db.reworkCount(second.id, "implement")).toBe(0);
  });

  dbTest("a move with no send-back leaves every count as it is", async () => {
    const { db } = await freshDb();
    const run = (await db.createRun("run-1", FACTORY, makeTicket(1), "v", "issue-assigned"))!;
    await db.transition(run.id, "verify", "checked", null, {}, undefined, [], "implement");
    await db.transition(run.id, "done", "finished", null, {}, undefined, [], null);
    expect(await db.reworkCount(run.id, "implement")).toBe(1);
    expect(await db.reworkCount(run.id, "done")).toBe(0);
  });

  dbTest("a send-back refused for a stale state_seq counts nothing and moves nothing", async () => {
    const { db } = await freshDb();
    const run = (await db.createRun("run-1", FACTORY, makeTicket(1), "v", "issue-assigned"))!;
    const stale = run.state_seq - 1;
    expect(await db.transition(run.id, "verify", "checked", null, {}, stale, [], "implement")).toBe(false);
    expect(await db.reworkCount(run.id, "implement")).toBe(0);
    expect((await db.getRun(run.id))!.state).toBe(run.state);
  });

  dbTest("the counts are stored in Postgres: a new connection to the same database reads them back", async () => {
    const { db, url } = await freshDb();
    const run = (await db.createRun("run-1", FACTORY, makeTicket(1), "v", "issue-assigned"))!;
    await db.transition(run.id, "verify", "checked", null, {}, undefined, [], "implement");
    const reopened = new PgDb({ connectionString: url });
    try {
      expect(await reopened.reworkCount(run.id, "implement")).toBe(1);
    } finally {
      await reopened.close();
    }
  });
});
