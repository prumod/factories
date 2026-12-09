/** The command line (src/cli.ts): argument handling and the wiring of `serve`, with fakes for every outside service. */
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import * as config from "../src/config.js";
import { load } from "../src/config.js";
import type { Config } from "../src/config.js";
import type { CommandResult, CreateSandbox, RunOptions } from "../src/ctx.js";
import { chatServices, FactoryChatAgent } from "../src/chat.js";
import type { ChatServices } from "../src/chat-routes.js";
import type { DashboardServices, DashboardSettings } from "../src/dashboard.js";
import {
  cmdRegisterRepo,
  cmdRunRecord,
  cmdSandboxExec,
  cmdServe,
  main,
  parseArgs,
  shellJoin,
  shellQuote,
  UsageError,
} from "../src/cli.js";
import type { Io, Services } from "../src/cli.js";
import type { GitHubApp } from "../src/github-app.js";
import { FakeGitHub, MemDb, tmp } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import { ROOT } from "./helpers.js";
import { ENGINE_DEF } from "./engine-definition.js";

// ajv-formats is CommonJS: under NodeNext its default import is the module object.
const addFormats = addFormatsModule.default;

type Dict = Record<string, any>;

/** A folder of two factories: the factory-test definition (the chat's), and a copy of it named `second`. The repo ships one factory. */
function twoDefinitions(): string {
  const dir = tmp("two-definitions-");
  cpSync(ENGINE_DEF, join(dir, "factory-test"), { recursive: true });
  cpSync(ENGINE_DEF, join(dir, "second"), { recursive: true });
  const chatFactory = join(dir, "factory-test", "factory.yaml");
  writeFileSync(chatFactory, readFileSync(chatFactory, "utf8").replace(/^name: .*$/m, "$&\nchat: true"));
  const second = join(dir, "second", "factory.yaml");
  writeFileSync(second, readFileSync(second, "utf8").replace(/^name: .*$/m, "name: second"));
  return dir;
}

/** The store as the CLI uses it: a MemDb with the calls `serve` and `run-record` add. */
class CliDb extends MemDb {
  events: Array<string> = [];
  async migrate(): Promise<void> {
    this.events.push("migrate");
  }
  async close(): Promise<void> {
    this.events.push("close");
  }
  async runningSteps(_factory: string) {
    return [...this.steps.values()].filter((s) => s.status === "running");
  }
  async openRuns(_factory: string) {
    return [];
  }
  async runForIssue(ref: string) {
    return [...this.runs.values()].find((r) => r.issue_ref === ref) ?? null;
  }
  override async states(runId: string) {
    return [
      {
        state: "RECEIVED",
        at: new Date("2026-01-01T00:00:00Z"),
        reason: "labelled issue",
        attempt: null,
        run_id: runId,
      },
    ];
  }
}

function captureIo(): Io & { out_: Array<string>; err_: Array<string> } {
  const out_: Array<string> = [];
  const err_: Array<string> = [];
  return { out: (t) => out_.push(t), err: (t) => err_.push(t), out_, err_ };
}

