/**
 * Factory command line.
 *
 *   node dist/src/cli.js serve
 *   node dist/src/cli.js run-record --issue OWNER/REPO#N
 *   node dist/src/cli.js sandbox-exec -- CMD...
 *
 * Exit codes: 0 ok; 2 bad arguments or a refused start; 3 no run for the issue (run-record);
 * for sandbox-exec, the exit code of CMD.
 */
import { readFileSync, realpathSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { GitHub, GitHubIntake, type GitHubApi, type Trigger } from "./adapters/github.js";
import { NullNotifier, SlackNotifier, type Notifier } from "./adapters/notify.js";
import { Ready, serve as serveApi } from "./api.js";
import * as config from "./config.js";
import type { Config } from "./config.js";
import type { EngineCtx, SandboxClient, StepCtx, StepWorkOrders } from "./ctx.js";
import { chatServices } from "./chat.js";
import type { ChatServices } from "./chat-routes.js";
import { dashboardFromDeployment, serveDashboard, type DashboardServices, type DashboardSettings } from "./dashboard.js";
import { PgDb, type Db } from "./db.js";
import { Engine } from "./engine.js";
import { appCredentialsFromDir, appTokens, type TokenSource } from "./github-app.js";
import { getLogger } from "./log.js";
import { OpenSandbox, SANDBOX_HOME } from "./opensandbox.js";
import { Redactor } from "./redact.js";
import * as records from "./records.js";
import { execute } from "./steps.js";
import { SuperPlane } from "./superplane.js";

// Where SuperPlane step apps call the factory back: its compose service (deploy/docker-compose.yml).
export const INTERNAL_URL = "http://factory:8080";

export const USAGE = `usage: factory <command>
  serve
  run-record --issue OWNER/REPO#N
  sandbox-exec -- CMD...`;

export type Command =
  | { cmd: "serve" }
  | { cmd: "run-record"; issue: string }
  | { cmd: "sandbox-exec"; command: string[] };

/** A bad command line: the message goes to stderr with the usage, exit code 2 (argparse's). */
export class UsageError extends Error {}

/** argparse's grammar for the three verbs. */
export function parseArgs(argv: readonly string[]): Command {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) throw new UsageError("a command is required");
  switch (cmd) {
    case "serve":
      if (rest.length > 0) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
      return { cmd };
    case "run-record": {
      let issue: string | undefined;
      const extra: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === "--issue") {
          const v = rest[++i];
          if (v === undefined) throw new UsageError("argument --issue: expected one argument");
          issue = v;
        } else if (a.startsWith("--issue=")) issue = a.slice("--issue=".length);
        else extra.push(a);
      }
      if (extra.length > 0) throw new UsageError(`unrecognized arguments: ${extra.join(" ")}`);
      if (!issue) throw new UsageError("the following arguments are required: --issue");
      return { cmd, issue };
    }
    case "sandbox-exec": {
      const command = rest[0] === "--" ? rest.slice(1) : [...rest];
      if (command.length === 0) throw new UsageError("sandbox-exec needs a command after --");
      return { cmd, command };
    }
    default:
      throw new UsageError(`invalid choice: '${cmd}' (choose from serve, run-record, sandbox-exec)`);
  }
}

