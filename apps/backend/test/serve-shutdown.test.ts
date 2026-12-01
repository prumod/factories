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

import { NullNotifier } from "../src/adapters/notify.js";
import { cmdServe } from "../src/cli.js";
import type { Services } from "../src/cli.js";
import { load } from "../src/config.js";
import { PgDb } from "../src/db.js";
import { cannedAgent, FakeGitHub, makeRemote, remoteSha, tmp } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import type { AgentCall } from "./fakes/local-sandboxes.js";
import { Seed, REPO } from "./e2e/seed.js";
import { ENGINE_DEF } from "./engine-definition.js";
import { GH_TOKEN, usePostgres } from "./step-harness.js";
import type { Dict } from "./step-harness.js";

const { dbTest, freshDb } = usePostgres("serve-shutdown.test.ts");

// `serve` keeps run clones and transcripts under FACTORY_DATA_DIR, which the config reads once, at import.
vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join } = process.getBuiltinModule("node:path");
  process.env.FACTORY_DATA_DIR = mkdtempSync(join(tmpdir(), "factory-serve-data-"));
});

const ISSUE = 7;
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
 * A factory whose run is in its implement stage (with `withRun`). The remote's pre-receive hook marks that the first push
 * began, then holds it until `release()` writes its go file.
 */
async function servingAnImplementStep(url: string, withRun = true) {
  // The fixture definition, for the repository the seeded run's issue is in.
  const definition = join(tmp("factory-definition-"), "definition");
  cpSync(ENGINE_DEF, definition, { recursive: true });
  const yaml = join(definition, "factory.yaml");
  writeFileSync(
    yaml,
    readFileSync(yaml, "utf8")
      .replace(/^(\s+)- owner: .*$/m, "$1- owner: example-org")
      .replace(/^(\s+)name: factory-test$/m, "$1name: example-repo"),
  );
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
  const sandboxes = new LocalSandboxes(cannedAgent({ implement: implementOk }, `token ${GH_TOKEN}`));
  const closed: Array<string> = [];
  const svc: Services = {
    configs: () => [factory],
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
      fileInstallation: () => 4242,
      tokens: () => async () => GH_TOKEN,
      accountName: async () => "example-org",
      slug: async () => "factory-test",
      installationRepositories: async () => [],
    }),
    github: () => github,
    sandboxes: () => sandboxes,
    notifier: () => new NullNotifier(),
    dashboard: () => ({ missing: ["FACTORY_PUBLIC_URL"] }),
    chat: () => ({ missing: [] }),
    api: async () => createServer(),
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
    pushBegan: () => existsSync(began),
    release: () => writeFileSync(go, ""),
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
        const { run } = await stored(url, world.runId);

        expect(returnedWhileHeld).toBe(false);
        expect(code).toBe(0);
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
        const code = await served;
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

  dbTest("serve returns 0 once stopped when no push is in progress", async () => {
    const { url } = await freshDb();
    const world = await servingAnImplementStep(url, false);
    try {
      const stop = new AbortController();
      const served = cmdServe(world.svc, stop.signal);
      await pause(300);
      stop.abort();
      const returned = await settlesWithin(served, 5000);
      const code = await served;

      expect(returned).toBe(true);
      expect(code).toBe(0);
    } finally {
      await world.seed.close();
    }
  });
});
