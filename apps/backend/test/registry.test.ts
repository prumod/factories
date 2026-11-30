/** The registry (src/registry.ts) when GitHub renames a registered repository: GitHub keeps the repository's id, not its name. */
import { describe, expect, test } from "vitest";

import type { GitHubApp } from "../src/github-app.js";
import { createRegistry } from "../src/registry.js";
import { MemDb } from "./fakes.js";

const REPO_ID = 4242;

/** A registry over a connection whose installation lists `visible`, and what `afterRegister` was called for. */
async function setup(visible: { current: Array<{ id: number; name: string }> }) {
  const db = new MemDb();
  const connection = await db.addCodeHostConnection({ kind: "github", installation_id: 1, account_name: "prumod" });
  const unused = async (): Promise<never> => {
    throw new Error("the registry does not call this");
  };
  const app: GitHubApp = {
    fileInstallation: () => null,
    tokens: () => unused,
    accountName: unused,
    slug: unused,
    installationRepositories: async () => visible.current,
  };
  const registry = createRegistry({
    db,
    app,
    states: () => new Map(),
    afterRegister: async () => {},
  });
  return { db, connection, registry };
}

describe("a registered repository that GitHub renamed", () => {
  test("is listed as registered under its new name, and registering the new name registers nothing twice", async () => {
    const visible = { current: [{ id: REPO_ID, name: "prumod/factory" }] };
    const { db, registry } = await setup(visible);
    await registry.register("prumod/factory");

    visible.current = [{ id: REPO_ID, name: "prumod/factories" }];

    expect((await registry.repositories()).repositories).toEqual([{ repo: "prumod/factories", registered: true }]);
    expect(await registry.register("prumod/factories")).toEqual({ kind: "already_registered" });
    expect(await db.registrations()).toHaveLength(1);
  });

  test("is not mistaken for a new repository that takes over its old name", async () => {
    const visible = { current: [{ id: REPO_ID, name: "prumod/factory" }] };
    const { registry } = await setup(visible);
    await registry.register("prumod/factory");

    visible.current = [
      { id: REPO_ID, name: "prumod/factories" },
      { id: 9999, name: "prumod/factory" },
    ];

    expect((await registry.repositories()).repositories).toEqual([
      { repo: "prumod/factories", registered: true },
      { repo: "prumod/factory", registered: false },
    ]);
  });

  test("a registration that has no repository id yet blocks a new one, so the renamed repository is not registered twice", async () => {
    const visible = { current: [{ id: REPO_ID, name: "prumod/factories" }] };
    const { db, connection, registry } = await setup(visible);
    // Registered before ids were stored, under the name the repository had then.
    await db.addRegistration({ id: 1, name: "prumod/factory" }, connection.id);
    db.forgetRepoIds();

    expect(await registry.register("prumod/factories")).toEqual({ kind: "ids_pending" });
    expect(await db.registrations()).toHaveLength(1);
  });
});
