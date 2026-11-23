/** The command line (src/cli.ts): argument handling and the wiring of `serve`, with fakes for every outside service. */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule, { type FormatsPlugin } from "ajv-formats";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import * as config from "../src/config.js";
import { load, type Config } from "../src/config.js";
import type { CommandResult, CreateSandbox, RunOptions } from "../src/ctx.js";
import { chatServices, FactoryChatAgent } from "../src/chat.js";
import type { ChatServices } from "../src/chat-routes.js";
import type { DashboardServices, DashboardSettings } from "../src/dashboard.js";
import { GitHubError } from "../src/adapters/github.js";
import { currentFetched, definitionFolder, fetchDefinitions, recordCurrent } from "../src/definition-source.js";
import { cmdRunRecord, cmdSandboxExec, cmdServe, main, parseArgs, shellJoin, shellQuote, UsageError, type Io, type Services } from "../src/cli.js";
import { FakeGitHub, LocalSandboxes, MemDb, tmp, walkFiles } from "./fakes.js";
import { ROOT, DEF, DEFINITIONS } from "./helpers.js";

// ajv-formats is CommonJS: under NodeNext its default import is the module object.
const addFormats = (addFormatsModule as unknown as { default: FormatsPlugin }).default;

type Dict = Record<string, any>;

/** The store as the CLI uses it: a MemDb with the calls `serve` and `run-record` add. */
class CliDb extends MemDb {
  events: string[] = [];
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
    return [{ state: "RECEIVED", at: new Date("2026-01-01T00:00:00Z"), reason: "labelled issue", attempt: null, run_id: runId }];
  }
}

function captureIo(): Io & { out_: string[]; err_: string[] } {
  const out_: string[] = [];
  const err_: string[] = [];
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
    expect(parseArgs(["sandbox-exec", "--", "echo", "-n", "hi"])).toEqual({ cmd: "sandbox-exec", factory: null, command: ["echo", "-n", "hi"] });
    expect(parseArgs(["sandbox-exec", "echo", "hi"])).toEqual({ cmd: "sandbox-exec", factory: null, command: ["echo", "hi"] });
    expect(parseArgs(["sandbox-exec", "--factory", "cairn", "--", "id"])).toEqual({ cmd: "sandbox-exec", factory: "cairn", command: ["id"] });
    expect(parseArgs(["sandbox-exec", "--factory=cairn", "id"])).toEqual({ cmd: "sandbox-exec", factory: "cairn", command: ["id"] });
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
    expect(shellJoin(["echo", "a b", "it's", "$HOME", "x=1:2,3@4%5+6"])).toBe(`echo 'a b' 'it'"'"'s' '$HOME' x=1:2,3@4%5+6`);
  });
});

