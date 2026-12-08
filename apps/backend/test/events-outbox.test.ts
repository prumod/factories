/**
 * The events outbox against a real Postgres (test/with-postgres.sh): a fact lands in the same transaction as the
 * change that caused it, and the dispatcher delivers it at least once to idempotent subscribers.
 */
import { describe, expect } from "vitest";

import type { Ticket } from "../src/adapters/intake.js";
import type { PgDb, Run } from "../src/db.js";
import { eventId } from "../src/event-id.js";
import { createEventBus, dispatchPending } from "../src/events.js";
import type { EventRow } from "../src/events.js";
import { usePostgres } from "./step-harness.js";

const { dbTest, freshDb } = usePostgres("events-outbox.test.ts");
const FACTORY = "factory-test";
let issueNo = 0;

async function newRun(db: PgDb, factory = FACTORY): Promise<Run> {
  const n = ++issueNo;
  const ticket: Ticket = {
    source: "github",
    ref: `acme/api#${n}`,
    repo: "acme/api",
    number: n,
    title: `issue ${n}`,
    body: "b",
    url: `https://example.test/acme/api/issues/${n}`,
    author: "alice",
    labels: ["factory"],
    state: "open",
    created_at: new Date().toISOString(),
    comments: [],
  };
  return (await db.createRun(`run-${n}`, factory, ticket, "v", "x", null))!;
}

const pushed = (sha: string) => ({ kind: "pushed" as const, subject: sha, payload: { branch: "factory/1", sha } });

describe("the events table", () => {
  dbTest("only the defined kinds are accepted", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    for (const kind of ["pr_opened", "pushed", "merged", "closed_unmerged", "notification"]) {
      await db.q("INSERT INTO events (id, run_id, kind) VALUES ($1, $2, $3)", eventId(run.id, kind, "s"), run.id, kind);
    }
    await expect(
      db.q("INSERT INTO events (id, run_id, kind) VALUES ($1, $2, 'bogus')", eventId(run.id, "bogus", "s"), run.id),
    ).rejects.toThrow(/events_kind_check/);
  });

  dbTest("a row starts pending, with no attempts and no error", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    await db.updateRun(run.id, {}, [pushed("a1")]);
    expect(await db.eventsForRun(run.id)).toMatchObject([
      {
        id: eventId(run.id, "pushed", "a1"),
        run_id: run.id,
        kind: "pushed",
        payload: { branch: "factory/1", sha: "a1" },
        delivered_at: null,
        attempts: 0,
        last_error: null,
      },
    ]);
  });
});

