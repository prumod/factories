/** Access requests: one contract, run against the in-memory store and real Postgres. */
import { describe, expect, test } from "vitest";

import type { AccessStore } from "../src/db.js";
import { MemDb } from "./fakes.js";
import { usePostgres } from "./step-harness.js";

const { dbTest, freshDb } = usePostgres("access-store.test.ts");

const STORES: Array<[string, typeof test.skip, () => Promise<AccessStore>]> = [
  ["in memory", test, async () => new MemDb()],
  ["Postgres", dbTest, async () => (await freshDb()).db],
];

const BOB = { login: "Bob", name: "Bob Example", avatar_url: "https://example.test/bob.png" };
const CAROL = { login: "carol", name: "Carol Example", avatar_url: "https://example.test/carol.png" };

describe.each(STORES)("access requests (%s)", (_store, storeTest, open) => {
  storeTest("recording a request creates one pending row per login, ignoring letter case", async () => {
    const db = await open();
    expect(await db.accessRequests()).toEqual([]);

    const first = await db.recordAccessRequest(BOB, new Date("2026-11-23T10:00:00.000Z"));
    const again = await db.recordAccessRequest(
      { ...BOB, login: "bob", name: "Other Name" },
      new Date("2026-11-23T11:00:00.000Z"),
    );

    expect(first).toMatchObject({ ...BOB, status: "pending", decided_at: null });
    expect(again).toEqual(first);
    expect(await db.accessRequests()).toEqual([first]);
    expect(await db.accessRequest("BOB")).toEqual(first);
    expect(await db.accessRequest("unknown")).toBeNull();
  });

  storeTest(
    "deciding a pending request approves or denies it once, and keeps its status when requested again",
    async () => {
      const db = await open();
      await db.recordAccessRequest(BOB, new Date("2026-11-23T10:00:00.000Z"));
      await db.recordAccessRequest(CAROL, new Date("2026-11-23T10:05:00.000Z"));

      const approvedAt = new Date("2026-11-23T10:10:00.000Z");
      const deniedAt = new Date("2026-11-23T10:15:00.000Z");
      const approved = await db.decideAccessRequest("bob", "approved", approvedAt);
      const denied = await db.decideAccessRequest("CAROL", "denied", deniedAt);

      expect(approved).toEqual({
        kind: "decided",
        request: expect.objectContaining({ login: "Bob", status: "approved", decided_at: approvedAt }),
      });
      expect(denied).toEqual({
        kind: "decided",
        request: expect.objectContaining({ login: "carol", status: "denied", decided_at: deniedAt }),
      });

      // Signing in again returns the decided row without creating a second request or resetting status.
      expect(await db.recordAccessRequest(BOB)).toMatchObject({
        login: "Bob",
        status: "approved",
        decided_at: approvedAt,
      });
      expect(await db.recordAccessRequest(CAROL)).toMatchObject({
        login: "carol",
        status: "denied",
        decided_at: deniedAt,
      });
      expect((await db.accessRequests()).map((r) => [r.login, r.status])).toEqual([
        ["Bob", "approved"],
        ["carol", "denied"],
      ]);
    },
  );

  storeTest("refuses to decide an unknown login or a request that was already decided", async () => {
    const db = await open();
    expect(await db.decideAccessRequest("nobody", "approved")).toEqual({ kind: "not_found" });

    await db.recordAccessRequest(BOB, new Date("2026-11-23T10:00:00.000Z"));
    await db.decideAccessRequest("Bob", "approved", new Date("2026-11-23T10:10:00.000Z"));

    const second = await db.decideAccessRequest("bob", "denied", new Date("2026-11-23T10:20:00.000Z"));
    expect(second).toEqual({
      kind: "already_decided",
      request: expect.objectContaining({ login: "Bob", status: "approved" }),
    });
    expect(await db.accessRequest("bob")).toMatchObject({ status: "approved" });
  });
});
