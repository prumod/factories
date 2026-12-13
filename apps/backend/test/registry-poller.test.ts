/**
 * The registry poller (src/registry-poller.ts): what it reports for each registered repository and
 * which factories it starts. GitHub is the fake; the host records what it starts and refuses a
 * newcomer by the same rules as cli.ts `clash`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, test, vi } from "vitest";

import { clash } from "../src/cli.js";
import type { GitHubApi } from "../src/adapters/github.js";
import type { GitHubApp } from "../src/github-app.js";
import { loadFolders } from "../src/config.js";
import type { Config } from "../src/config.js";
import { currentFetched, definitionFolder, watchDefinitions } from "../src/definition-source.js";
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
async function setup(
  repos: ReadonlyArray<string> = [ACME_API],
  {
    definitionsBranch,
    realLoad = false,
    pollSeconds = 60,
  }: { definitionsBranch?: string; realLoad?: boolean; pollSeconds?: number } = {},
) {
  const gh = new FakeGitHub("acme/factory");
  const serve = gh.json.bind(gh);
  // A repository's id stays when it is renamed: `names` is what GitHub calls each id now.
  const names = new Map(repos.map((repo, i) => [i + 1, repo]));
  const named = (id: number) => ({ id, full_name: names.get(id)!, default_branch: "main" });
  // GitHub answers GET /repos/{owner}/{name} and GET /repositories/{id} with the repository; the fake serves the git data.
  const requests: Array<string> = [];
  gh.json = async (method: string, path: string, opts?: any) => {
    requests.push(path);
    const byId = /^\/repositories\/(\d+)$/.exec(path);
    if (byId) return named(Number(byId[1]));
    if (/^\/repos\/[^/]+\/[^/]+$/.test(path)) {
      const id = [...names].find(([, name]) => name.toLowerCase() === path.slice(7).toLowerCase())?.[0];
      if (id === undefined) throw new Error(`GitHub: ${path} not found`);
      return named(id);
    }
    return serve(method, path, opts);
  };

  const db = new MemDb();
  const connection = await db.addCodeHostConnection({ kind: "github", installation_id: 1, account_name: "acme" });
  for (const [id, name] of names) await db.addRegistration({ id, name }, connection.id);

  const dataDir = tmp("registry-poller-");
  /** A process start over this data volume: a new poller and a host that starts what it is given, as cli.ts does. */
  const boot = () => {
    const running: Array<Config> = [];
    const starts: Array<StartingFactory> = [];
    const host: RegistryHost = {
      load: (from) => {
        if (realLoad) return loadFolders([{ dir: from.dir, githubFolder: from }])[0]!;
        const yaml = readFileSync(join(from.dir, "factory.yaml"), "utf8");
        return { name: yaml.match(/^name: (.*)$/m)![1]!.trim() } as unknown as Config;
      },
      refusal: (cfg) => clash(running, cfg),
      start: async (factory) => {
        starts.push(factory);
        running.push(factory.cfg);
      },
    };
    const poller = createRegistryPoller({
      db,
      app: { tokens: () => async () => "ghs_test" } as unknown as GitHubApp,
      github: () => gh,
      folder: FACTORY_FOLDER,
      ...(definitionsBranch === undefined ? {} : { definitionsBranch }),
      pollSeconds,
      dataDir,
      host,
    });
    return { poller, starts };
  };
  const first = boot();
  return {
    gh,
    db,
    requests,
    rename: (id: number, name: string) => names.set(id, name),
    poller: first.poller,
    starts: first.starts,
    boot,
    dataDir,
    push: (repo: string, files: Record<string, string>, branch = "main") => gh.pushDefinitions(repo, branch, files),
    deleteBranch: (repo: string, branch: string) => gh.deleteDefinitionsBranch(repo, branch),
    branchAt: (repo: string, branch: string, sha: string) => gh.createDefinitionsBranch(repo, branch, sha),
  };
}

/** The watch of a started factory, as cli.ts runs it: `done` is its result (true: it asks for a restart) once it ends or `stop()` is called. */
function watching({ source, sha }: StartingFactory, gh: GitHubApi) {
  const abort = new AbortController();
  return { done: watchDefinitions(gh, source, sha, () => {}, abort.signal), stop: () => abort.abort() };
}

