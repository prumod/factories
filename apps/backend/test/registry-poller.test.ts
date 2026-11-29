/**
 * The registry poller (src/registry-poller.ts): what it reports for each registered repository and
 * which factories it starts. GitHub is the fake; the host records what it starts and refuses a
 * newcomer by the same rules as cli.ts `clash`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { clash } from "../src/cli.js";
import type { GitHubApp } from "../src/github-app.js";
import type { Config } from "../src/config.js";
import { createRegistryPoller } from "../src/registry-poller.js";
import type { RegistryHost, StartingFactory } from "../src/registry-poller.js";
import { FakeGitHub, MemDb, tmp } from "./fakes.js";
import {
  FACTORY_FOLDER,
  INVALID_FIRST_REASON,
  invalidFactoryFolder,
  validFactoryFolder,
} from "./e2e/factory-folder.js";

const ACME_API = "acme/api";
const ACME_TWIN = "acme/twin";

/** The poller over fake GitHub, with a host that starts what it is given and refuses clashes as cli.ts does. */
async function setup(repos: ReadonlyArray<string> = [ACME_API]) {
  const gh = new FakeGitHub("acme/factory");
  const serve = gh.json.bind(gh);
  // GitHub answers GET /repos/{owner}/{name} with the default branch; the fake serves the git data.
  gh.json = async (method: string, path: string, opts?: any) =>
    /^\/repos\/[^/]+\/[^/]+$/.test(path) ? { default_branch: "main" } : serve(method, path, opts);

  const db = new MemDb();
  const connection = await db.addCodeHostConnection({ kind: "github", installation_id: 1, account_name: "acme" });
  for (const repo of repos) await db.addRegistration(repo, connection.id);

  const running: Array<Config> = [];
  const starts: Array<StartingFactory> = [];
  const host: RegistryHost = {
    load: (from) => {
      const yaml = readFileSync(join(from.dir, "factory.yaml"), "utf8");
      return { name: yaml.match(/^name: (.*)$/m)![1]!.trim(), chat: /^chat: true$/m.test(yaml) } as unknown as Config;
    },
    refusal: (cfg) => clash(running, cfg),
    start: async (factory) => {
      starts.push(factory);
      running.push(factory.cfg);
    },
  };
  const dataDir = tmp("registry-poller-");
  const poller = createRegistryPoller({
    db,
    app: { tokens: () => async () => "ghs_test" } as unknown as GitHubApp,
    github: () => gh,
    folder: FACTORY_FOLDER,
    pollSeconds: 60,
    dataDir,
    host,
  });
  return {
    gh,
    poller,
    starts,
    push: (repo: string, files: Record<string, string>) => gh.pushDefinitions(repo, "main", files),
  };
}

describe("a running factory", () => {
  test("a pushed folder that breaks shows invalid configuration with the first reason, and the factory is not restarted", async () => {
    const { poller, starts, push } = await setup();
    push(ACME_API, validFactoryFolder({ name: "acme-api" }));
    await poller.sync();
    expect(poller.states.get(ACME_API)).toEqual({ status: "running", reason: null });

    push(ACME_API, invalidFactoryFolder());
    await poller.sync();

    expect(poller.states.get(ACME_API)).toEqual({ status: "invalid_configuration", reason: INVALID_FIRST_REASON });
    expect(starts.map((s) => s.cfg.name)).toEqual(["acme-api"]);
  });
});

describe("a newly valid factory", () => {
  test("a name a running factory uses is refused: invalid configuration naming the clash, and it does not start", async () => {
    const { poller, starts, push } = await setup([ACME_API, ACME_TWIN]);
    push(ACME_API, validFactoryFolder({ name: "acme-api" }));
    push(ACME_TWIN, validFactoryFolder({ name: "acme-api" }));
    await poller.sync();

    expect(poller.states.get(ACME_TWIN)).toEqual({
      status: "invalid_configuration",
      reason: "the factory name acme-api is already used by a running factory",
    });
    expect(starts.map((s) => s.cfg.name)).toEqual(["acme-api"]);
  });

  test("chat: true is refused while a running factory already has it: invalid configuration naming that factory, and it does not start", async () => {
    const { poller, starts, push } = await setup([ACME_API, ACME_TWIN]);
    push(ACME_API, validFactoryFolder({ name: "acme-api", chat: true }));
    push(ACME_TWIN, validFactoryFolder({ name: "acme-chatty", chat: true }));
    await poller.sync();

    expect(poller.states.get(ACME_TWIN)).toEqual({
      status: "invalid_configuration",
      reason: "chat: true is already set by the running factory acme-api",
    });
    expect(starts.map((s) => s.cfg.name)).toEqual(["acme-api"]);
  });
});