describe("serve", () => {
  function services(over: { order: string[]; db: CliDb; abort: AbortController; cfgs?: Config[] }) {
    const gh = new FakeGitHub(load(DEF).targetRepo);
    const calls: Dict = { notifier: [], github: [], intake: null, apis: [] };
    const appToken = async () => "ghs_app_installation_token";
    const sandboxes = new LocalSandboxes(() => undefined);
    const realList = sandboxes.list.bind(sandboxes);
    sandboxes.list = async () => {
      over.order.push("recover");
      return realList();
    };
    const svc: Services = {
      configs: () => over.cfgs ?? [load(DEF)],
      definitionSources: () => [],
      db: () => over.db as unknown as ReturnType<Services["db"]>,
      githubApp: () => ({ fileInstallation: () => 678, tokens: () => appToken, accountName: async () => "example-org", slug: async () => "example-app", installationRepositories: async () => [] }),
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
    const order: string[] = [];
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
    const order: string[] = [];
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
    const cfgs = config.loadAll(DEFINITIONS);
    expect(cfgs.length).toBeGreaterThan(1);
    const order: string[] = [];
    const db = new CliDb();
    const abort = new AbortController();
    const ticked: string[] = [];
    db.openRuns = async (factory: string) => {
      ticked.push(factory);
      if (new Set(ticked).size === cfgs.length) abort.abort();
      return [];
    };
    const recovered: string[] = [];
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
      return path.startsWith(`/repos/${load(DEF).targetRepo}/`) ? real(path, params) : [];
    };
    expect(await cmdServe(svc, abort.signal)).toBe(0);
    const names = cfgs.map((c) => c.name);
    expect(recovered).toEqual(names);
    expect([...new Set(ticked)].sort()).toEqual([...names].sort());
    for (const c of cfgs) expect(polled).toContain(`/repos/${c.targetRepo}/issues`);
  });

  test("refuses to start with ANTHROPIC_API_KEY set, before it touches anything", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-x";
    const order: string[] = [];
    const { svc } = services({ order, db: new CliDb(), abort: new AbortController() });
    expect(await cmdServe(svc)).toBe(2);
    expect(order).toEqual([]);
  });

  test("with the dashboard's settings, the dashboard gets its own server, closed on stop", async () => {
    const order: string[] = [];
    const abort = new AbortController();
    abort.abort();
    const { svc } = services({ order, db: new CliDb(), abort });
    const settings = { factories: [] } as unknown as DashboardSettings;
    const started: DashboardSettings[] = [];
    svc.dashboard = () => settings;
    svc.dashboardServer = async (s) => {
      started.push(s);
      order.push("dashboard");
      return { close: () => void order.push("dashboard closed") } as any;
    };
    await cmdServe(svc, abort.signal);
    expect(started).toEqual([settings]);
    expect(order).toEqual(["api", "dashboard", "recover", "dashboard closed", "api closed"]);
  });

  /** Serve once with the dashboard on, its data in `dataDir`; the services the dashboard got. */
  async function servedDashboard(dataDir = tmp("factory-data-"), over: { db?: CliDb; cfgs?: Config[] } = {}): Promise<DashboardServices> {
    const abort = new AbortController();
    abort.abort();
    const { svc } = services({ order: [], db: over.db ?? new CliDb(), abort, ...(over.cfgs ? { cfgs: over.cfgs } : {}) });
    const got: DashboardServices[] = [];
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
    const cfgs = config.loadAll(DEFINITIONS);
    expect(cfgs.length).toBeGreaterThan(1);
    const second = cfgs[1]!;
    const db = new CliDb();
    db.addRun({ id: "run-second", factory: second.name, state: "AWAIT_PLAN_APPROVAL", waiting_since: new Date(), ticket: { ref: `${second.targetRepo}#5` } });
    const served = await servedDashboard(tmp("factory-data-"), { db, cfgs });
    const { run } = await served.actions.approveRun("run-second", db.runs.get("run-second")!.state_seq);
    expect(run).toMatchObject({ id: "run-second", factory: second.name, state: "IMPLEMENT" });
    expect(db.runs.get("run-second")!.state).toBe("IMPLEMENT");
  });

  test("the chat is the services' chat, so a test backend can serve one without a model", async () => {
    const abort = new AbortController();
    abort.abort();
    const { svc } = services({ order: [], db: new CliDb(), abort });
    const fake = { history: { load: async () => ({ headId: null, messages: [] }), append: async () => undefined }, agent: {} } as unknown as ChatServices;
    const asked: unknown[] = [];
    svc.dashboard = () => ({ factories: [], dataDir: tmp("factory-data-") }) as unknown as DashboardSettings;
    svc.chat = (cfgs, _settings, db) => (asked.push([cfgs.map((c) => c.name), db]), fake);
    const got: DashboardServices[] = [];
    svc.dashboardServer = async (_s, served) => (got.push(served), { close: () => undefined } as any);
    await cmdServe(svc, abort.signal);
    expect(got[0]!.chat).toBe(fake);
    // One chat for every factory the process runs.
    expect(asked).toEqual([[[load(DEF).name], expect.anything()]]);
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
    const cfg: Config = load(DEF);
    const order: string[] = [];
    const db = new CliDb();
    const abort = new AbortController();
    const { svc, gh } = services({ order, db, abort });
    const polled: string[] = [];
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

  describe("from a config fetched from a definitions repo", () => {
    const REPO = "acme/definitions";
    const SETTINGS = { repo: REPO, branch: "main", path: "", pollSeconds: 60 };

    /** The factory-test definition as the files of a definitions repo: one directory per factory. */
    function definitionsRepoFiles(prefix = ""): Record<string, string> {
      return Object.fromEntries(walkFiles(DEF).map((f) => [`${prefix}factory-test/${f.slice(DEF.length + 1)}`, readFileSync(f, "utf-8")]));
    }

    /** `services()` with the definitions source on: configs load from the folder the core hands over. */
    function fetchedServices(opts: { settings?: Partial<typeof SETTINGS> | null } = {}) {
      const order: string[] = [];
      const abort = new AbortController();
      abort.abort();
      const dataDir = tmp("factory-data-");
      const base = services({ order, db: new CliDb(), abort });
      const loaded: Array<{ dir: string; sha: string | null }> = [];
      const realJson = base.gh.json.bind(base.gh);
      base.gh.json = async (...args: Parameters<typeof realJson>) => {
        order.push("fetch");
        return realJson(...args);
      };
      base.svc.definitionSources = () => (opts.settings === null ? [] : [{ ...SETTINGS, ...opts.settings, dataDir }]);
      base.svc.configs = (from) => {
        order.push("load");
        for (const f of from ?? [{ dir: DEFINITIONS, sha: null }]) loaded.push({ dir: f.dir, sha: f.sha });
        return from ? config.loadFolders(from.map((f) => ({ dir: f.dir, sha: f.sha }))) : [load(DEF)];
      };
      return { ...base, order, abort, dataDir, loaded };
    }

    test("first boot fetches the definitions before it loads them, and runs that config", async () => {
      const { svc, gh, order, abort, dataDir, loaded, calls } = fetchedServices();
      const sha = gh.pushDefinitions(REPO, "main", definitionsRepoFiles());
      expect(await cmdServe(svc, abort.signal)).toBe(0);
      expect(order.indexOf("fetch")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("fetch")).toBeLessThan(order.indexOf("load"));
      expect(loaded).toHaveLength(1);
      expect(loaded[0]!.sha).toBe(sha);
      // The folder it loaded lives on the data volume and holds the fetched files.
      expect(loaded[0]!.dir.startsWith(dataDir)).toBe(true);
      expect(readFileSync(join(loaded[0]!.dir, "factory-test", "factory.yaml"), "utf-8")).toBe(readFileSync(join(DEF, "factory.yaml"), "utf-8"));
      expect(calls.apis[0].ready.isSet()).toBe(true);
    });

    /** The chat prompt with a typo that validation does not see: templates are not type-checked. */
    const brokenChatPrompt = () => {
      const path = "factory-test/prompts/chat.tsx";
      const text = definitionsRepoFiles()[path]!;
      expect(text).toContain("{f.targetRepo}");
      return { [path]: text.replace("{f.targetRepo}", '{f.targetRepos.join(", ")}') };
    };

    /** What `cmdServe` logged to stderr while `run` ran. */
    async function logged(run: () => Promise<unknown>): Promise<string> {
      const lines: string[] = [];
      const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: any) => (lines.push(String(chunk)), true));
      try {
        await run();
      } finally {
        spy.mockRestore();
      }
      return lines.join("");
    }

    test("a failed first fetch refuses to start: non-zero, no config loaded, no database opened", async () => {
      const { svc, order, abort, loaded } = fetchedServices();
      const db = svc.db() as unknown as CliDb;
      // Nothing was pushed to REPO: GitHub answers 404 to an App that is not installed on it.
      let code = -1;
      const log = await logged(async () => void (code = await cmdServe(svc, abort.signal)));
      expect(code).toBe(2);
      expect(loaded).toEqual([]);
      expect(order).not.toContain("load");
      expect(db.events).toEqual([]);
      // The error names the repo to fix.
      expect(log).toContain("Refusing to start");
      expect(log).toContain(`not installed on ${REPO}`);
    });

    test("a GitHub outage on first boot refuses to start", async () => {
      const { svc, gh, abort, loaded } = fetchedServices();
      gh.pushDefinitions(REPO, "main", definitionsRepoFiles());
      gh.definitionsError = new GitHubError("GET /repos/acme/definitions/git/ref/heads/main: HTTP 503: unavailable", 503);
      let code = -1;
      const log = await logged(async () => void (code = await cmdServe(svc, abort.signal)));
      expect(code).toBe(2);
      expect(loaded).toEqual([]);
      expect(log).toContain("HTTP 503");
    });

    test("first-boot definitions that fail validation refuse to start and are not kept for the next start", async () => {
      const { svc, gh, abort, loaded } = fetchedServices();
      gh.pushDefinitions(REPO, "main", { ...definitionsRepoFiles(), "factory-test/factory.yaml": "schemaVersion: v1alpha1\nname: broken\n" });
      let code = -1;
      const log = await logged(async () => void (code = await cmdServe(svc, abort.signal)));
      expect(code).toBe(2);
      expect(loaded).toEqual([]);
      expect(log).toContain("INVALID");
      // A later start with a fixed branch fetches again instead of loading the rejected folder.
      gh.pushDefinitions(REPO, "main", definitionsRepoFiles());
      expect(await cmdServe(svc, abort.signal)).toBe(0);
      expect(loaded).toHaveLength(1);
    });

    test("first-boot definitions that pass validation but fail to load refuse to start and are not kept", async () => {
      const { svc, gh, abort } = fetchedServices();
      gh.pushDefinitions(REPO, "main", definitionsRepoFiles());
      const load = svc.configs;
      svc.configs = (from) => {
        if (from) throw new Error("cannot load these definitions");
        return load(from);
      };
      let code = -1;
      const log = await logged(async () => void (code = await cmdServe(svc, abort.signal)));
      expect(code).toBe(2);
      expect(log).toContain("cannot load these definitions");
      svc.configs = load;
      const calls = gh.calls.length;
      expect(await cmdServe(svc, abort.signal)).toBe(0);
      expect(gh.calls.length).toBeGreaterThan(calls); // fetched again
    });

    test("first-boot definitions whose chat prompt cannot render refuse to start and are not kept", async () => {
      const { svc, gh, abort, dataDir, loaded } = fetchedServices();
      process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-x";
      svc.dashboard = () => ({ factories: [], dataDir }) as unknown as DashboardSettings;
      svc.dashboardServer = async () => ({ close: () => undefined }) as any;
      gh.pushDefinitions(REPO, "main", { ...definitionsRepoFiles(), ...brokenChatPrompt() });
      let code = -1;
      const log = await logged(async () => void (code = await cmdServe(svc, abort.signal)));
      expect(code).toBe(2);
      expect(log).toContain("cannot start");
      expect(log).toContain("reading 'join'");
      expect(currentFetched(svc.definitionSources()[0]!)).toBeNull();
      expect(loaded).toHaveLength(1); // loaded once, never recorded
    });

    test("the next start loads the fetched folder without another download", async () => {
      const { svc, gh, abort, loaded } = fetchedServices();
      gh.pushDefinitions(REPO, "main", definitionsRepoFiles());
      expect(await cmdServe(svc, abort.signal)).toBe(0);
      const downloads = gh.calls.length;
      // A newer commit on the branch is not picked up at start: the poller applies it (a restart), not boot.
      gh.pushDefinitions(REPO, "main", { ...definitionsRepoFiles(), "factory-test/NOTE.md": "newer" });
      expect(await cmdServe(svc, abort.signal)).toBe(0);
      expect(gh.calls.length).toBe(downloads);
      expect(loaded).toHaveLength(2);
      expect(loaded[1]).toEqual(loaded[0]);
    });

    test("a start whose recorded folder no longer loads falls back to the previous folder instead of exiting", async () => {
      const { svc, gh, abort, loaded } = fetchedServices();
      const source = svc.definitionSources()[0]!;
      const shaA = gh.pushDefinitions(REPO, "main", definitionsRepoFiles());
      const a = await fetchDefinitions(gh, source, null);
      recordCurrent(source, shaA);
      const shaB = gh.pushDefinitions(REPO, "main", { ...definitionsRepoFiles(), "factory-test/NOTE.md": "newer" });
      const b = await fetchDefinitions(gh, source, shaA);
      recordCurrent(source, shaB);
      expect(a!.sha).toBe(shaA);
      writeFileSync(join(b!.dir, "factory-test", "factory.yaml"), "schemaVersion: v1alpha1\nname: broken\n");
      let code = -1;
      const log = await logged(async () => void (code = await cmdServe(svc, abort.signal)));
      expect(code).toBe(0);
      expect(loaded.at(-1)!.sha).toBe(shaA);
      expect(log).toContain(`commit ${shaB} cannot load`);
      expect(log).toContain(`falling back to commit ${shaA}`);
      expect(log).toContain(`definitions ${REPO}@main commit ${shaA}`);
      expect(currentFetched(source)?.sha).toBe(shaA);
    });

    test("a start with no folder that loads refuses to start", async () => {
      const { svc, gh, abort } = fetchedServices();
      const source = svc.definitionSources()[0]!;
      const sha = gh.pushDefinitions(REPO, "main", definitionsRepoFiles());
      const folder = await fetchDefinitions(gh, source, null);
      recordCurrent(source, sha);
      writeFileSync(join(folder!.dir, "factory-test", "factory.yaml"), "schemaVersion: v1alpha1\nname: broken\n");
      let code = -1;
      const log = await logged(async () => void (code = await cmdServe(svc, abort.signal)));
      expect(code).toBe(2);
      expect(log).toContain("Refusing to start");
    });

    test("a different definitions repo is not served from the folder of the previous one", async () => {
      const { svc, gh, abort, loaded } = fetchedServices();
      gh.pushDefinitions(REPO, "main", definitionsRepoFiles());
      gh.pushDefinitions("acme/other", "main", definitionsRepoFiles());
      expect(await cmdServe(svc, abort.signal)).toBe(0);
      const was = svc.definitionSources;
      svc.definitionSources = () => was().map((s) => ({ ...s, repo: "acme/other" }));
      expect(await cmdServe(svc, abort.signal)).toBe(0);
      expect(loaded[1]!.sha).not.toBeNull();
      expect(gh.calls.some((c) => c.includes("/repos/acme/other/"))).toBe(true);
    });

    test("the loaded commit SHA is logged and is part of the factory version", async () => {
      const { svc, gh, abort, loaded } = fetchedServices();
      const sha = gh.pushDefinitions(REPO, "main", definitionsRepoFiles());
      let versions: string[] = [];
      const real = svc.configs;
      svc.configs = (from) => {
        const cfgs = real(from);
        versions = cfgs.map((c) => c.version);
        return cfgs;
      };
      const log = await logged(() => cmdServe(svc, abort.signal));
      expect(log).toContain(`definitions ${REPO}@main commit ${sha}`);
      expect(versions).toHaveLength(1);
      expect(versions[0]).toContain(sha.slice(0, 12));
      expect(log).toContain(versions[0]!);
      expect(loaded[0]!.sha).toBe(sha);
    });

    test("the branch and the subfolder come from the settings: only that folder's files are the definitions", async () => {
      const { svc, gh, abort, loaded } = fetchedServices({ settings: { branch: "release", path: "config" } });
      gh.pushDefinitions(REPO, "main", { "elsewhere/readme.md": "not this branch" });
      gh.pushDefinitions(REPO, "release", { ...definitionsRepoFiles("config/"), "README.md": "outside the subfolder" });
      expect(await cmdServe(svc, abort.signal)).toBe(0);
      expect(readdirSync(loaded[0]!.dir).filter((n) => !n.startsWith("."))).toEqual(["factory-test"]);
    });

    test("with no definitions repo set, the folder in the image loads as before and GitHub is not asked for definitions", async () => {
      const { svc, gh, abort, loaded } = fetchedServices({ settings: null });
      expect(await cmdServe(svc, abort.signal)).toBe(0);
      expect(loaded).toEqual([{ dir: DEFINITIONS, sha: null }]);
      expect(gh.calls.filter((c) => c.includes("/git/"))).toEqual([]);
    });

    test("every factory definition in the repo runs, as with a local folder", async () => {
      const { svc, gh, abort } = fetchedServices();
      const second = Object.fromEntries(Object.entries(definitionsRepoFiles()).map(([p, t]) => [p.replace("factory-test/", "second/"), p === "factory-test/factory.yaml" ? t.replace(/^name: .*$/m, "name: second") : t]));
      const first = { ...definitionsRepoFiles(), "factory-test/factory.yaml": readFileSync(join(DEF, "factory.yaml"), "utf-8").replace(/^name: .*$/m, "$&\nchat: true") };
      gh.pushDefinitions(REPO, "main", { ...first, ...second });
      let names: string[] = [];
      const real = svc.configs;
      svc.configs = (from) => {
        const cfgs = real(from);
        names = cfgs.map((c) => c.name);
        return cfgs;
      };
      expect(await cmdServe(svc, abort.signal)).toBe(0);
      expect(names.sort()).toEqual(["factory-test", "second"]);
    });

    describe("from several definitions repos", () => {
      const OTHER = "acme/other-definitions";
      const named = (name: string, chat = false): Record<string, string> =>
        Object.fromEntries(
          walkFiles(DEF).map((f) => {
            const rel = f.slice(DEF.length + 1);
            const text = readFileSync(f, "utf-8");
            return [rel, rel === "factory.yaml" ? text.replace(/^name: .*$/m, `name: ${name}${chat ? "\nchat: true" : ""}`) : text];
          }),
        );

      /** Two repos, each holding one factory directly in its subfolder, and a factory that follows both. */
      function twoRepos(second = "second") {
        const f = fetchedServices({ settings: { pollSeconds: 0.01, path: ".f" } });
        const [one] = f.svc.definitionSources();
        f.svc.definitionSources = () => [one!, { ...one!, repo: OTHER }];
        const prefixed = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([p, t]) => [`.f/${p}`, t]));
        const shaOne = f.gh.pushDefinitions(REPO, "main", prefixed(named("first", true)));
        const shaTwo = f.gh.pushDefinitions(OTHER, "main", prefixed(named(second)));
        return { ...f, prefixed, shaOne, shaTwo };
      }

      test("the factories of every repo run together, and each repo's commit is logged", async () => {
        const { svc, abort, shaOne, shaTwo } = twoRepos();
        let names: string[] = [];
        const real = svc.configs;
        svc.configs = (from) => {
          const cfgs = real(from);
          names = cfgs.map((c) => c.name);
          return cfgs;
        };
        let code = -1;
        const log = await logged(async () => void (code = await cmdServe(svc, abort.signal)));
        expect(code).toBe(0);
        expect(names.sort()).toEqual(["first", "second"]);
        expect(log).toContain(`definitions ${REPO}@main commit ${shaOne}`);
        expect(log).toContain(`definitions ${OTHER}@main commit ${shaTwo}`);
      });

      test("two repos that define the same factory name refuse to start", async () => {
        const { svc, abort } = twoRepos("first");
        let code = -1;
        const log = await logged(async () => void (code = await cmdServe(svc, abort.signal)));
        expect(code).toBe(2);
        expect(log).toContain("factory name first is used by both");
      });

      test("a push to one repo restarts the factory, and the next start runs it with the other repo's commit", async () => {
        const { svc, gh, abort, prefixed, shaOne } = twoRepos();
        await logged(() => cmdServe(svc, abort.signal)); // first boot records both repos
        const pushed = gh.pushDefinitions(OTHER, "main", prefixed({ ...named("second"), "messages/escalated.tsx": 'export default (on) => on("escalated", () => "Stopped");\n' }));
        let code = -1;
        await logged(async () => void (code = await cmdServe(svc)));
        expect(code).toBe(75);
        const stopped = new AbortController();
        stopped.abort();
        const log = await logged(() => cmdServe(svc, stopped.signal));
        expect(log).toContain(`definitions ${REPO}@main commit ${shaOne}`);
        expect(log).toContain(`definitions ${OTHER}@main commit ${pushed}`);
      });
    });

    describe("when a commit lands on the branch while it runs", () => {
      /** The exit code Docker sees for "a new config is ready". */
      const RESTART = 75;
      const POLL_SECONDS = 0.01;

      /**
       * A factory whose first commit is fetched and recorded, as after a first boot. The first boot itself is
       * covered above; skipping it here keeps each test to the boots it observes.
       */
      async function booted(settings: Partial<typeof SETTINGS> = {}) {
        const f = fetchedServices({ settings: { pollSeconds: POLL_SECONDS, ...settings } });
        const firstSha = f.gh.pushDefinitions(REPO, "main", definitionsRepoFiles());
        const source = f.svc.definitionSources()[0]!;
        await fetchDefinitions(f.gh, source, null);
        recordCurrent(source, firstSha);
        return { ...f, firstSha };
      }

      /** Serve until `cmdServe` returns by itself; the test's own time budget stops a factory that never does. */
      async function serveToExit(svc: Services, stop = new AbortController()): Promise<{ code: number; log: string }> {
        let code = -1;
        const log = await logged(async () => void (code = await cmdServe(svc, stop.signal)));
        return { code, log };
      }

      /** What the next start reports it runs: the log lines an operator reads. */
      async function nextStart(svc: Services): Promise<string> {
        const stopped = new AbortController();
        stopped.abort();
        return logged(() => cmdServe(svc, stopped.signal));
      }

      const changed = () => ({ ...definitionsRepoFiles(), "factory-test/NOTE.md": "a new config" });

      /** The names in the running source's folder of fetched commits. */
      const fetchedFolders = (svc: Services) => readdirSync(dirname(definitionFolder(svc.definitionSources()[0]!, "0".repeat(40)))).filter((n) => n !== "current.json").sort();

      test("a valid push makes serve return the restart code, and the next start runs the new config", async () => {
        const { svc, gh } = await booted();
        const pushed = gh.pushDefinitions(REPO, "main", changed());
        expect((await serveToExit(svc)).code).toBe(RESTART);
        const log = await nextStart(svc);
        expect(log).toContain(`definitions ${REPO}@main commit ${pushed}`);
        expect(log).toMatch(new RegExp(`factory factory-test \\S+@${pushed.slice(0, 12)} for`));
      });

      const downloads = (gh: FakeGitHub) => gh.calls.filter((c) => c.includes(`/repos/${REPO}/git/trees/`)).length;
      const polls = (gh: FakeGitHub) => gh.calls.filter((c) => c.endsWith(`/repos/${REPO}/git/ref/heads/main`)).length;

      /** Serve until `until` holds, then stop the factory as an operator would. */
      async function serveUntil(svc: Services, until: () => void): Promise<{ code: number; log: string }> {
        const stop = new AbortController();
        let code = -1;
        const log = await logged(async () => {
          const serving = cmdServe(svc, stop.signal).then((c) => void (code = c));
          try {
            await vi.waitFor(until, { interval: 5 });
          } finally {
            stop.abort();
          }
          await serving;
        });
        return { code, log };
      }

      test("an invalid push keeps the old config, logs the validation errors once, and is not downloaded again", async () => {
        const { svc, gh, firstSha } = await booted();
        const bad = gh.pushDefinitions(REPO, "main", { ...definitionsRepoFiles(), "factory-test/factory.yaml": "schemaVersion: v1alpha1\nname: broken\n" });
        const before = polls(gh);
        const { code, log } = await serveUntil(svc, () => expect(polls(gh)).toBeGreaterThanOrEqual(before + 4));
        expect(code).toBe(0);
        expect(log).toContain(bad);
        expect(log.match(/INVALID/g)?.length ?? 0).toBeGreaterThan(0);
        expect(log.split(`commit ${bad} rejected`).length - 1).toBe(1);
        expect(downloads(gh)).toBe(2); // the first boot and the bad commit, once
        expect(await nextStart(svc)).toContain(`definitions ${REPO}@main commit ${firstSha}`);
      });

      test.each([
        ["fails to load", (): Config[] => { throw new Error("cannot load these definitions"); }],
        ["loads but cannot build its engine", (cfgs: Config[]) => {
          cfgs[0]!.issueTriggers = () => { throw new Error("cannot load these definitions"); };
          return cfgs;
        }],
      ])("a config that passes validation but %s is rejected and the factory keeps running", async (_name, breakIt) => {
        const { svc, gh, firstSha } = await booted();
        const bad = gh.pushDefinitions(REPO, "main", changed());
        const load = svc.configs;
        svc.configs = (from) => (from?.some((f) => f.sha === bad) ? breakIt(load(from)) : load(from));
        const before = polls(gh);
        const { code, log } = await serveUntil(svc, () => expect(polls(gh)).toBeGreaterThanOrEqual(before + 3));
        expect(code).toBe(0);
        expect(log).toContain(`commit ${bad} rejected`);
        expect(log).toContain("cannot load these definitions");
        expect(log).not.toContain("INVALID");
        expect(downloads(gh)).toBe(2); // no retry of the same commit, so no restart loop
        expect(await nextStart(svc)).toContain(`definitions ${REPO}@main commit ${firstSha}`);
      });

      test("a restart whose recorded commit no longer loads falls back to the last good commit, and turns the bad one down once", async () => {
        const { svc, gh, firstSha, loaded } = await booted();
        const bad = gh.pushDefinitions(REPO, "main", changed());
        expect((await serveToExit(svc)).code).toBe(RESTART); // the valid commit is recorded for the restart
        const load = svc.configs;
        svc.configs = (from) => {
          if (from?.some((f) => f.sha === bad)) throw new Error("cannot load these definitions");
          return load(from);
        };
        const before = polls(gh);
        const { code, log } = await serveUntil(svc, () => expect(polls(gh)).toBeGreaterThanOrEqual(before + 3));
        expect(code).toBe(0);
        expect(log).toContain(`commit ${bad} cannot load (cannot load these definitions); falling back to commit ${firstSha}`);
        expect(log.split(`commit ${bad} rejected`).length - 1).toBe(1);
        expect(loaded.at(-1)!.sha).toBe(firstSha);
        expect(downloads(gh)).toBe(3); // the first boot, the valid commit, and the bad one once more in this process
        expect(await nextStart(svc)).toContain(`definitions ${REPO}@main commit ${firstSha}`);
      });

      test("a chat prompt that cannot render is rejected like an invalid push: the factory keeps running", async () => {
        process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-x";
        const { svc, gh, dataDir, firstSha } = await booted();
        svc.dashboard = () => ({ factories: [], dataDir }) as unknown as DashboardSettings;
        svc.dashboardServer = async () => ({ close: () => undefined }) as any;
        const bad = gh.pushDefinitions(REPO, "main", { ...definitionsRepoFiles(), ...brokenChatPrompt() });
        const before = polls(gh);
        const { code, log } = await serveUntil(svc, () => expect(polls(gh)).toBeGreaterThanOrEqual(before + 3));
        expect(code).toBe(0);
        expect(log).toContain(`commit ${bad} rejected`);
        expect(log).toContain("reading 'join'");
        expect(downloads(gh)).toBe(2); // the first boot and the bad commit, once
        expect(await nextStart(svc)).toContain(`definitions ${REPO}@main commit ${firstSha}`);
      });

      test("a fixed push after a rejected one is applied", async () => {
        const { svc, gh } = await booted();
        const bad = gh.pushDefinitions(REPO, "main", { ...definitionsRepoFiles(), "factory-test/factory.yaml": "schemaVersion: v1alpha1\nname: broken\n" });
        const before = polls(gh);
        // One serve sees the rejected commit first; the fix is pushed once the rejection has had its poll.
        const stop = new AbortController();
        const serving = serveToExit(svc, stop);
        await vi.waitFor(() => expect(polls(gh)).toBeGreaterThanOrEqual(before + 2), { interval: 5 }).catch((e) => {
          stop.abort();
          throw e;
        });
        const fixed = gh.pushDefinitions(REPO, "main", changed());
        const { code, log } = await serving;
        expect(code).toBe(RESTART);
        expect(log).toContain(`commit ${bad} rejected`);
        expect(await nextStart(svc)).toContain(`definitions ${REPO}@main commit ${fixed}`);
      });

      test("an unchanged commit costs one ref call per poll: no download and no validation", async () => {
        const { svc, gh, firstSha } = await booted();
        const before = gh.calls.length;
        const beforePolls = polls(gh);
        const { code, log } = await serveUntil(svc, () => expect(polls(gh)).toBeGreaterThanOrEqual(beforePolls + 3));
        expect(code).toBe(0);
        const definitionCalls = gh.calls.slice(before).filter((c) => c.includes(`/repos/${REPO}/`));
        expect(new Set(definitionCalls)).toEqual(new Set([`GET /repos/${REPO}/git/ref/heads/main`]));
        expect(log).not.toContain(" rejected, still running");
        expect(await nextStart(svc)).toContain(`definitions ${REPO}@main commit ${firstSha}`);
      });

      test("the poll interval comes from the settings", async () => {
        const { svc, gh, calls } = await booted({ pollSeconds: 3600 });
        const before = polls(gh);
        const stop = new AbortController();
        const serving = cmdServe(svc, stop.signal);
        // Ready is set in the same tick that starts the watch, so the watch is already waiting out its interval.
        await vi.waitFor(() => expect(calls.apis[0]?.ready.isSet()).toBe(true), { interval: 5 });
        stop.abort();
        expect(await serving).toBe(0);
        expect(polls(gh)).toBe(before);
      });

      test("a GitHub error while polling keeps the config, and the next poll applies the push", async () => {
        const { svc, gh, firstSha } = await booted();
        const pushed = gh.pushDefinitions(REPO, "main", changed());
        gh.definitionsError = new GitHubError(`GET /repos/${REPO}/git/ref/heads/main: HTTP 503: unavailable`, 503);
        const failing = gh.calls.length;
        const outage = await serveUntil(svc, () => expect(gh.calls.slice(failing).filter((c) => c.endsWith("/git/ref/heads/main")).length).toBeGreaterThanOrEqual(3));
        expect(outage.code).toBe(0);
        expect(outage.log).toContain("HTTP 503");
        expect(await nextStart(svc)).toContain(`definitions ${REPO}@main commit ${firstSha}`);
        gh.definitionsError = null;
        expect((await serveToExit(svc)).code).toBe(RESTART);
        expect(await nextStart(svc)).toContain(`definitions ${REPO}@main commit ${pushed}`);
      });

      test("a download that fails partway leaves no folder behind and is retried", async () => {
        const { svc, gh } = await booted();
        const pushed = gh.pushDefinitions(REPO, "main", changed());
        const json = gh.json.bind(gh);
        let blobs = 0;
        gh.json = async (...args: Parameters<typeof json>) => {
          if (args[1].includes("/git/blobs/") && ++blobs === 2) throw new GitHubError(`${args[1]}: HTTP 502: bad gateway`, 502);
          return json(...args);
        };
        const { code, log } = await serveToExit(svc);
        expect(code).toBe(RESTART);
        expect(log).toContain("HTTP 502");
        expect(fetchedFolders(svc).filter((n) => n.endsWith(".partial"))).toEqual([]);
        expect(await nextStart(svc)).toContain(`definitions ${REPO}@main commit ${pushed}`);
      });

      test("old fetched folders are pruned: the latest and the previous one stay", async () => {
        const { svc, gh, firstSha } = await booted();
        const source = svc.definitionSources()[0]!;
        const folders = () => fetchedFolders(svc);
        // The previous commit is fetched and recorded as the running one, so one restart has two folders to prune from.
        const second = gh.pushDefinitions(REPO, "main", { ...definitionsRepoFiles(), "factory-test/NOTE.md": "second" });
        await fetchDefinitions(gh, source, firstSha);
        recordCurrent(source, second);
        expect(folders()).toEqual([firstSha, second].sort());
        const third = gh.pushDefinitions(REPO, "main", { ...definitionsRepoFiles(), "factory-test/NOTE.md": "third" });
        expect((await serveToExit(svc)).code).toBe(RESTART);
        expect(folders()).toEqual([second, third].sort());
      });

      test("a rejected commit's folder does not stay, and the running commit is kept", async () => {
        const { svc, gh, firstSha } = await booted();
        gh.pushDefinitions(REPO, "main", { ...definitionsRepoFiles(), "factory-test/factory.yaml": "schemaVersion: v1alpha1\nname: broken\n" });
        const before = polls(gh);
        await serveUntil(svc, () => expect(polls(gh)).toBeGreaterThanOrEqual(before + 2));
        expect(fetchedFolders(svc)).toEqual([firstSha]);
        expect(await nextStart(svc)).toContain(`definitions ${REPO}@main commit ${firstSha}`);
      });

      test("the folders of a definitions source no longer in use are pruned", async () => {
        const { svc, gh, firstSha } = await booted();
        const oldFolder = definitionFolder(svc.definitionSources()[0]!, firstSha);
        expect(existsSync(oldFolder)).toBe(true);
        const was = svc.definitionSources;
        svc.definitionSources = () => was().map((s) => ({ ...s, repo: "acme/other" }));
        gh.pushDefinitions("acme/other", "main", definitionsRepoFiles());
        await nextStart(svc);
        gh.pushDefinitions("acme/other", "main", changed());
        expect((await serveToExit(svc)).code).toBe(RESTART);
        expect(existsSync(oldFolder)).toBe(false);
      });

      test("a folder that cannot be pruned does not stop the restart", async () => {
        const { svc, gh, dataDir } = await booted();
        const stuck = join(dataDir, "definitions", "0123456789abcdef");
        mkdirSync(join(stuck, "locked"), { recursive: true });
        chmodSync(stuck, 0o555);
        try {
          const pushed = gh.pushDefinitions(REPO, "main", changed());
          expect((await serveToExit(svc)).code).toBe(RESTART);
          expect(await nextStart(svc)).toContain(`definitions ${REPO}@main commit ${pushed}`);
        } finally {
          chmodSync(stuck, 0o755);
        }
      });
    });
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
  async function served(over: { cfgs: () => Config[] }) {
    const db = new CliDb();
    const registrationsRead = vi.spyOn(db, "registrations");
    const abort = new AbortController();
    abort.abort();
    const gh = new FakeGitHub(load(DEF).targetRepo);
    const got: DashboardServices[] = [];
    const svc: Services = {
      configs: over.cfgs,
      definitionSources: () => [],
      db: () => db as unknown as ReturnType<Services["db"]>,
      githubApp: () => ({ slug: async () => "example-app", fileInstallation: () => null, tokens: () => async () => "t", accountName: async () => "example-org", installationRepositories: async () => [] }),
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

  test("FACTORY_DEFINITIONS_REPO pins the list: the registry is ignored and never read", async () => {
    const dataDir = tmp("factory-data-");
    const gh = new FakeGitHub(load(DEF).targetRepo);
    gh.pushDefinitions("acme/definitions", "main", Object.fromEntries(walkFiles(DEF).map((f) => [`factory-test/${f.slice(DEF.length + 1)}`, readFileSync(f, "utf-8")])));
    const db = new CliDb();
    const registrationsRead = vi.spyOn(db, "registrations");
    const abort = new AbortController();
    abort.abort();
    const got: DashboardServices[] = [];
    const svc: Services = {
      configs: (from) => (from ? config.loadFolders(from.map((f) => ({ dir: f.dir, sha: f.sha }))) : [load(DEF)]),
      definitionSources: () => [{ repo: "acme/definitions", branch: "main", path: "", pollSeconds: 60, dataDir }],
      db: () => db as unknown as ReturnType<Services["db"]>,
      githubApp: () => ({ slug: async () => "example-app", fileInstallation: () => 678, tokens: () => async () => "t", accountName: async () => "example-org", installationRepositories: async () => [] }),
      github: () => gh,
      sandboxes: () => new LocalSandboxes(() => undefined),
      notifier: () => ({ notify: async () => undefined }),
      dashboard: () => ({ factories: [], dataDir }) as unknown as DashboardSettings,
      chat: () => ({ history: {}, agent: {} }) as unknown as ChatServices,
      dashboardServer: async (_s, services) => (got.push(services), { close: () => undefined } as any),
      api: async () => ({ close: () => undefined }) as any,
    };
    expect(await cmdServe(svc, abort.signal)).toBe(0);
    expect(got[0]!.registry).toBeUndefined();
    expect(registrationsRead).not.toHaveBeenCalled();
  });
});

