/**
 * How `serve` stops (spec #282, ticket #287). SIGTERM and SIGINT abort `cmdServe`'s signal. The Orchestrator then waits
 * until no push holds a lock, so a branch is never left half-pushed, closes its database pool and returns. It does not
 * wait for running agents: the next Orchestrator re-attaches to them.
 *
 * `cmdServe` is the real command with its real engine and step handlers, on a real Postgres and a real git remote;
 * GitHub, OpenSandbox and Claude Code are fakes. The remote's pre-receive hook holds a push open until the test lets it
 * go. Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { chmodSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";

import type { Ready } from "../src/api.js";
import { NullNotifier } from "../src/adapters/notify.js";
import { cmdServe, RESTART_EXIT_CODE } from "../src/cli.js";
import type { Services } from "../src/cli.js";
import { load, loadFolders } from "../src/config.js";
import { PgDb } from "../src/db.js";
import { cannedAgent, FakeGitHub, makeRemote, remoteSha, tmp } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import type { AgentCall } from "./fakes/local-sandboxes.js";
import { Seed, REPO } from "./e2e/seed.js";
import { FACTORY_FOLDER, filesOf } from "./e2e/factory-folder.js";
import { ENGINE_DEF } from "./engine-definition.js";
import { GH_TOKEN, usePostgres } from "./step-harness.js";
import type { Dict } from "./step-harness.js";
import { trackTmpDir } from "./tmp-dirs.js";

const { dbTest, freshDb } = usePostgres("serve-shutdown.test.ts");

// `serve` keeps run clones and transcripts under FACTORY_DATA_DIR, which the config reads once, at import.
const dataDir = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join } = process.getBuiltinModule("node:path");
  const dir = mkdtempSync(join(tmpdir(), "factory-serve-data-"));
  process.env.FACTORY_DATA_DIR = dir;
  return dir;
});
// Removed when this file ends (remove-tmp-dirs.ts).
trackTmpDir(dataDir);

const ISSUE = 7;
/** The repository the engine fixture's definition names; the fixture is written as a factory of REPO. */
const FIXTURE_REPO = "prumod/factory-test";
/** The installation the fake App answers for (`fileInstallation` below). */
const INSTALLATION = 4242;
const TRIAGE = {
  skill: "triage",
  decision: "accept",
  summary: "clear",
  deliverable: "A subtract function",
  verification: "unit test",
  route: "plan",
};
const PLAN = {
  skill: "plan",
  summary: "Add subtract",
  steps: ["write it"],
  files: ["src/sub.js"],
  tests: ["test/index.test.js"],
  risk: "low",
  route: "implement",
};

function implementOk(call: AgentCall): Dict {
  writeFileSync(join(call.root, "workspace/repo/src/sub.js"), "module.exports = (a, b) => a - b;\n");
  return {
    skill: "implement",
    status: "done",
    summary: "added subtract",
    commit_message: "Add subtract",
    notes: "",
    route: "verify",
  };
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** Poll until `done()`; a test's own bound, not a product timeout. */
async function until(done: () => boolean, what: string, limitMs = 15_000): Promise<void> {
  const end = Date.now() + limitMs;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(25);
  }
}

/** Whether `promise` has settled within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const pending = Symbol("pending");
  const first = await Promise.race([
    promise,
    new Promise((resolve) => {
      setTimeout(resolve, ms, pending);
    }),
  ]);
  return first !== pending;
}

/**
 * The engine fixture, as a factory of REPO: its repository and its automation filter name REPO, which the definitions
 * validator checks against each other.
 */
function retargetDefinition(definition: string): void {
  for (const [path, text] of Object.entries(filesOf(definition))) {
    if (text.includes(FIXTURE_REPO)) writeFileSync(join(definition, path), text.replaceAll(FIXTURE_REPO, REPO));
  }
  const yaml = join(definition, "factory.yaml");
  writeFileSync(
    yaml,
    readFileSync(yaml, "utf8")
      .replace(/^(\s+)- owner: .*$/m, "$1- owner: example-org")
      .replace(/^(\s+)name: factory-test$/m, "$1name: example-repo"),
  );
}

