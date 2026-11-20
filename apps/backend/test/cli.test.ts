/** The command line (src/cli.ts): argument handling and the wiring of `serve`, with fakes for every outside service. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule, { type FormatsPlugin } from "ajv-formats";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { load, type Config } from "../src/config.js";
import type { CommandResult, CreateSandbox, RunOptions } from "../src/ctx.js";
import { chatServices, FactoryChatAgent } from "../src/chat.js";
import type { ChatServices } from "../src/chat-routes.js";
import type { DashboardServices, DashboardSettings } from "../src/dashboard.js";
import { cmdRunRecord, cmdSandboxExec, cmdServe, main, parseArgs, shellJoin, shellQuote, UsageError, type Io, type Services } from "../src/cli.js";
import { FakeGitHub, FakeSuperPlane, LocalSandboxes, MemDb, tmp } from "./fakes.js";
import { ROOT } from "./helpers.js";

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
  async runningSteps() {
    return [...this.steps.values()].filter((s) => s.status === "running");
  }
  async openRuns() {
    return [];
  }
  async runForIssue(ref: string) {
    return [...this.runs.values()].find((r) => r.issue_ref === ref) ?? null;
  }
  async states(runId: string) {
    return [{ state: "RECEIVED", at: new Date("2026-01-01T00:00:00Z"), reason: "labelled issue", attempt: null, run_id: runId }];
  }
  async effectsForRun() {
    return [];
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
  "GIT_AUTHOR_NAME",
  "GIT_COMMITTER_EMAIL",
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
  writeFileSync(join(secrets, "factory-step-token"), "step-token\n");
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

  test("sandbox-exec takes the command after --", () => {
    expect(parseArgs(["sandbox-exec", "--", "echo", "-n", "hi"])).toEqual({ cmd: "sandbox-exec", command: ["echo", "-n", "hi"] });
    expect(parseArgs(["sandbox-exec", "echo", "hi"])).toEqual({ cmd: "sandbox-exec", command: ["echo", "hi"] });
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
  function services(over: { order: string[]; db: CliDb; abort: AbortController }) {
    const gh = new FakeGitHub(load().targetRepo);
    const calls: Dict = { notifier: [], github: [], intake: null, apis: [] };
    const appToken = async () => "ghs_app_installation_token";
    const sp = new FakeSuperPlane() as FakeSuperPlane & { bootstrap(): Promise<void> };
    sp.bootstrap = async () => {
      over.order.push("bootstrap");
    };
    const sandboxes = new LocalSandboxes(() => undefined);
    const realList = sandboxes.list.bind(sandboxes);
    sandboxes.list = async () => {
      over.order.push("recover");
      return realList();
    };
    const svc: Services = {
      config: () => load(),
      db: () => over.db as unknown as ReturnType<Services["db"]>,
      githubTokens: () => appToken,
      github: (tokens) => {
        calls.github.push(tokens);
        return gh;
      },
      sandboxes: () => sandboxes,
      notifier: (url) => {
        calls.notifier.push(url);
        return { notify: async () => undefined };
      },
      superplane: () => sp,
      dashboard: () => ({ missing: ["FACTORY_PUBLIC_URL"] }),
      chat: (cfg, settings, db) => chatServices(cfg, settings, db),
      dashboardServer: async () => {
        throw new Error("the dashboard is off in these tests");
      },
      api: async (_engine, token, ready) => {
        over.order.push("api");
        calls.apis.push({ token, ready });
        return { close: () => void over.order.push("api closed") } as any;
      },
    };
    return { svc, calls, gh, sp };
  }

  test("migrates, serves the API, bootstraps, recovers, then loops until stopped", async () => {
    const order: string[] = [];
    const db = new CliDb();
    const abort = new AbortController();
    const origOpen = db.openRuns.bind(db);
    db.openRuns = async () => {
      order.push("tick");
      abort.abort();
      return origOpen();
    };
    const origMigrate = db.migrate.bind(db);
    db.migrate = async () => {
      order.push("migrate");
      return origMigrate();
    };
    const { svc, calls } = services({ order, db, abort });
    expect(await cmdServe(svc, abort.signal)).toBe(0);
    // The first tick polls the intake (which lists open runs) and then advances the open runs.
    expect(order).toEqual(["migrate", "api", "bootstrap", "recover", "tick", "tick", "api closed"]);
    // The GitHub client gets the App's token source, not a token string.
    expect(calls.github).toHaveLength(1);
    expect(typeof calls.github[0]).toBe("function");
    expect(calls.apis[0].token).toBe("step-token");
    expect(calls.apis[0].ready.isSet()).toBe(true);
    expect(db.events).toContain("close");
    // The git author of the orchestrator's own commits comes from the definition.
    expect(process.env.GIT_AUTHOR_NAME).toBe(load().gitAuthorEnv.GIT_AUTHOR_NAME);
  });

  test("the API is not ready before recovery has finished", async () => {
    const order: string[] = [];
    const db = new CliDb();
    const abort = new AbortController();
    let readyAtBootstrap: boolean | null = null;
    const { svc, calls, sp } = services({ order, db, abort });
    sp.bootstrap = async () => {
      readyAtBootstrap = calls.apis[0].ready.isSet();
      abort.abort();
    };
    await cmdServe(svc, abort.signal);
    expect(readyAtBootstrap).toBe(false);
    expect(calls.apis[0].ready.isSet()).toBe(true);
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
    const settings = { factoryName: "f" } as DashboardSettings;
    const started: DashboardSettings[] = [];
    svc.dashboard = () => settings;
    svc.dashboardServer = async (s) => {
      started.push(s);
      order.push("dashboard");
      return { close: () => void order.push("dashboard closed") } as any;
    };
    await cmdServe(svc, abort.signal);
    expect(started).toEqual([settings]);
    expect(order).toEqual(["api", "dashboard", "bootstrap", "recover", "dashboard closed", "api closed"]);
  });

  /** Serve once with the dashboard on, its data in `dataDir`; the services the dashboard got. */
  async function servedDashboard(dataDir = tmp("factory-data-")): Promise<DashboardServices> {
    const abort = new AbortController();
    abort.abort();
    const { svc } = services({ order: [], db: new CliDb(), abort });
    const got: DashboardServices[] = [];
    svc.dashboard = () => ({ factoryName: "f", redactor: { text: (t: string) => t }, dataDir }) as DashboardSettings;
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

  test("the chat is the services' chat, so a test backend can serve one without a model", async () => {
    const abort = new AbortController();
    abort.abort();
    const { svc } = services({ order: [], db: new CliDb(), abort });
    const fake = { history: { load: async () => ({ headId: null, messages: [] }), append: async () => undefined }, agent: {} } as unknown as ChatServices;
    const asked: unknown[] = [];
    svc.dashboard = () => ({ factoryName: "f", redactor: { text: (t: string) => t }, dataDir: tmp("factory-data-") }) as DashboardSettings;
    svc.chat = (_cfg, settings, db) => (asked.push([settings.factoryName, db]), fake);
    const got: DashboardServices[] = [];
    svc.dashboardServer = async (_s, served) => (got.push(served), { close: () => undefined } as any);
    await cmdServe(svc, abort.signal);
    expect(got[0]!.chat).toBe(fake);
    expect(asked).toHaveLength(1);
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
    const cfg: Config = load();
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
});

describe("run-record", () => {
  const validator = (() => {
    const ajv = new Ajv2020({ strict: false });
    addFormats(ajv);
    return ajv.compile(JSON.parse(readFileSync(join(ROOT, "schemas/run-record.schema.json"), "utf-8")));
  })();

  test("prints the latest record as JSON that validates against the schema", async () => {
    const db = new CliDb();
    const ref = `${load().targetRepo}#3`;
    db.addRun({ id: "run-1", ticket: { ref }, work_order_id: "wo-9" } as any);
    const io = captureIo();
    expect(await cmdRunRecord({ config: () => load(), db: () => db } as unknown as Services, ref, io)).toBe(0);
    const record = JSON.parse(io.out_.join(""));
    expect(record.run_id).toBe("run-1");
    expect(record.superplane_work_order_id).toBe("wo-9");
    expect(validator(record), JSON.stringify(validator.errors)).toBe(true);
    expect(db.events).toEqual(["close"]);
  });

  test("exits 3 with the reason on stderr when the issue has no run", async () => {
    const db = new CliDb();
    const io = captureIo();
    expect(await cmdRunRecord({ config: () => load(), db: () => db } as unknown as Services, "o/r#1", io)).toBe(3);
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
    const cfg = load();
    const order: string[] = [];
    const { client, seen } = fakeSandboxes({ exitCode: 7, stdout: "out\n", stderr: "err\n" }, order);
    const io = captureIo();
    const code = await cmdSandboxExec({ config: () => cfg, sandboxes: () => client } as unknown as Services, ["sh", "-c", "echo 'a b'; exit 7"], io);
    expect(code).toBe(7);
    expect(io.out_.join("")).toBe("out\n");
    expect(io.err_.join("")).toBe("err\n");
    expect(order).toEqual(["create", "run", "delete sb-1"]);
    const spec = cfg.runner(cfg.defaultRunner);
    const [uid, gid] = cfg.sandboxUser;
    expect(seen.created).toMatchObject({ image: spec.image, egressAllow: spec.egress, cpu: spec.cpu, memory: spec.memory, uid, gid, env: {} });
    expect(seen.created?.metadata).toEqual({ factory: "1", "factory-run": "sandbox-exec" });
    expect(seen.command).toBe(`sh -c 'echo '"'"'a b'"'"'; exit 7'`);
    expect(seen.opts).toMatchObject({ uid, gid, cwd: "/workspace" });
  });

  test("deletes the sandbox when the command cannot run", async () => {
    const order: string[] = [];
    const { client } = fakeSandboxes({ exitCode: 0, stdout: "", stderr: "" }, order);
    client.run = async () => {
      throw new Error("sandbox gone");
    };
    await expect(cmdSandboxExec({ config: () => load(), sandboxes: () => client } as unknown as Services, ["true"], captureIo())).rejects.toThrow("sandbox gone");
    expect(order).toEqual(["create", "delete sb-1"]);
  });
});