const STILL_RUNNING = "still running";
/** What `done` is after a few watch polls: STILL_RUNNING when the watch has not asked for a restart. */
const afterPolls = <T>(done: Promise<T>) => Promise.race([done, sleep(150).then(() => STILL_RUNNING)]);

/** The next GitHub request for a path that matches `when` is answered, then held until `release()`: a response that arrives late. */
function holdNext(gh: GitHubApi, when: RegExp) {
  const serve = gh.json.bind(gh);
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let armed = true;
  gh.json = async (method: string, path: string, opts?: any) => {
    const answer = await serve(method, path, opts);
    if (armed && when.test(path)) {
      armed = false;
      reached();
      await gate;
    }
    return answer;
  };
  return { held, release };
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
  test("reports the removed chat key as invalid configuration and does not start the factory", async () => {
    const { poller, starts, push } = await setup();
    const files = validFactoryFolder({ name: "acme-api" });
    const path = `${FACTORY_FOLDER}/factory.yaml`;
    push(ACME_API, { ...files, [path]: `${files[path]}\nchat: true\n` });
    await poller.sync();

    expect(poller.states.get(ACME_API)).toEqual({
      status: "invalid_configuration",
      reason: ".prumod-factory/factory.yaml: /: 'chat' must NOT have additional properties [OFS factory.schema.json]",
    });
    expect(starts).toEqual([]);
  });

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
});

describe("a registered repository that GitHub renamed", () => {
  test("keeps its factory running under the new name: one registration, no second start, no old name", async () => {
    const { db, poller, starts, push, rename } = await setup();
    push(ACME_API, validFactoryFolder({ name: "acme-api" }));
    await poller.sync();

    rename(1, "acme/api-v2");
    push("acme/api-v2", validFactoryFolder({ name: "acme-api" }));
    await poller.sync();

    expect(poller.states.get("acme/api-v2")).toEqual({ status: "running", reason: null });
    expect(poller.states.has(ACME_API)).toBe(false);
    expect(starts.map((s) => s.cfg.name)).toEqual(["acme-api"]);
    expect((await db.registrations()).map(({ repo, repo_id }) => [repo, repo_id])).toEqual([["acme/api-v2", 1]]);
  });

  test("the watch of its running factory reads the repository under its new name", async () => {
    const { poller, starts, push, rename } = await setup();
    push(ACME_API, validFactoryFolder({ name: "acme-api" }));
    await poller.sync();

    rename(1, "acme/api-v2");
    push("acme/api-v2", validFactoryFolder({ name: "acme-api" }));
    await poller.sync();

    // The process hands this source to the watch of the running factory, which reads it on every poll.
    expect(starts.map(({ source }) => source.repo)).toEqual(["acme/api-v2"]);
  });

  test("the watch of its running factory sees a commit pushed under the new name", async () => {
    const { gh, poller, starts, push, rename } = await setup();
    push(ACME_API, validFactoryFolder({ name: "acme-api" }));
    await poller.sync();
    const { source, sha } = starts[0]!;

    rename(1, "acme/api-v2");
    await poller.sync();
    push("acme/api-v2", validFactoryFolder({ name: "acme-api" }));
    source.pollSeconds = 0.01;

    const ready = await watchDefinitions(gh, source, sha, () => {}, AbortSignal.timeout(3000));

    expect(ready).toBe(true);
  });

  test("a registration from before repository ids gets its id from the first pass", async () => {
    const { db, poller, push } = await setup();
    db.forgetRepoIds();
    push(ACME_API, validFactoryFolder({ name: "acme-api" }));

    await poller.sync();

    expect((await db.registrations()).map(({ repo, repo_id }) => [repo, repo_id])).toEqual([[ACME_API, 1]]);
  });
});

