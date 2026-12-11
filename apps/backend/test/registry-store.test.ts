/** The registry's tables: one contract, run against the in-memory store and real Postgres. */
import { describe, expect, test } from "vitest";

import type { RegistryStore } from "../src/db.js";
import { MemDb } from "./fakes.js";
import { usePostgres } from "./step-harness.js";

const { dbTest, freshDb } = usePostgres("registry-store.test.ts");

const STORES: Array<[string, typeof test.skip, () => Promise<RegistryStore>]> = [
  ["in memory", test, async () => new MemDb()],
  ["Postgres", dbTest, async () => (await freshDb()).db],
];

const INSTALLATION = { kind: "github", installation_id: 678, account_name: "example-org" };

describe.each(STORES)("the registry (%s)", (_store, storeTest, open) => {
  storeTest("holds one connection per installation: adding it again returns the stored one unchanged", async () => {
    const db = await open();
    expect(await db.codeHostConnections()).toEqual([]);

    const first = await db.addCodeHostConnection(INSTALLATION);
    const again = await db.addCodeHostConnection({ ...INSTALLATION, account_name: "another-name" });

    expect(first).toMatchObject(INSTALLATION);
    expect(again).toEqual(first);
    expect(await db.codeHostConnections()).toEqual([first]);
  });

  storeTest("lists connections oldest first and keeps an unset account name unset", async () => {
    const db = await open();
    const first = await db.addCodeHostConnection({
      kind: "github",
      installation_id: 3_000_000_000,
      account_name: null,
    });
    const second = await db.addCodeHostConnection({ kind: "github", installation_id: 5, account_name: "second" });

    expect(first.installation_id).toBe(3_000_000_000);
    expect(first.account_name).toBeNull();
    expect((await db.codeHostConnections()).map((c) => c.id)).toEqual([first.id, second.id]);
  });

  storeTest("registers a repository once, whatever the letter case of its name", async () => {
    const db = await open();
    const connection = await db.addCodeHostConnection(INSTALLATION);

    const registered = await db.addRegistration({ id: 7, name: "Example-Org/Repo" }, connection.id);

    expect(registered).toMatchObject({ repo: "Example-Org/Repo", repo_id: 7, connection_id: connection.id });
    expect(await db.addRegistration({ id: 8, name: "example-org/repo" }, connection.id)).toBeNull();
    expect(await db.registrations()).toEqual([registered]);
  });

  storeTest("registers a repository once, whatever name GitHub gives it now, and follows a rename", async () => {
    const db = await open();
    const connection = await db.addCodeHostConnection(INSTALLATION);
    const registered = (await db.addRegistration({ id: 7, name: "example-org/old" }, connection.id))!;

    expect(await db.addRegistration({ id: 7, name: "example-org/new" }, connection.id)).toBeNull();
    await db.updateRegistration(registered.id, { id: 7, name: "example-org/new" });
    expect(await db.registrations()).toEqual([{ ...registered, repo: "example-org/new" }]);
    expect(await db.addRegistration({ id: 9, name: "example-org/old" }, connection.id)).toMatchObject({
      repo: "example-org/old",
      repo_id: 9,
    });
  });

  storeTest("refuses a registration on a connection that is not stored", async () => {
    const db = await open();
    await expect(db.addRegistration({ id: 7, name: "example-org/repo" }, 999)).rejects.toThrow();
    expect(await db.registrations()).toEqual([]);
  });

  storeTest("consumes a draft once, while it has not expired", async () => {
    const db = await open();
    const expires_at = new Date("2026-11-23T12:00:00.000Z");
    await db.addConnectionDraft({ id: "draft-1", owner_login: "owner", expires_at });
    const before = new Date(expires_at.getTime() - 1);

    expect(await db.consumeConnectionDraft("draft-1", before)).toEqual({
      id: "draft-1",
      owner_login: "owner",
      expires_at,
    });
    expect(await db.consumeConnectionDraft("draft-1", before)).toBeNull();
  });

  storeTest("consumes no draft from its expiry on", async () => {
    const db = await open();
    const expires_at = new Date("2026-11-23T12:00:00.000Z");
    await db.addConnectionDraft({ id: "draft-1", owner_login: "owner", expires_at });

    expect(await db.consumeConnectionDraft("draft-1", expires_at)).toBeNull();
  });

  storeTest("consumes no draft that is unknown", async () => {
    const db = await open();
    await db.addConnectionDraft({
      id: "draft-1",
      owner_login: "owner",
      expires_at: new Date("2026-11-23T12:00:00.000Z"),
    });

    expect(await db.consumeConnectionDraft("unknown", new Date("2026-11-23T11:00:00.000Z"))).toBeNull();
  });

  storeTest("two consumes at once yield the draft exactly once", async () => {
    const db = await open();
    const expires_at = new Date("2026-11-23T12:00:00.000Z");
    await db.addConnectionDraft({ id: "draft-1", owner_login: "owner", expires_at });
    const at = new Date("2026-11-23T11:00:00.000Z");

    const results = await Promise.all(Array.from({ length: 8 }, () => db.consumeConnectionDraft("draft-1", at)));

    expect(results.filter((d) => d !== null)).toEqual([{ id: "draft-1", owner_login: "owner", expires_at }]);
  });

  storeTest("sees a draft without consuming it, until it expires", async () => {
    const db = await open();
    const expires_at = new Date("2026-11-23T12:00:00.000Z");
    await db.addConnectionDraft({ id: "draft-1", owner_login: "owner", expires_at });
    const before = new Date(expires_at.getTime() - 1);

    expect(await db.hasConnectionDraft("draft-1", before)).toBe(true);
    expect(await db.hasConnectionDraft("draft-1", before)).toBe(true);
    expect(await db.hasConnectionDraft("draft-1", expires_at)).toBe(false);
    expect(await db.hasConnectionDraft("unknown", before)).toBe(false);
  });

  storeTest("a consume prunes the drafts that have expired", async () => {
    const db = await open();
    const hour = 3_600_000;
    const at = new Date();
    // The stale draft is added last: an add prunes the drafts that expired before it, not the one it stores.
    await db.addConnectionDraft({ id: "live", owner_login: "owner", expires_at: new Date(at.getTime() + hour) });
    await db.addConnectionDraft({ id: "stale", owner_login: "owner", expires_at: new Date(at.getTime() - hour) });
    expect(await db.hasConnectionDraft("stale", new Date(at.getTime() - 2 * hour))).toBe(true);

    await db.consumeConnectionDraft("unknown", at);

    expect(await db.hasConnectionDraft("stale", new Date(at.getTime() - 2 * hour))).toBe(false);
    expect(await db.consumeConnectionDraft("live", at)).not.toBeNull();
  });

  storeTest("adding a draft prunes the drafts that have expired, so abandoned flows do not pile up", async () => {
    const db = await open();
    const hour = 3_600_000;
    const stale = new Date(Date.now() - hour);
    const live = new Date(Date.now() + hour);
    await db.addConnectionDraft({ id: "stale", owner_login: "owner", expires_at: stale });

    await db.addConnectionDraft({ id: "live", owner_login: "owner", expires_at: live });

    expect(await db.hasConnectionDraft("stale", new Date(stale.getTime() - 1))).toBe(false);
    expect(await db.hasConnectionDraft("live", new Date())).toBe(true);
  });
});