describe("transactional atomicity", () => {
  dbTest("updateRun writes its fields and its events together", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    await db.updateRun(run.id, { head_sha: "a1" }, [pushed("a1")]);
    expect((await db.getRun(run.id))!.head_sha).toBe("a1");
    expect(await db.eventsForRun(run.id, "pushed")).toHaveLength(1);
  });

  dbTest("an event that cannot be written rolls the run's fields back", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    await expect(
      db.updateRun(run.id, { head_sha: "a1" }, [{ kind: "bogus" as never, subject: "x", payload: {} }]),
    ).rejects.toThrow();
    expect((await db.getRun(run.id))!.head_sha).toBeNull();
    expect(await db.eventsForRun(run.id)).toEqual([]);
  });

  dbTest("a move writes its events; a refused move (the run moved on) writes none", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    const event = {
      kind: "notification" as const,
      subject: "ESCALATED:",
      payload: { event: "ESCALATED", message: "m" },
    };
    expect(await db.transition(run.id, "ESCALATED", "r", null, {}, run.state_seq + 5, [event])).toBe(false);
    expect(await db.eventsForRun(run.id)).toEqual([]);
    expect(await db.transition(run.id, "ESCALATED", "r", null, {}, run.state_seq, [event])).toBe(true);
    expect((await db.getRun(run.id))!.state).toBe("ESCALATED");
    expect(await db.eventsForRun(run.id, "notification")).toHaveLength(1);
  });

  dbTest("a failing event rolls the move back too", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    await expect(
      db.transition(run.id, "ESCALATED", "r", null, {}, run.state_seq, [
        { kind: "bogus" as never, subject: "x", payload: {} },
      ]),
    ).rejects.toThrow();
    const after = (await db.getRun(run.id))!;
    expect([after.state, after.state_seq]).toEqual([run.state, run.state_seq]);
    expect(await db.states(run.id)).toHaveLength(1);
  });

  dbTest("a finished Revert writes its pushed event with its move; a wrong token writes nothing", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    const pending = {
      token: "t1",
      sha: "b2",
      expected_head: "a1",
      branch: "factory/1",
      state_seq: run.state_seq,
      move: { state: "triage", reason: "revert", attempt: null, fields: {} },
    };
    expect(await db.claimRevert(run.id, run.state_seq, pending)).toBe(true);
    const event = { kind: "pushed" as const, subject: "revert:t1", payload: { branch: "factory/1", sha: "b2" } };
    expect(await db.finishRevert(run.id, "other", event)).toBe(false);
    expect(await db.eventsForRun(run.id)).toEqual([]);
    expect(await db.finishRevert(run.id, "t1", event)).toBe(true);
    expect(await db.eventsForRun(run.id, "pushed")).toHaveLength(1);
    expect((await db.getRun(run.id))!.head_sha).toBe("b2");
  });

  dbTest("recording the same fact twice keeps one row, the first", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    await db.updateRun(run.id, {}, [{ kind: "pr_opened", subject: "7", payload: { number: 7, url: "first" } }]);
    await db.updateRun(run.id, {}, [{ kind: "pr_opened", subject: "7", payload: { number: 7, url: "second" } }]);
    expect(await db.eventsForRun(run.id)).toMatchObject([{ payload: { url: "first" } }]);
  });
});

describe("the dispatcher", () => {
  const redact = (text: string) => text.replaceAll("tok-secret", "[REDACTED]");

  dbTest("delivers a pending event to its subscriber and sets delivered_at", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    await db.updateRun(run.id, {}, [pushed("a1")]);
    const seen: Array<EventRow> = [];
    const bus = createEventBus({ pushed: async (event) => void seen.push(event) });
    expect(await dispatchPending(db, bus, FACTORY, redact)).toBe(1);
    expect(seen.map((e) => e.id)).toEqual([eventId(run.id, "pushed", "a1")]);
    expect((await db.eventsForRun(run.id))[0]!.delivered_at).toBeInstanceOf(Date);
  });

  dbTest(
    "a failing subscriber counts an attempt and keeps the redacted error; the event retries until it succeeds",
    async () => {
      const { db } = await freshDb();
      const run = await newRun(db);
      await db.updateRun(run.id, {}, [pushed("a1")]);
      let failures = 2;
      const calls: Array<string> = [];
      const bus = createEventBus({
        pushed: async (event) => {
          calls.push(event.id);
          if (failures-- > 0) throw new Error("slack down: tok-secret");
        },
      });
      await dispatchPending(db, bus, FACTORY, redact);
      let [row] = await db.eventsForRun(run.id);
      expect(row).toMatchObject({ attempts: 1, delivered_at: null, last_error: "slack down: [REDACTED]" });
      await dispatchPending(db, bus, FACTORY, redact);
      [row] = await db.eventsForRun(run.id);
      expect(row).toMatchObject({ attempts: 2, delivered_at: null });
      await dispatchPending(db, bus, FACTORY, redact);
      [row] = await db.eventsForRun(run.id);
      expect(row!.delivered_at).toBeInstanceOf(Date);
      expect(row!.attempts).toBe(2);
      expect(calls).toEqual(Array(3).fill(eventId(run.id, "pushed", "a1")));
    },
  );

  dbTest("one failing event does not hold back the others", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    await db.updateRun(run.id, {}, [pushed("a1"), pushed("a2")]);
    const bus = createEventBus({
      pushed: async (event) => {
        if (event.payload.sha === "a1") throw new Error("no");
      },
    });
    await dispatchPending(db, bus, FACTORY, redact);
    const rows = await db.eventsForRun(run.id);
    expect(rows.map((r) => [r.payload.sha, r.delivered_at !== null, r.attempts])).toEqual([
      ["a1", false, 1],
      ["a2", true, 0],
    ]);
  });

  dbTest("a delivered event is not delivered again", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    await db.updateRun(run.id, {}, [pushed("a1")]);
    let calls = 0;
    const bus = createEventBus({ pushed: async () => void calls++ });
    await dispatchPending(db, bus, FACTORY, redact);
    expect(await dispatchPending(db, bus, FACTORY, redact)).toBe(0);
    expect(calls).toBe(1);
  });

  dbTest("redelivery after a crash between the subscriber and delivered_at has one net effect", async () => {
    const { db } = await freshDb();
    const run = await newRun(db);
    await db.updateRun(run.id, {}, [pushed("a1")]);
    const applied = new Set<string>();
    const bus = createEventBus({ pushed: async (event) => void applied.add(event.id) });
    const crashing = Object.create(db) as PgDb;
    crashing.markEventDelivered = async () => {
      throw new Error("crash before delivered_at");
    };
    await expect(dispatchPending(crashing, bus, FACTORY, redact)).rejects.toThrow("crash");
    expect((await db.eventsForRun(run.id))[0]!.delivered_at).toBeNull();
    await dispatchPending(db, bus, FACTORY, redact);
    expect([...applied]).toEqual([eventId(run.id, "pushed", "a1")]);
    expect((await db.eventsForRun(run.id))[0]!.delivered_at).toBeInstanceOf(Date);
  });

  dbTest("an event no subscriber wants is delivered, and another factory's events are left alone", async () => {
    const { db } = await freshDb();
    const mine = await newRun(db);
    const theirs = await newRun(db, "second");
    await db.updateRun(mine.id, {}, [pushed("a1")]);
    await db.updateRun(theirs.id, {}, [pushed("b1")]);
    await dispatchPending(db, createEventBus({}), FACTORY, redact);
    expect((await db.eventsForRun(mine.id))[0]!.delivered_at).toBeInstanceOf(Date);
    expect((await db.eventsForRun(theirs.id))[0]!.delivered_at).toBeNull();
  });
});