describe("the definitions branch", () => {
  const STAGING = "factory-staging";

  test("a repository with the branch loads its factory folder from it, not from the default branch", async () => {
    const { poller, starts, push } = await setup([ACME_API], { definitionsBranch: STAGING });
    push(ACME_API, validFactoryFolder({ name: "from-main" }));
    const staged = push(ACME_API, validFactoryFolder({ name: "from-staging" }), STAGING);
    await poller.sync();

    expect(poller.states.get(ACME_API)).toEqual({ status: "running", reason: null });
    expect(starts.map((s) => [s.cfg.name, s.source.branch, s.sha])).toEqual([["from-staging", STAGING, staged]]);
  });

  test("a repository without the branch loads from its default branch", async () => {
    const { poller, starts, push } = await setup([ACME_API, ACME_TWIN], { definitionsBranch: STAGING });
    push(ACME_API, validFactoryFolder({ name: "acme-api" }));
    push(ACME_TWIN, validFactoryFolder({ name: "acme-twin" }));
    push(ACME_TWIN, validFactoryFolder({ name: "twin-staging" }), STAGING);
    await poller.sync();

    expect(starts.map((s) => [s.cfg.name, s.source.branch])).toEqual([
      ["acme-api", "main"],
      ["twin-staging", STAGING],
    ]);
  });

  test("production, with the setting unset, reads the default branch and never asks about another", async () => {
    const { poller, starts, push, requests } = await setup();
    push(ACME_API, validFactoryFolder({ name: "from-main" }));
    push(ACME_API, validFactoryFolder({ name: "from-staging" }), STAGING);
    await poller.sync();

    expect(starts.map((s) => [s.cfg.name, s.source.branch])).toEqual([["from-main", "main"]]);
    expect(requests.filter((path) => path.includes("/git/ref/heads/"))).toEqual([
      `/repos/${ACME_API}/git/ref/heads/main`,
    ]);
  });

  test("creating or deleting the branch takes effect on the next poll, without a restart", async () => {
    const { poller, starts, push, deleteBranch } = await setup([ACME_API], { definitionsBranch: STAGING });
    push(ACME_API, validFactoryFolder({ name: "acme-api" }));
    await poller.sync();
    const [{ source }] = starts as [StartingFactory];
    expect(source.branch).toBe("main");

    push(ACME_API, validFactoryFolder({ name: "acme-api" }), STAGING);
    await poller.sync();
    expect(source.branch).toBe(STAGING);

    deleteBranch(ACME_API, STAGING);
    await poller.sync();
    expect(source.branch).toBe("main");
    expect(starts).toHaveLength(1);
  });

  test("a run still bases on the repository's default branch: the base comes from factory.yaml, not from where the folder was read", async () => {
    const { poller, starts, push } = await setup([ACME_API], { definitionsBranch: STAGING, realLoad: true });
    push(ACME_API, validFactoryFolder({ name: "acme-api" }), STAGING);
    await poller.sync();

    const [{ cfg, source }] = starts as [StartingFactory];
    expect(source.branch).toBe(STAGING);
    expect(cfg.baseBranch).toBe("main");
    expect(cfg.githubFolder).toMatchObject({ repo: ACME_API, path: FACTORY_FOLDER });
  });

  test("a GitHub failure while looking for the branch is not mistaken for its absence", async () => {
    const { poller, gh, push } = await setup([ACME_API], { definitionsBranch: STAGING });
    push(ACME_API, validFactoryFolder({ name: "acme-api" }));
    const serve = gh.json.bind(gh);
    gh.json = async (method: string, path: string, opts?: any) => {
      if (path.endsWith(`/git/ref/heads/${STAGING}`)) throw new Error("GitHub: HTTP 502");
      return serve(method, path, opts);
    };
    await poller.sync();

    expect(poller.states.get(ACME_API)).toEqual({ status: "unreachable", reason: "GitHub: HTTP 502" });
  });
});

