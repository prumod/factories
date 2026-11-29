/** The owner's connect flow (src/connections.ts): the draft kept while the owner is on GitHub, and the connection it ends in. */
import { describe, expect, test } from "vitest";

import { createConnector, DRAFT_TTL_MS } from "../src/connections.js";
import type { RegistryStore } from "../src/db.js";
import type { GitHubApp } from "../src/github-app.js";
import { MemDb } from "./fakes.js";

const NOW = new Date("2026-11-23T12:00:00.000Z");

function connector({
  accountName = async () => "example-org",
  now = NOW,
}: { accountName?: GitHubApp["accountName"]; now?: Date } = {}) {
  const db = new MemDb() as unknown as RegistryStore;
  const app = { slug: async () => "example-app", accountName } as unknown as GitHubApp;
  return { db, connector: createConnector({ db, app, webUrl: "https://github.example", now: () => now }) };
}

describe("the connect flow", () => {
  test("the install URL carries only the draft's opaque id as state", async () => {
    const { connector: flow } = connector();
    const url = new URL(await flow.start("the-owner"));

    expect(url.origin + url.pathname).toBe("https://github.example/apps/example-app/installations/new");
    expect([...url.searchParams.keys()]).toEqual(["state"]);
    expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(url.toString()).not.toContain("the-owner");
    expect(await flow.draft(url.searchParams.get("state")!)).toMatchObject({ owner_login: "the-owner" });
  });

  test("a draft is found until it expires, and an unknown one is not found", async () => {
    const { db, connector: flow } = connector();
    const id = new URL(await flow.start("the-owner")).searchParams.get("state")!;
    expect(await flow.draft("unknown")).toBeNull();

    const later = createConnector({
      db,
      app: {} as GitHubApp,
      webUrl: "https://github.example",
      now: () => new Date(NOW.getTime() + DRAFT_TTL_MS),
    });
    expect(await later.draft(id)).toBeNull();
  });

  test("completing stores the connection with the account's name and deletes the draft, so it cannot be used twice", async () => {
    const { db, connector: flow } = connector();
    const draft = (await flow.draft(new URL(await flow.start("the-owner")).searchParams.get("state")!))!;

    const connection = await flow.complete(draft, 4242);

    expect(connection).toMatchObject({ kind: "github", installation_id: 4242, account_name: "example-org" });
    expect(await db.codeHostConnections()).toEqual([connection]);
    expect(await flow.draft(draft.id)).toBeNull();
  });

  test("a failed account-name lookup still stores the connection, with no name", async () => {
    const { db, connector: flow } = connector({
      accountName: async () => {
        throw new Error("GitHub is down");
      },
    });
    const draft = (await flow.draft(new URL(await flow.start("the-owner")).searchParams.get("state")!))!;

    await flow.complete(draft, 4242);

    expect(await db.codeHostConnections()).toEqual([
      expect.objectContaining({ installation_id: 4242, account_name: null }),
    ]);
  });

  test("discarding deletes the draft and stores nothing", async () => {
    const { db, connector: flow } = connector();
    const draft = (await flow.draft(new URL(await flow.start("the-owner")).searchParams.get("state")!))!;

    await flow.discard(draft);

    expect(await flow.draft(draft.id)).toBeNull();
    expect(await db.codeHostConnections()).toEqual([]);
  });

  test("the sync URL carries only the draft's opaque id as state", async () => {
    const { connector: flow } = connector();
    const url = new URL(await flow.startSync("the-owner"), "https://factory.example");

    expect(url.pathname).toBe("/auth/github-app/sync");
    expect([...url.searchParams.keys()]).toEqual(["state"]);
    expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(url.toString()).not.toContain("the-owner");
    expect(await flow.draft(url.searchParams.get("state")!)).toMatchObject({ owner_login: "the-owner" });
  });

  test("completing a sync stores every installation without duplicating existing ones and deletes the draft", async () => {
    const names: Record<number, string> = { 4242: "example-org", 4243: "other-org" };
    const { db, connector: flow } = connector({ accountName: async (id) => names[id]! });
    await db.addCodeHostConnection({ kind: "github", installation_id: 4242, account_name: "stale-name" });
    const draft = (await flow.draft(
      new URL(await flow.startSync("the-owner"), "https://factory.example").searchParams.get("state")!,
    ))!;

    const connections = await flow.completeAll(draft, [4242, 4243]);

    expect(connections).toHaveLength(2);
    expect((await db.codeHostConnections()).map((c) => [c.installation_id, c.account_name])).toEqual([
      [4242, "stale-name"],
      [4243, "other-org"],
    ]);
    expect(await flow.draft(draft.id)).toBeNull();
  });
});