const saved: Dict = {};
const KEYS = [
  "ANTHROPIC_API_KEY",
  "FACTORY_SLACK_WEBHOOK_URL",
  "FACTORY_SECRETS_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "COPILOTKIT_TELEMETRY_DISABLED",
];
let secrets: string;
beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.FACTORY_SLACK_WEBHOOK_URL;
  secrets = tmp("factory-secrets-");
  process.env.FACTORY_SECRETS_DIR = secrets;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("argument handling", () => {
  test("serve takes no arguments", () => {
    expect(parseArgs(["serve"])).toEqual({ cmd: "serve" });
    expect(() => parseArgs(["serve", "now"])).toThrow(UsageError);
  });

  test("run-record needs --issue", () => {
    expect(parseArgs(["run-record", "--issue", "o/r#4"])).toEqual({ cmd: "run-record", issue: "o/r#4" });
    expect(parseArgs(["run-record", "--issue=o/r#4"])).toEqual({ cmd: "run-record", issue: "o/r#4" });
    expect(() => parseArgs(["run-record"])).toThrow(/--issue/);
    expect(() => parseArgs(["run-record", "--issue"])).toThrow(/expected one argument/);
    expect(() => parseArgs(["run-record", "--issue", "o/r#4", "extra"])).toThrow(/unrecognized/);
  });

  test("sandbox-exec takes an optional --factory, then the command after --", () => {
    expect(parseArgs(["sandbox-exec", "--", "echo", "-n", "hi"])).toEqual({
      cmd: "sandbox-exec",
      factory: null,
      command: ["echo", "-n", "hi"],
    });
    expect(parseArgs(["sandbox-exec", "echo", "hi"])).toEqual({
      cmd: "sandbox-exec",
      factory: null,
      command: ["echo", "hi"],
    });
    expect(parseArgs(["sandbox-exec", "--factory", "cairn", "--", "id"])).toEqual({
      cmd: "sandbox-exec",
      factory: "cairn",
      command: ["id"],
    });
    expect(parseArgs(["sandbox-exec", "--factory=cairn", "id"])).toEqual({
      cmd: "sandbox-exec",
      factory: "cairn",
      command: ["id"],
    });
    expect(() => parseArgs(["sandbox-exec", "--factory"])).toThrow(/expected one argument/);
    expect(() => parseArgs(["sandbox-exec"])).toThrow(/needs a command/);
    expect(() => parseArgs(["sandbox-exec", "--"])).toThrow(/needs a command/);
  });

  test("no command or an unknown one is an error", () => {
    expect(() => parseArgs([])).toThrow(/command is required/);
    expect(() => parseArgs(["frobnicate"])).toThrow(/invalid choice/);
  });

  test("main prints the usage on stderr and exits 2", async () => {
    const io = captureIo();
    expect(await main(["frobnicate"], {} as Services, io)).toBe(2);
    expect(io.err_.join("")).toContain("usage: factory");
    expect(io.out_).toEqual([]);
  });

  test("shell quoting matches shlex.join", () => {
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("plain-word/1.2")).toBe("plain-word/1.2");
    expect(shellQuote("a_b")).toBe("'a_b'");
    expect(shellJoin(["echo", "a b", "it's", "$HOME", "x=1:2,3@4%5+6"])).toBe(
      `echo 'a b' 'it'"'"'s' '$HOME' x=1:2,3@4%5+6`,
    );
  });
});