describe("run-record", () => {
  const validator = (() => {
    const ajv = new Ajv2020({ strict: false });
    addFormats(ajv);
    return ajv.compile(JSON.parse(readFileSync(join(ROOT, "schemas/run-record.schema.json"), "utf-8")));
  })();

  test("prints the latest record as JSON that validates against the schema", async () => {
    const db = new CliDb();
    const ref = `${load(DEF).targetRepo}#3`;
    db.addRun({ id: "run-1", ticket: { ref } } as any);
    const io = captureIo();
    expect(await cmdRunRecord({ configs: () => [load(DEF)], db: () => db } as unknown as Services, ref, io)).toBe(0);
    const record = JSON.parse(io.out_.join(""));
    expect(record.run_id).toBe("run-1");
    expect(record.factory).toBe("factory-test");
    expect(validator(record), JSON.stringify(validator.errors)).toBe(true);
    expect(db.events).toEqual(["close"]);
  });

  test("exits 3 with the reason on stderr when the issue has no run", async () => {
    const db = new CliDb();
    const io = captureIo();
    expect(await cmdRunRecord({ configs: () => [load(DEF)], db: () => db } as unknown as Services, "o/r#1", io)).toBe(3);
    expect(io.err_.join("")).toBe("no run for o/r#1\n");
    expect(io.out_).toEqual([]);
    expect(db.events).toEqual(["close"]);
  });
});