describe("a definitions branch switch while the factory runs", () => {
  const STAGING = "factory-staging";
  const FAST = { definitionsBranch: STAGING, pollSeconds: 0.01 };

  test.each([
    ["the branch's head", /\/git\/ref\/heads\/main$/],
    ["a file of its commit", /\/git\/blobs\//],
  ])(
    "a fetch of %s that the registry's switch overtook is dropped: it is not recorded for the new branch",
    async (_, when) => {
      const { gh, poller, starts, push } = await setup([ACME_API], FAST);
      push(ACME_API, validFactoryFolder({ name: "acme-api" }));
      await poller.sync();
      const [start] = starts as [StartingFactory];
      const main = { ...start.source };
      const pushedToMain = push(ACME_API, validFactoryFolder({ name: "acme-api" }));
      const hold = holdNext(gh, when);
      const watch = watching(start, gh);
      await hold.held;

      const staged = push(ACME_API, validFactoryFolder({ name: "acme-api" }), STAGING);
      await poller.sync();
      expect(start.source.branch).toBe(STAGING);
      hold.release();

      expect(await watch.done).toBe(true);
      expect(currentFetched({ ...start.source })?.sha).toBe(staged);
      expect(existsSync(definitionFolder(main, pushedToMain))).toBe(false);
    },
  );

  test("a switch to a branch at the running commit records that commit as its last good one, and a restart then falls back to it", async () => {
    const { gh, poller, starts, push, branchAt, boot } = await setup([ACME_API], FAST);
    const running = push(ACME_API, validFactoryFolder({ name: "acme-api" }));
    await poller.sync();
    const [start] = starts as [StartingFactory];
    const watch = watching(start, gh);

    branchAt(ACME_API, STAGING, running);
    await poller.sync();
    expect(start.source.branch).toBe(STAGING);
    await vi.waitFor(() => expect(currentFetched({ ...start.source })?.sha).toBe(running));
    expect(await afterPolls(watch.done)).toBe(STILL_RUNNING);

    push(ACME_API, invalidFactoryFolder(), STAGING);
    const restarted = boot();
    await restarted.poller.sync();
    watch.stop();

    expect(restarted.starts.map((s) => [s.source.branch, s.sha])).toEqual([[STAGING, running]]);
    expect(restarted.poller.states.get(ACME_API)).toEqual({
      status: "invalid_configuration",
      reason: INVALID_FIRST_REASON,
    });
  });

  test("a restart follows the branch's creation and its deletion, and stable heads cause none", async () => {
    const { gh, poller, starts, push, deleteBranch, boot } = await setup([ACME_API], FAST);
    const onMain = push(ACME_API, validFactoryFolder({ name: "acme-api" }));
    await poller.sync();
    const first = watching(starts[0]!, gh);
    expect(await afterPolls(first.done)).toBe(STILL_RUNNING);

    const onStaging = push(ACME_API, validFactoryFolder({ name: "acme-api" }), STAGING);
    await poller.sync();
    expect(await first.done).toBe(true);

    const second = boot();
    await second.poller.sync();
    expect(second.starts.map((s) => [s.source.branch, s.sha])).toEqual([[STAGING, onStaging]]);
    const staging = watching(second.starts[0]!, gh);
    expect(await afterPolls(staging.done)).toBe(STILL_RUNNING);

    deleteBranch(ACME_API, STAGING);
    await second.poller.sync();
    expect(await staging.done).toBe(true);

    const third = boot();
    await third.poller.sync();
    expect(third.starts.map((s) => [s.source.branch, s.sha])).toEqual([["main", onMain]]);
    const main = watching(third.starts[0]!, gh);
    expect(await afterPolls(main.done)).toBe(STILL_RUNNING);
    main.stop();
  });

  test("a branch name with a URL delimiter is looked up encoded, and is not mistaken for the default branch", async () => {
    const hashed = "factory#staging";
    const { poller, starts, push, requests } = await setup([ACME_API], { definitionsBranch: hashed });
    push(ACME_API, validFactoryFolder({ name: "from-main" }));
    push(ACME_API, validFactoryFolder({ name: "from-hashed" }), hashed);
    await poller.sync();

    expect(starts.map((s) => [s.cfg.name, s.source.branch])).toEqual([["from-hashed", hashed]]);
    expect(requests.filter((path) => path.includes("/git/ref/heads/"))).toEqual([
      `/repos/${ACME_API}/git/ref/heads/factory%23staging`,
      `/repos/${ACME_API}/git/ref/heads/factory%23staging`,
    ]);
  });
});