describe("serve", () => {
  function services(over: { order: Array<string>; db: CliDb; abort: AbortController; cfgs?: Array<Config> }) {
    const gh = new FakeGitHub(load(ENGINE_DEF).targetRepo);
    const calls: Dict = { notifier: [], github: [], intake: null, apis: [] };
    const appToken = async () => "ghs_app_installation_token";
    const sandboxes = new LocalSandboxes(() => undefined);
    const realList = sandboxes.list.bind(sandboxes);
    sandboxes.list = async () => {
      over.order.push("recover");
      return realList();
    };
    const svc: Services = {
      configs: () => over.cfgs ?? [load(ENGINE_DEF)],
      db: () => over.db as unknown as ReturnType<Services["db"]>,
      githubApp: () => ({
        fileInstallation: () => 678,
        tokens: () => appToken,
        accountName: async () => "example-org",
        slug: async () => "example-app",
        installationRepositories: async () => [],
      }),
      github: (tokens) => {
        calls.github.push(tokens);
        return gh;
      },
      sandboxes: () => sandboxes,
      notifier: (url) => {
        calls.notifier.push(url);
        return { notify: async () => undefined };
      },
      dashboard: () => ({ missing: ["FACTORY_PUBLIC_URL"] }),
      chat: (cfgs, settings, db) => chatServices(cfgs, settings, db),
      dashboardServer: async () => {
        throw new Error("the dashboard is off in these tests");
      },
      api: async (_db, ready) => {
        over.order.push("api");
        calls.apis.push({ ready });
        return { close: () => void over.order.push("api closed") } as any;
      },
    };
    return { svc, calls, gh, sandboxes };
  }

  test("migrates, serves the health check, recovers, then loops until stopped", async () => {
    const order: Array<string> = [];
    const db = new CliDb();
    const abort = new AbortController();
    const origOpen = db.openRuns.bind(db);
    db.openRuns = async (factory: string) => {
      order.push("tick");
      abort.abort();
      return origOpen(factory);
    };
    const origMigrate = db.migrate.bind(db);
    db.migrate = async () => {
      order.push("migrate");
      return origMigrate();
    };
    const { svc, calls } = services({ order, db, abort });
    expect(await cmdServe(svc, abort.signal)).toBe(0);
    // The first tick polls the intake (which lists open runs) and then advances the open runs.
    expect(order).toEqual(["migrate", "api", "recover", "tick", "tick", "api closed"]);
    // The GitHub client gets the App's token source, not a token string.
    expect(calls.github).toHaveLength(1);
    expect(typeof calls.github[0]).toBe("function");
    expect(calls.apis[0].ready.isSet()).toBe(true);
    expect(db.events).toContain("close");
  });

  test("the health check is not ready before recovery has finished", async () => {
    const order: Array<string> = [];
    const db = new CliDb();
    const abort = new AbortController();
    let readyAtRecover: boolean | null = null;
    const { svc, calls, sandboxes } = services({ order, db, abort });
    sandboxes.list = async () => {
      readyAtRecover = calls.apis[0].ready.isSet();
      abort.abort();
      return [];
    };
    await cmdServe(svc, abort.signal);
    expect(readyAtRecover).toBe(false);
    expect(calls.apis[0].ready.isSet()).toBe(true);
  });

  test("every definition gets its own engine: each recovers and polls its own factory's runs", async () => {
    const cfgs = config.loadAll(twoDefinitions());
    expect(cfgs.length).toBeGreaterThan(1);
    const order: Array<string> = [];
    const db = new CliDb();
    const abort = new AbortController();
    const ticked: Array<string> = [];
    db.openRuns = async (factory: string) => {
      ticked.push(factory);
      if (new Set(ticked).size === cfgs.length) abort.abort();
      return [];
    };
    const recovered: Array<string> = [];
    db.runningSteps = async (factory: string) => {
      recovered.push(factory);
      return [];
    };
    const { svc, gh } = services({ order, db, abort, cfgs });
    const polled = new Set<string>();
    const real = gh.paged.bind(gh);
    // The fake GitHub holds one repo's issues; the other factories' repos have none.
    gh.paged = async (path: string, params?: any) => {
      polled.add(path);
      return path.startsWith(`/repos/${load(ENGINE_DEF).targetRepo}/`) ? real(path, params) : [];
    };
    expect(await cmdServe(svc, abort.signal)).toBe(0);
    const names = cfgs.map((c) => c.name);
    expect(recovered).toEqual(names);
    expect([...new Set(ticked)].sort()).toEqual([...names].sort());
    for (const c of cfgs) expect(polled).toContain(`/repos/${c.targetRepo}/issues`);
  });

  test("refuses to start with ANTHROPIC_API_KEY set, before it touches anything", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-x";
    const order: Array<string> = [];
    const { svc } = services({ order, db: new CliDb(), abort: new AbortController() });
    expect(await cmdServe(svc)).toBe(2);
    expect(order).toEqual([]);
  });

  test("with the dashboard's settings, the dashboard gets its own server, closed on stop", async () => {
    const order: Array<string> = [];
    const abort = new AbortController();
    abort.abort();
    const { svc } = services({ order, db: new CliDb(), abort });
    const settings = { factories: [] } as unknown as DashboardSettings;
    const started: Array<DashboardSettings> = [];
    svc.dashboard = () => settings;
    svc.dashboardServer = async (s) => {
      started.push(s);
      order.push("dashboard");
      return { close: () => void order.push("dashboard closed") } as any;
    };
    await cmdServe(svc, abort.signal);
    expect(started).toEqual([settings]);
    // The dashboard listens after recovery: an operator action cannot race a re-attached step (ADR 0005).
    expect(order).toEqual(["api", "recover", "dashboard", "dashboard closed", "api closed"]);
  });

  /** Serve once with the dashboard on, its data in `dataDir`; the services the dashboard got. */
  async function servedDashboard(
    dataDir = tmp("factory-data-"),
    over: { db?: CliDb; cfgs?: Array<Config> } = {},
  ): Promise<DashboardServices> {
    const abort = new AbortController();
    abort.abort();
    const { svc } = services({
      order: [],
      db: over.db ?? new CliDb(),
      abort,
      ...(over.cfgs ? { cfgs: over.cfgs } : {}),
    });
    const got: Array<DashboardServices> = [];
    svc.dashboard = () => ({ factories: [], dataDir }) as unknown as DashboardSettings;
    svc.dashboardServer = async (_s, served) => {
      got.push(served);
      return { close: () => undefined } as any;
    };
    await cmdServe(svc, abort.signal);
    return got[0]!;
  }

  test("the dashboard gets the engine's operator actions and the chat, which runs in its own Claude config dir in the data dir", async () => {
    const dataDir = tmp("factory-data-");
    const dir = join(dataDir, "chat", "claude");
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-x";
    const served = await servedDashboard(dataDir);
    expect(typeof served.actions.approveRun).toBe("function");
    expect(served.chat?.agent).toBeInstanceOf(FactoryChatAgent);
    expect(typeof served.chat?.history.load).toBe("function");
    // Created, and set for the Agent SDK's in-process session reads.
    expect(existsSync(dir)).toBe(true);
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(dir);
  });

  test("with several definitions, the dashboard's operator action goes to the engine of the run's own factory", async () => {
    const cfgs = config.loadAll(twoDefinitions());
    expect(cfgs.length).toBeGreaterThan(1);
    const second = cfgs[1]!;
    const db = new CliDb();
    const waiting = db.addRun({
      id: "run-second",
      factory: second.name,
      state: "AWAIT_PLAN_APPROVAL",
      waiting_since: new Date(),
      ticket: { ref: `${second.targetRepo}#5` },
    });
    // The plan the operator approves was written by the plan stage's Worker, which chose the route it goes on.
    db.addStep(waiting, {
      id: "run-second-s2-t1",
      state: "plan",
      role: "planner",
      status: "succeeded",
      outcome: { route: "implement" },
    });
    const served = await servedDashboard(tmp("factory-data-"), { db, cfgs });
    const { run } = await served.actions.approveRun("run-second", db.runs.get("run-second")!.state_seq);
    expect(run).toMatchObject({ id: "run-second", factory: second.name, state: "implement" });
    expect(db.runs.get("run-second")!.state).toBe("implement");
  });

  test("the chat is the services' chat, so a test backend can serve one without a model", async () => {
    const abort = new AbortController();
    abort.abort();
    const { svc } = services({ order: [], db: new CliDb(), abort });
    const fake = {
      history: { load: async () => ({ headId: null, messages: [] }), append: async () => undefined },
      agent: {},
    } as unknown as ChatServices;
    const asked: Array<unknown> = [];
    svc.dashboard = () => ({ factories: [], dataDir: tmp("factory-data-") }) as unknown as DashboardSettings;
    svc.chat = (cfgs, _settings, db) => (asked.push([cfgs.map((c) => c.name), db]), fake);
    const got: Array<DashboardServices> = [];
    svc.dashboardServer = async (_s, served) => (got.push(served), { close: () => undefined } as any);
    await cmdServe(svc, abort.signal);
    expect(got[0]!.chat).toBe(fake);
    // One chat for every factory the process runs.
    expect(asked).toEqual([[[load(ENGINE_DEF).name], expect.anything()]]);
  });

  test("the chat's deployment sets CopilotKit's telemetry off, not its route factory", async () => {
    delete process.env.COPILOTKIT_TELEMETRY_DISABLED;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-x";
    await servedDashboard();
    expect(process.env.COPILOTKIT_TELEMETRY_DISABLED).toBe("true");
  });

  test("without the subscription token the dashboard runs without the chat", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const served = await servedDashboard();
    expect(served.chat).toBeUndefined();
    expect(typeof served.actions.retryRun).toBe("function");
  });

  test("a Slack webhook turns the notifier on", async () => {
    process.env.FACTORY_SLACK_WEBHOOK_URL = "https://hooks.example.test/T/B/X";
    const abort = new AbortController();
    abort.abort();
    const { svc, calls } = services({ order: [], db: new CliDb(), abort });
    await cmdServe(svc, abort.signal);
    expect(calls.notifier).toEqual(["https://hooks.example.test/T/B/X"]);
  });

  test("the intake gets one trigger per issue_assigned automation of the definition", async () => {
    const cfg: Config = load(ENGINE_DEF);
    const order: Array<string> = [];
    const db = new CliDb();
    const abort = new AbortController();
    const { svc, gh } = services({ order, db, abort });
    const polled: Array<string> = [];
    const real = gh.paged.bind(gh);
    gh.paged = async (path: string, params?: any) => {
      polled.push(path);
      return real(path, params);
    };
    db.openRuns = async () => {
      abort.abort();
      return [];
    };
    await cmdServe(svc, abort.signal);
    const expected = cfg.issueTriggers().filter((t) => t.filter.assignees.length > 0);
    expect(expected.length).toBeGreaterThan(0);
    expect(polled.filter((p) => p === `/repos/${cfg.targetRepo}/issues`).length).toBe(
      expected.reduce((n, t) => n + t.filter.assignees.length, 0),
    );
  });

  test("with no registry, the folder in the image loads and GitHub is not asked for definitions", async () => {
    const db = new CliDb();
    const abort = new AbortController();
    abort.abort();
    const { svc, gh } = services({ order: [], db, abort });
    expect(await cmdServe(svc, abort.signal)).toBe(0);
    expect(gh.calls.filter((c) => c.includes("/git/"))).toEqual([]);
  });
});