describe("the effects migration", () => {
  dbTest(
    "copies push, pull_request and notification effects into delivered events, once, and keeps the effects",
    async () => {
      const { db } = await freshDb();
      const run = await newRun(db);
      const at = "2026-01-02T03:04:05Z";
      const rows: Array<[string, string, unknown]> = [
        [`${run.id}:push:a1`, "push", { branch: "factory/1", sha: "a1" }],
        [`${run.id}:revert:t1`, "push", { branch: "factory/1", sha: "a0" }],
        [`${run.id}:pull_request:7`, "pull_request", { number: 7, url: "https://example.test/pull/7" }],
        [`${run.id}:notify:ESCALATED:`, "notification", { event: "ESCALATED", message: "m", at }],
        [`orphan:push:z`, "push", { branch: "b", sha: "z" }],
      ];
      for (const [key, kind, value] of rows)
        await db.q(
          "INSERT INTO effects (key, run_id, kind, value, at) VALUES ($1, $2, $3, $4, $5)",
          key,
          key.startsWith("orphan") ? "orphan" : run.id,
          kind,
          JSON.stringify(value),
          at,
        );
      await db.migrate();
      await db.migrate();
      const events = await db.eventsForRun(run.id);
      expect(events.map((e) => [e.kind, e.id])).toEqual(
        expect.arrayContaining([
          ["pushed", eventId(run.id, "pushed", "a1")],
          ["pushed", eventId(run.id, "pushed", "revert:t1")],
          ["pr_opened", eventId(run.id, "pr_opened", "7")],
          ["notification", eventId(run.id, "notification", "ESCALATED:")],
        ]),
      );
      expect(events).toHaveLength(4);
      for (const e of events) {
        expect(e.created_at.toISOString()).toBe("2026-01-02T03:04:05.000Z");
        expect(e.delivered_at).not.toBeNull();
      }
      expect(events.find((e) => e.kind === "pr_opened")!.payload).toEqual({
        number: 7,
        url: "https://example.test/pull/7",
      });
      expect(await db.q("SELECT key FROM effects")).toHaveLength(5);
    },
  );
});