describe("sandbox-exec", () => {
  function fakeSandboxes(result: CommandResult, order: string[]) {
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
    const cfg = load(DEF);
    const order: string[] = [];
    const { client, seen } = fakeSandboxes({ exitCode: 7, stdout: "out\n", stderr: "err\n" }, order);
    const io = captureIo();
    const code = await cmdSandboxExec({ configs: () => [cfg], sandboxes: () => client } as unknown as Services, null, ["sh", "-c", "echo 'a b'; exit 7"], io);
    expect(code).toBe(7);
    expect(io.out_.join("")).toBe("out\n");
    expect(io.err_.join("")).toBe("err\n");
    expect(order).toEqual(["create", "run", "delete sb-1"]);
    const spec = cfg.runner(cfg.defaultRunner);
    const [uid, gid] = cfg.sandboxUser;
    expect(seen.created).toMatchObject({ image: spec.image, egressAllow: spec.egress, cpu: spec.cpu, memory: spec.memory, uid, gid, env: {} });
    expect(seen.created?.metadata).toEqual({ factory: cfg.name, "factory-run": "sandbox-exec" });
    expect(seen.command).toBe(`sh -c 'echo '"'"'a b'"'"'; exit 7'`);
    expect(seen.opts).toMatchObject({ uid, gid, cwd: "/workspace" });
  });

  test("deletes the sandbox when the command cannot run", async () => {
    const order: string[] = [];
    const { client } = fakeSandboxes({ exitCode: 0, stdout: "", stderr: "" }, order);
    client.run = async () => {
      throw new Error("sandbox gone");
    };
    await expect(cmdSandboxExec({ configs: () => [load(DEF)], sandboxes: () => client } as unknown as Services, null, ["true"], captureIo())).rejects.toThrow("sandbox gone");
    expect(order).toEqual(["create", "delete sb-1"]);
  });

  test("--factory picks that factory's runner; an unknown name exits 2 before any sandbox", async () => {
    const cfgs = config.loadAll(DEFINITIONS);
    const target = cfgs.at(-1)!;
    const order: string[] = [];
    const { client, seen } = fakeSandboxes({ exitCode: 0, stdout: "", stderr: "" }, order);
    const svc = { configs: () => cfgs, sandboxes: () => client } as unknown as Services;
    expect(await main(["sandbox-exec", "--factory", target.name, "--", "true"], svc, captureIo())).toBe(0);
    expect(seen.created).toMatchObject({ image: target.runner(target.defaultRunner).image, metadata: { factory: target.name } });
    order.length = 0;
    const io = captureIo();
    expect(await main(["sandbox-exec", "--factory", "nope", "--", "true"], svc, io)).toBe(2);
    expect(io.err_.join("")).toContain("no factory named nope");
    expect(order).toEqual([]);
  });
});