describe("the repository registry", () => {
  const PATH = ".prumod-factory";
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.FACTORY_DEFINITIONS_PATH;
    process.env.FACTORY_DEFINITIONS_PATH = PATH;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.FACTORY_DEFINITIONS_PATH;
    else process.env.FACTORY_DEFINITIONS_PATH = saved;
  });

  /** Serve once, stopped at once, with the dashboard on; the services the dashboard got. */
  async function served(over: { cfgs: () => Array<Config> }) {
    const db = new CliDb();
    const registrationsRead = vi.spyOn(db, "registrations");
    const abort = new AbortController();
    abort.abort();
    const gh = new FakeGitHub(load(ENGINE_DEF).targetRepo);
    const got: Array<DashboardServices> = [];
    const svc: Services = {
      configs: over.cfgs,
      db: () => db as unknown as ReturnType<Services["db"]>,
      githubApp: () => ({
        slug: async () => "example-app",
        fileInstallation: () => null,
        tokens: () => async () => "t",
        accountName: async () => "example-org",
        installationRepositories: async () => [],
      }),
      github: () => gh,
      sandboxes: () => new LocalSandboxes(() => undefined),
      notifier: () => ({ notify: async () => undefined }),
      dashboard: () => ({ factories: [], dataDir: tmp("factory-data-") }) as unknown as DashboardSettings,
      chat: () => ({ history: {}, agent: {} }) as unknown as ChatServices,
      dashboardServer: async (_s, services) => (got.push(services), { close: () => undefined } as any),
      api: async () => ({ close: () => undefined }) as any,
    };
    const code = await cmdServe(svc, abort.signal);
    return { code, services: got[0]!, registrationsRead };
  }

  test("starts with no definition in the image: only the dashboard runs, with the registry and no chat yet", async () => {
    const { code, services } = await served({
      cfgs: () => {
        throw new config.NoDefinitionsError("no factory definition in the image");
      },
    });
    expect(code).toBe(0);
    expect(services.registry).toBeDefined();
    expect(services.chat).toBeUndefined();
  });

  test("an image with no definition and no registry still refuses to start", async () => {
    delete process.env.FACTORY_DEFINITIONS_PATH;
    await expect(
      served({
        cfgs: () => {
          throw new config.NoDefinitionsError("no factory definition in the image");
        },
      }),
    ).rejects.toThrow(/no factory definition/);
  });
});