/** shlex.quote: the word as one shell word. */
export function shellQuote(word: string): string {
  if (word === "") return "''";
  if (/^[A-Za-z0-9@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", `'"'"'`)}'`;
}

/** shlex.join. */
export function shellJoin(words: readonly string[]): string {
  return words.map(shellQuote).join(" ");
}

function secretFile(name: string): string {
  return join(process.env.FACTORY_SECRETS_DIR ?? "/run/factory-secrets", name);
}

function readSecret(path: string): string {
  return readFileSync(path, "utf-8").trim();
}

/** The outside world the commands connect to. Tests replace these with fakes. */
export interface Services {
  config(): Config;
  db(): Db & { close(): Promise<void> };
  /** The factory's GitHub App installation tokens (github-app.ts). */
  githubTokens(): TokenSource;
  github(tokens: TokenSource): GitHubApi;
  sandboxes(): SandboxClient;
  notifier(webhookUrl: string): Notifier;
  superplane(cfg: Config, db: Db): StepWorkOrders & { bootstrap(): Promise<void> };
  /** The dashboard's settings from the deployment (dashboard.ts), or the names of the missing ones. */
  dashboard(cfg: Config): DashboardSettings | { missing: string[] };
  /** The dashboard's chat (chat.ts), or the names of the deployment settings it lacks. A test backend swaps in a fake agent. */
  chat(cfg: Config, dashboard: DashboardSettings, db: Db): ChatServices | { missing: string[] };
  /** Start the step API and the health check (port 8080, internal); resolves when it listens. */
  api(engine: Engine<StepCtx>, stepToken: string, ready: Ready): Promise<Pick<Server, "close">>;
  /** Start the dashboard on its own listener (port 8081, published); resolves when it listens. */
  dashboardServer(settings: DashboardSettings, services: DashboardServices): Promise<Pick<Server, "close">>;
}

export const realServices: Services = {
  config: () => config.load(),
  db: () => new PgDb(),
  githubTokens: () => appTokens(appCredentialsFromDir()),
  github: (tokens) => new GitHub(tokens),
  sandboxes: () =>
    new OpenSandbox(config.env("OPENSANDBOX_URL", "http://opensandbox:8090"), readSecret(secretFile("opensandbox-api-key")), {
      toolsVolume: process.env.FACTORY_TOOLS_VOLUME || null,
    }),
  notifier: (url) => new SlackNotifier(url),
  superplane: (cfg, db) =>
    new SuperPlane(cfg, db, config.env("SUPERPLANE_URL", "http://superplane:8000"), secretFile("superplane-owner-password"), INTERNAL_URL, secretFile("factory-step-token")),
  dashboard: (cfg) => dashboardFromDeployment(cfg, { env: process.env }),
  chat: (cfg, dashboard, db) => chatServices(cfg, dashboard, db),
  api: (engine, token, ready) => serveApi(engine, token, ready),
  dashboardServer: (settings, services) => serveDashboard(settings, services),
};

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

export const processIo: Io = {
  out: (t) => void process.stdout.write(t),
  err: (t) => void process.stderr.write(t),
};

export async function cmdServe(svc: Services, signal?: AbortSignal): Promise<number> {
  const log = getLogger("factory");
  if (process.env.ANTHROPIC_API_KEY) {
    log.error("ANTHROPIC_API_KEY is set; the factory runs Claude only on the subscription token. Refusing to start.");
    return 2;
  }
  const cfg = svc.config();
  Object.assign(process.env, cfg.gitAuthorEnv); // orchestrator-side commits (evidence branch)
  const db = svc.db();
  try {
    await db.migrate();
    const githubToken = svc.githubTokens();
    const gh = svc.github(githubToken);
    const hook = process.env.FACTORY_SLACK_WEBHOOK_URL ?? "";
    const sp = svc.superplane(cfg, db);
    const triggers: Trigger[] = cfg.issueTriggers().map((t) => [t.name, t.filter.assignees, t.filter.labels]);
    const ctx: EngineCtx<StepCtx> = {
      cfg,
      db,
      gh,
      githubToken,
      intake: new GitHubIntake(gh, cfg.targetRepo, triggers),
      sandboxes: svc.sandboxes(),
      redactor: new Redactor(),
      notifier: hook ? svc.notifier(hook) : new NullNotifier(),
      superplane: sp,
      execute,
    };
    const engine = new Engine<StepCtx>(ctx);
    const ready = new Ready();
    const server = await svc.api(engine, readSecret(secretFile("factory-step-token")), ready);
    const dashboard = svc.dashboard(cfg);
    let dashboardServer: Pick<Server, "close"> | null = null;
    try {
      if ("missing" in dashboard) log.warning(`dashboard off: missing ${dashboard.missing.join(", ")}`);
      else {
        const chat = svc.chat(cfg, dashboard, db);
        if ("missing" in chat) log.warning(`dashboard chat off: missing ${chat.missing.join(", ")}`);
        dashboardServer = await svc.dashboardServer(dashboard, { db, actions: engine, ...("missing" in chat ? {} : { chat }) });
      }
      log.info(`factory ${cfg.version} for ${cfg.targetRepo} (issue_assigned automations: ${triggers.map(([n, , l]) => `${n} labels [${l.join(", ")}]`).join(", ")})`);
      await sp.bootstrap();
      await engine.recover();
      ready.set();
      await engine.loop(signal);
    } finally {
      dashboardServer?.close();
      server.close();
    }
    return 0;
  } finally {
    await db.close();
  }
}

export async function cmdRunRecord(svc: Services, issue: string, io: Io = processIo): Promise<number> {
  const db = svc.db();
  try {
    const run = await db.runForIssue(issue);
    if (!run) {
      io.err(`no run for ${issue}\n`);
      return 3;
    }
    io.out(JSON.stringify(await records.build(run, db, svc.config()), null, 2) + "\n");
    return 0;
  } finally {
    await db.close();
  }
}

/** Run CMD in a fresh sandbox with the agent image, user and egress policy. */
export async function cmdSandboxExec(svc: Services, command: readonly string[], io: Io = processIo): Promise<number> {
  const cfg = svc.config();
  const spec = cfg.runner(cfg.defaultRunner); // the same sandbox spec agent steps get
  const [uid, gid] = cfg.sandboxUser;
  const client = svc.sandboxes();
  const sid = await client.create({
    image: spec.image,
    env: {},
    metadata: { factory: "1", "factory-run": "sandbox-exec" },
    egressAllow: spec.egress,
    cpu: spec.cpu,
    memory: spec.memory,
    timeoutS: 900,
    uid,
    gid,
    home: SANDBOX_HOME,
  });
  let r;
  try {
    r = await client.run(sid, shellJoin(command), { uid, gid, cwd: "/workspace", timeoutS: 600 });
  } finally {
    await client.delete(sid);
  }
  io.out(r.stdout);
  io.err(r.stderr);
  return r.exitCode;
}

export async function main(argv: readonly string[], svc: Services = realServices, io: Io = processIo): Promise<number> {
  let parsed: Command;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.err(`${USAGE}\nfactory: error: ${e.message}\n`);
    return 2;
  }
  switch (parsed.cmd) {
    case "serve":
      return cmdServe(svc);
    case "run-record":
      return cmdRunRecord(svc, parsed.issue, io);
    case "sandbox-exec":
      return cmdSandboxExec(svc, parsed.command, io);
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then(
    (code) => void (process.exitCode = code),
    (e) => {
      getLogger("factory").exception("factory failed", e);
      process.exitCode = 1;
    },
  );
}