/** The factory's definition folder as its repository holds it: every file under FACTORY_FOLDER. */
function definitionFolder(definition: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(filesOf(definition)).map(([path, text]) => [`${FACTORY_FOLDER}/${path}`, text]),
  );
}

/**
 * The factory is a registered repository's factory: the registry reads that repository's default branch and starts the
 * factory from the commit it finds there. The fake serves a repository's git data only for another repository, so the
 * git data of REPO comes from a second fake, and the repository lookups the registry makes are answered here. `requests`
 * lists every path GitHub was asked for; `change()` commits a changed definition to REPO's default branch.
 */
async function registerDefinitions(url: string, github: FakeGitHub, definition: string) {
  const store = new FakeGitHub("example-org/definitions");
  store.pushDefinitions(REPO, "main", definitionFolder(definition));
  const requests: Array<string> = [];
  const serveJson = github.json.bind(github);
  const serveText = github.text.bind(github);
  github.json = async (method: string, path: string, opts?: Parameters<FakeGitHub["json"]>[2]) => {
    requests.push(path);
    if (path.includes("/git/")) return store.json(method, path, opts);
    if (path === `/repositories/${github.id}` || path === `/repos/${REPO}`)
      return { id: github.id, full_name: REPO, default_branch: "main" };
    return serveJson(method, path, opts);
  };
  github.text = async (path: string) => {
    requests.push(path);
    return path.includes("/git/") ? store.text(path) : serveText(path);
  };
  const setup = new PgDb({ connectionString: url });
  try {
    const connection = await setup.addCodeHostConnection({
      kind: "github",
      installation_id: INSTALLATION,
      account_name: "example-org",
    });
    await setup.addRegistration({ id: github.id, name: REPO }, connection.id);
  } finally {
    await setup.close();
  }
  return {
    requests,
    change: (): string => {
      const folder = definitionFolder(definition);
      const yaml = `${FACTORY_FOLDER}/factory.yaml`;
      folder[yaml] = `${folder[yaml]!.trimEnd()}\n# a changed definition\n`;
      return store.pushDefinitions(REPO, "main", folder);
    },
  };
}

/**
 * A factory whose run is in its implement stage (with `withRun`). The remote's pre-receive hook marks that the first push
 * began, then holds it until `release()` writes its go file. `registered` starts the factory from a registered
 * repository's definitions instead of from the test's own configuration: then a changed definition restarts it.
 */
async function servingAnImplementStep(
  url: string,
  { withRun = true, registered = false }: { withRun?: boolean; registered?: boolean } = {},
) {
  // The fixture definition, for the repository the seeded run's issue is in.
  const definition = join(tmp("factory-definition-"), "definition");
  cpSync(ENGINE_DEF, definition, { recursive: true });
  retargetDefinition(definition);
  const factory = load(definition);
  const { remote } = makeRemote();
  const scratch = tmp("factory-serve-");
  const began = join(scratch, "push-began");
  const go = join(scratch, "push-go");
  const hook = join(remote, "hooks", "pre-receive");
  writeFileSync(hook, `#!/bin/sh\ntouch ${began}\nwhile [ ! -f ${go} ]; do sleep 0.05; done\n`);
  chmodSync(hook, 0o755);

  const github = new FakeGitHub(REPO);
  github.issue(ISSUE, { title: "Add subtraction" });
  const definitions = registered ? await registerDefinitions(url, github, definition) : null;
  const sandboxes = new LocalSandboxes(cannedAgent({ implement: implementOk }, `token ${GH_TOKEN}`));
  const closed: Array<string> = [];
  let ready: Ready | null = null;
  const svc: Services = {
    configs: (from) => {
      if (!registered) return [factory];
      return from ? loadFolders(from.map(({ dir, ...githubFolder }) => ({ dir, githubFolder }))) : [];
    },
    db: () => {
      const db = new PgDb({ connectionString: url });
      const close = db.close.bind(db);
      db.close = async () => {
        closed.push("closed");
        await close();
      };
      return db;
    },
    githubApp: () => ({
      fileInstallation: () => INSTALLATION,
      tokens: () => async () => GH_TOKEN,
      accountName: async () => "example-org",
      slug: async () => "factory-test",
      installationRepositories: async () => [],
    }),
    github: () => github,
    sandboxes: () => sandboxes,
    notifier: () => new NullNotifier(),
    dashboard: () => ({ missing: ["FACTORY_PUBLIC_URL"] }),
    api: async (_db, readiness) => {
      ready = readiness;
      return createServer();
    },
    dashboardServer: async () => createServer(),
    gitRemote: () => remote,
  };

  const seed = new Seed({ databaseUrl: url, factory: factory.name });
  const at = new Date(Date.now() - 60_000);
  const runId = withRun
    ? await seed.add({
        number: ISSUE,
        title: "Add subtraction",
        startedAt: at,
        plan: PLAN,
        history: [
          {
            state: "triage",
            at,
            tries: [{ status: "succeeded", startedAt: at, finishedAt: at, outcome: TRIAGE }],
          },
          { state: "implement", at },
        ],
      })
    : null;
  return {
    svc,
    sandboxes,
    seed,
    runId,
    remote,
    closed,
    definitions,
    pushBegan: () => existsSync(began),
    release: () => writeFileSync(go, ""),
    isReady: () => ready?.isSet() === true,
  };
}