describe("run-record", () => {
  const validator = (() => {
    const ajv = new Ajv2020({ strict: false });
    addFormats(ajv);
    return ajv.compile(JSON.parse(readFileSync(join(ROOT, "schemas/run-record.schema.json"), "utf8")));
  })();

  test("prints the latest record as JSON that validates against the schema", async () => {
    const db = new CliDb();
    const ref = `${load(ENGINE_DEF).targetRepo}#3`;
    db.addRun({ id: "run-1", ticket: { ref } });
    const io = captureIo();
    expect(
      await cmdRunRecord({ configs: () => [load(ENGINE_DEF)], db: () => db } as unknown as Services, ref, io),
    ).toBe(0);
    const record = JSON.parse(io.out_.join(""));
    expect(record.run_id).toBe("run-1");
    expect(record.factory).toBe("factory-test");
    expect(validator(record), JSON.stringify(validator.errors)).toBe(true);
    expect(db.events).toEqual(["close"]);
  });

  test("exits 3 with the reason on stderr when the issue has no run", async () => {
    const db = new CliDb();
    const io = captureIo();
    expect(
      await cmdRunRecord({ configs: () => [load(ENGINE_DEF)], db: () => db } as unknown as Services, "o/r#1", io),
    ).toBe(3);
    expect(io.err_.join("")).toBe("no run for o/r#1\n");
    expect(io.out_).toEqual([]);
    expect(db.events).toEqual(["close"]);
  });
});

describe("register-repo", () => {
  const on = { FACTORY_ENVIRONMENT: "staging" };

  /** A store with one GitHub connection, and a GitHub App whose installation lists what `list` returns. */
  async function store(list: () => Promise<Array<{ id: number; name: string }>>) {
    const db = new CliDb();
    await db.addCodeHostConnection({ kind: "github", installation_id: 1, account_name: "prumod" });
    const unused = async (): Promise<never> => {
      throw new Error("register-repo does not call this");
    };
    const app: GitHubApp = {
      fileInstallation: () => null,
      tokens: () => unused,
      accountName: unused,
      slug: unused,
      installationRepositories: list,
    };
    const svc = { db: () => db, githubApp: () => app } as unknown as Services;
    return { db, svc };
  }

  test("parses --repo as OWNER/NAME, in either spelling", () => {
    expect(parseArgs(["register-repo", "--repo", "prumod/factory-test"])).toEqual({
      cmd: "register-repo",
      repo: "prumod/factory-test",
    });
    expect(parseArgs(["register-repo", "--repo=prumod/factory-test"])).toEqual({
      cmd: "register-repo",
      repo: "prumod/factory-test",
    });
    expect(() => parseArgs(["register-repo"])).toThrow(/--repo/);
    expect(() => parseArgs(["register-repo", "--repo", "factory-test"])).toThrow(/OWNER\/NAME/);
    expect(() => parseArgs(["register-repo", "--repo", "prumod/factory-test", "extra"])).toThrow(/unrecognized/);
  });

  test("is off unless the container's FACTORY_ENVIRONMENT is staging, and opens no database", async () => {
    const { db, svc } = await store(async () => [{ id: 7, name: "prumod/factory-test" }]);
    for (const env of [{}, { FACTORY_ENVIRONMENT: "" }, { FACTORY_ENVIRONMENT: "production" }]) {
      const io = captureIo();
      expect(await cmdRegisterRepo(svc, "prumod/factory-test", io, env)).toBe(2);
      expect(io.err_.join("")).toContain("FACTORY_ENVIRONMENT=staging");
    }
    expect(db.events).toEqual([]);
    expect(await db.registrations()).toEqual([]);
  });

  test("registers a visible repository with the connection that holds it, as the dashboard does", async () => {
    const { db, svc } = await store(async () => [{ id: 7, name: "prumod/factory-test" }]);
    const io = captureIo();
    expect(await cmdRegisterRepo(svc, "Prumod/Factory-Test", io, on)).toBe(0);
    expect(io.out_.join("")).toBe("registered prumod/factory-test\n");
    expect(io.err_).toEqual([]);
    expect(await db.registrations()).toEqual([
      expect.objectContaining({ repo: "prumod/factory-test", repo_id: 7, connection_id: 1 }),
    ]);
    expect(db.events).toEqual(["close"]);
  });

  test("refuses a repository no connection can see, and a second registration, without writing", async () => {
    const { db, svc } = await store(async () => [{ id: 7, name: "prumod/factory-test" }]);
    const io = captureIo();
    expect(await cmdRegisterRepo(svc, "prumod/other", io, on)).toBe(4);
    expect(io.err_.join("")).toBe("no connected GitHub account lets the factory see prumod/other\n");
    expect(await cmdRegisterRepo(svc, "prumod/factory-test", io, on)).toBe(0);
    expect(await cmdRegisterRepo(svc, "prumod/factory-test", io, on)).toBe(4);
    expect(io.err_.join("")).toContain("prumod/factory-test is already registered\n");
    expect(await db.registrations()).toHaveLength(1);
  });

  test("reports a GitHub listing failure on stderr and exits 1, with nothing written", async () => {
    const { db, svc } = await store(async () => {
      throw new Error("rate limited");
    });
    const io = captureIo();
    expect(await cmdRegisterRepo(svc, "prumod/factory-test", io, on)).toBe(1);
    expect(io.err_.join("")).toMatch(/could not list the repositories .*rate limited/);
    expect(await db.registrations()).toEqual([]);
    expect(db.events).toEqual(["close"]);
  });
});