/** The run and the tries of its implement stage, as the database holds them. */
async function stored(url: string, runId: string | null) {
  const reader = new PgDb({ connectionString: url });
  try {
    const run = runId === null ? null : await reader.getRun(runId);
    const steps = runId === null ? [] : await reader.stepsForRun(runId);
    return { run, tries: steps.filter((step) => step.state === "implement").map((step) => [step.try, step.status]) };
  } finally {
    await reader.close();
  }
}

describe("serve at shutdown", () => {
  // A developer's shell may hold a key, which serve refuses to start with.
  beforeEach(() => void vi.stubEnv("ANTHROPIC_API_KEY", ""));
  afterEach(() => void vi.unstubAllEnvs());

  dbTest(
    "a push in progress finishes before serve returns, and serve then returns 0 with its database closed",
    async () => {
      const { url } = await freshDb();
      const world = await servingAnImplementStep(url);
      try {
        const stop = new AbortController();
        const served = cmdServe(world.svc, stop.signal);
        await until(world.pushBegan, "the implement step's push to begin");
        stop.abort();
        const returnedWhileHeld = await settlesWithin(served, 750);
        world.release();
        const code = await served;
        const { run, tries } = await stored(url, world.runId);

        expect(returnedWhileHeld).toBe(false);
        expect(code).toBe(0);
        expect(tries).toEqual([[1, "succeeded"]]);
        expect(run?.head_sha).toMatch(/^[0-9a-f]{40}$/);
        expect(remoteSha(world.remote, `refs/heads/${run?.branch}`)).toBe(run?.head_sha);
        expect(world.closed.length).toBeGreaterThan(0);
      } finally {
        world.release();
        await world.seed.close();
      }
    },
    30_000,
  );

  dbTest(
    "a definition change while a push is in progress hot-swaps in place without aborting serve, and the push finishes",
    async () => {
      vi.stubEnv("FACTORY_DEFINITIONS_PATH", FACTORY_FOLDER);
      vi.stubEnv("FACTORY_DEFINITIONS_POLL_SECONDS", "1");
      const { url } = await freshDb();
      const world = await servingAnImplementStep(url, { registered: true });
      const definitions = world.definitions;
      try {
        if (definitions === null) throw new Error("the registered fixture has no definitions");
        const stop = new AbortController();
        const served = cmdServe(world.svc, stop.signal);
        await until(world.pushBegan, "the implement step's push to begin");
        const changedSha = definitions.change();
        // The watch fetches the changed commit's tree on its next poll (every second here) and swaps it in place.
        await until(
          () => definitions.requests.includes(`/repos/${REPO}/git/trees/${changedSha}`),
          "the watch to fetch the changed definition",
        );
        const exitedAfterChange = await settlesWithin(served, 1500);
        world.release();
        const deadline = Date.now() + 15_000;
        let landed = false;
        while (Date.now() < deadline) {
          const { run } = await stored(url, world.runId);
          if (run?.head_sha) {
            landed = true;
            break;
          }
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 50);
          });
        }
        stop.abort();
        const finished = await settlesWithin(served, 15_000);
        const code = finished ? await served : null;
        const { run } = await stored(url, world.runId);

        expect(landed).toBe(true);
        expect(exitedAfterChange).toBe(false);
        expect(finished).toBe(true);
        expect(code).toBe(0);
        expect(code).not.toBe(RESTART_EXIT_CODE);
        expect(run?.head_sha).toMatch(/^[0-9a-f]{40}$/);
        expect(remoteSha(world.remote, `refs/heads/${run?.branch}`)).toBe(run?.head_sha);
        expect(world.closed.length).toBeGreaterThan(0);
      } finally {
        world.release();
        await world.seed.close();
      }
    },
    30_000,
  );

  dbTest(
    "serve does not wait for a running agent: it returns 0 while the step is still running, for the next Orchestrator to re-attach",
    async () => {
      const { url } = await freshDb();
      const world = await servingAnImplementStep(url);
      try {
        const agent = world.sandboxes.holdNextTurn();
        const stop = new AbortController();
        const served = cmdServe(world.svc, stop.signal);
        await agent.started;
        stop.abort();
        const returned = await settlesWithin(served, 5000);
        const code = returned ? await served : null;
        const { tries } = await stored(url, world.runId);

        expect(returned).toBe(true);
        expect(code).toBe(0);
        expect(tries).toEqual([[1, "running"]]);
      } finally {
        world.sandboxes.cleanup();
        await world.seed.close();
      }
    },
    30_000,
  );

  dbTest(
    "the dashboard starts after recovery, so no run action can start a step beside a re-attached one",
    async () => {
      const { url } = await freshDb();
      const world = await servingAnImplementStep(url, { withRun: false });
      const { sandboxes, svc } = world;
      // Recovery lists the sandboxes first; the test holds that list until it lets it finish.
      let listing = false;
      let letListFinish!: () => void;
      const listHeld = new Promise<void>((resolve) => {
        letListFinish = resolve;
      });
      const list = sandboxes.list.bind(sandboxes);
      sandboxes.list = async () => {
        listing = true;
        await listHeld;
        return list();
      };
      let dashboardsStarted = 0;
      svc.dashboard = () => ({
        factories: [],
        publicUrl: "https://factory.example.test",
        allowedLogin: "ada",
        clientId: "Iv23x",
        clientSecret: "s3cret",
        sessionSecret: "s".repeat(64),
        githubWebUrl: "https://github.com",
        githubApiUrl: "https://api.github.com",
        staticDir: tmp("factory-dashboard-static-"),
        githubAppId: null,
        notifierConfigured: false,
        dataDir: tmp("factory-dashboard-data-"),
      });
      svc.dashboardServer = async () => {
        dashboardsStarted += 1;
        return createServer();
      };
      try {
        const stop = new AbortController();
        const served = cmdServe(svc, stop.signal);
        await until(() => listing, "the recovery to list the sandboxes");
        const startedBeforeRecovery = dashboardsStarted;
        letListFinish();
        await until(world.isReady, "serve to be ready");
        stop.abort();
        const code = await served;

        expect(startedBeforeRecovery).toBe(0);
        expect(dashboardsStarted).toBe(1);
        expect(code).toBe(0);
      } finally {
        letListFinish();
        await world.seed.close();
      }
    },
  );

  dbTest("serve returns 0 once stopped when no push is in progress", async () => {
    const { url } = await freshDb();
    const world = await servingAnImplementStep(url, { withRun: false });
    try {
      const stop = new AbortController();
      const served = cmdServe(world.svc, stop.signal);
      await until(world.isReady, "serve to be ready");
      stop.abort();
      const returned = await settlesWithin(served, 5000);
      const code = returned ? await served : null;

      expect(returned).toBe(true);
      expect(code).toBe(0);
    } finally {
      await world.seed.close();
    }
  });
});