describe("sandbox-exec", () => {
  function fakeSandboxes(result: CommandResult, order: Array<string>) {
    const seen: { created?: CreateSandbox; command?: string; opts?: RunOptions } = {};
    const client = {
      create: async (o: CreateSandbox) => {
        order.push("create");
        seen.created = o;
        return "sb-1";
      },
      run: async (_id: string, command: string, opts: RunOptions) => {
        order.push("run");
        seen.command = command;
        seen.opts = opts;
        return result;
      },
      delete: async (id: string) => void order.push(`delete ${id}`),
    };
    return { client, seen };
  }

  test("runs the quoted command in a fresh sandbox with the agent spec, prints its output, exits with its code, and deletes the sandbox", async () => {
    const cfg = load(ENGINE_DEF);
    const order: Array<string> = [];
    const { client, seen } = fakeSandboxes({ exitCode: 7, stdout: "out\n", stderr: "err\n" }, order);
    const io = captureIo();
    const code = await cmdSandboxExec(
      { configs: () => [cfg], sandboxes: () => client } as unknown as Services,
      null,
      ["sh", "-c", "echo 'a b'; exit 7"],
      io,
    );
    expect(code).toBe(7);
    expect(io.out_.join("")).toBe("out\n");
    expect(io.err_.join("")).toBe("err\n");
    expect(order).toEqual(["create", "run", "delete sb-1"]);
    const spec = cfg.runner(cfg.defaultRunner);
    const [uid, gid] = cfg.sandboxUser;
    expect(seen.created).toMatchObject({
      image: spec.image,
      egressAllow: spec.egress,
      cpu: spec.cpu,
      memory: spec.memory,
      uid,
      gid,
      env: {},
    });
    expect(seen.created?.metadata).toEqual({ factory: cfg.name, "factory-run": "sandbox-exec" });
    expect(seen.command).toBe(`sh -c 'echo '"'"'a b'"'"'; exit 7'`);
    expect(seen.opts).toMatchObject({ uid, gid, cwd: "/workspace" });
  });

  test("deletes the sandbox when the command cannot run", async () => {
    const order: Array<string> = [];
    const { client } = fakeSandboxes({ exitCode: 0, stdout: "", stderr: "" }, order);
    client.run = async () => {
      throw new Error("sandbox gone");
    };
    await expect(
      cmdSandboxExec(
        { configs: () => [load(ENGINE_DEF)], sandboxes: () => client } as unknown as Services,
        null,
        ["true"],
        captureIo(),
      ),
    ).rejects.toThrow("sandbox gone");
    expect(order).toEqual(["create", "delete sb-1"]);
  });

  test("--factory picks that factory's runner; an unknown name exits 2 before any sandbox", async () => {
    const cfgs = config.loadAll(ENGINE_DEF);
    const target = cfgs.at(-1)!;
    const order: Array<string> = [];
    const { client, seen } = fakeSandboxes({ exitCode: 0, stdout: "", stderr: "" }, order);
    const svc = { configs: () => cfgs, sandboxes: () => client } as unknown as Services;
    expect(await main(["sandbox-exec", "--factory", target.name, "--", "true"], svc, captureIo())).toBe(0);
    expect(seen.created).toMatchObject({
      image: target.runner(target.defaultRunner).image,
      metadata: { factory: target.name },
    });
    order.length = 0;
    const io = captureIo();
    expect(await main(["sandbox-exec", "--factory", "nope", "--", "true"], svc, io)).toBe(2);
    expect(io.err_.join("")).toContain("no factory named nope");
    expect(order).toEqual([]);
  });
});
