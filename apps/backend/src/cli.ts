/**
 * Factory command line.
 *
 *   node dist/src/cli.js serve
 *   node dist/src/cli.js run-record --issue OWNER/REPO#N
 *   node dist/src/cli.js sandbox-exec [--factory NAME] -- CMD...
 *
 * `serve` loads every definition in FACTORY_DEFINITIONS_DIR and runs one engine per factory.
 *
 * Exit codes: 0 ok; 2 bad arguments or a refused start; 3 no run for the issue (run-record);
 * for sandbox-exec, the exit code of CMD.
 */
import { readFileSync, realpathSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { BoardIntake, BoardNotifier, BoardThreadSync, createBoardClient, isBoardRef, type BoardHandle } from "./adapters/board.js";
import { GitHub, GitHubIntake, type GitHubApi, type Trigger } from "./adapters/github.js";
import { CompositeIntake, type IntakeAdapter } from "./adapters/intake.js";
import { CompositeNotifier, NullNotifier, SlackNotifier, type Notifier } from "./adapters/notify.js";
import { NullThreadSync } from "./adapters/thread-sync.js";
import { Ready, serve as serveApi } from "./api.js";
import * as config from "./config.js";
import { NoDefinitionsError, type Config } from "./config.js";
import type { EngineCtx, SandboxClient, StepCtx } from "./ctx.js";
import { chatFromDeployment, chatServices } from "./chat.js";
import type { ChatServices } from "./chat-routes.js";
import { connectOnDemand, createConnector } from "./connections.js";
import { dashboardFromDeployment, serveDashboard, type DashboardServices, type DashboardSettings } from "./dashboard.js";
import { PgDb, type Db } from "./db.js";
import { currentFetched, pruneUnusedSources, earlierFetched, errorMessage, definitionSourcesFromEnv, fetchDefinitions, pollSecondsFromEnv, recordCurrent, validationProblems, watchDefinitions, type DefinitionSource, type FetchedDefinitions } from "./definition-source.js";
import { Engine, routeRunActions } from "./engine.js";
import { gitHubAppFromDir, type GitHubApp, type TokenSource } from "./github-app.js";
import { getLogger } from "./log.js";
import { OpenSandbox, SANDBOX_HOME } from "./opensandbox.js";
import { Redactor } from "./redact.js";
import * as records from "./records.js";
import { createRegistry } from "./registry.js";
import { createRegistryPoller, type RegistryPoller, type StartingFactory } from "./registry-poller.js";
import { execute } from "./steps.js";

export const USAGE = `usage: factory <command>
  serve
  run-record --issue OWNER/REPO#N
  sandbox-exec [--factory NAME] -- CMD...`;

export type Command =
  | { cmd: "serve" }
  | { cmd: "run-record"; issue: string }
  | { cmd: "sandbox-exec"; factory: string | null; command: string[] };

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
      let args = [...rest];
      let factory: string | null = null;
      if (args[0] === "--factory") {
        factory = args[1] ?? null;
        if (!factory) throw new UsageError("argument --factory: expected one argument");
        args = args.slice(2);
      } else if (args[0]?.startsWith("--factory=")) {
        factory = args[0].slice("--factory=".length);
        args = args.slice(1);
      }
      const command = args[0] === "--" ? args.slice(1) : args;
      if (command.length === 0) throw new UsageError("sandbox-exec needs a command after --");
      return { cmd, factory, command };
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
  /** Every factory definition (config.loadAll): from the folder in the image, or from `from`, a fetched definitions folder. */
  configs(from?: readonly FetchedDefinitions[]): Config[];
  /** The definitions repo the deployment names (definition-source.ts), or null: load the folder in the image. */
  definitionSources(): DefinitionSource[];
  db(): Db & { close(): Promise<void> };
  /** The factory's GitHub App (github-app.ts). */
  githubApp(): GitHubApp;
  github(tokens: TokenSource): GitHubApi;
  sandboxes(): SandboxClient;
  notifier(webhookUrl: string): Notifier;
  board?(): BoardHandle;
  /** The dashboard's settings from the deployment (dashboard.ts), or the names of the missing ones. */
  dashboard(cfgs: Config[]): DashboardSettings | { missing: string[] };
  /**
   * The dashboard's chat (chat.ts): one for every factory, on the first factory's model and chat
   * prompt; or the names of the deployment settings it lacks. A test backend swaps in a fake agent.
   */
  chat(cfgs: Config[], dashboard: DashboardSettings, db: Db): ChatServices | { missing: string[] };
  /** Start the health check (port 8080, internal); resolves when it listens. */
  api(db: Db, ready: Ready): Promise<Pick<Server, "close">>;
  /** Start the dashboard on its own listener (port 8081, published); resolves when it listens. */
  dashboardServer(settings: DashboardSettings, services: DashboardServices): Promise<Pick<Server, "close">>;
}

export const realServices: Services = {
  configs: (from) => (from ? config.loadFolders(from.map((f) => ({ dir: f.dir, sha: f.sha }))) : config.loadAll()),
  definitionSources: () => definitionSourcesFromEnv(process.env, config.DATA_DIR),
  db: () => new PgDb(),
  githubApp: () => gitHubAppFromDir(),
  github: (tokens) => new GitHub(tokens),
  sandboxes: () =>
    new OpenSandbox(config.env("OPENSANDBOX_URL", "http://opensandbox:8090"), readSecret(secretFile("opensandbox-api-key")), {
      toolsVolume: process.env.FACTORY_TOOLS_VOLUME || null,
    }),
  notifier: (url) => new SlackNotifier(url),
  board: () => createBoardClient(),
  dashboard: (cfgs) => dashboardFromDeployment(cfgs, { env: process.env }),
  chat: (cfgs, dashboard, db) => chatServices(cfgs, dashboard, db),
  api: (db, ready) => serveApi(db, ready),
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

/**
 * What a start derives from the definitions `cfgs` beyond the engines: the dashboard's settings and,
 * when the deployment sets them, the chat's system prompt, which renders a template that validation
 * does not type-check. Startup, first boot and the poller's build all call this, so a folder is
 * accepted only if a start can build everything from it. It throws when the definitions cannot
 * build them. It has no side effects: building the chat itself (svc.chat) also creates its config
 * dir and sets environment variables, so a poll checks only the prompt, which that build renders.
 */
function deriveStart(svc: Services, cfgs: Config[]): DashboardSettings | { missing: string[] } {
  const dashboard = svc.dashboard(cfgs);
  // No factory yet (a deployment that starts with nothing registered): no chat to derive.
  if (!("missing" in dashboard) && cfgs.length > 0) chatFromDeployment(cfgs, process.env, dashboard.dataDir);
  return dashboard;
}

/** The config of a fetched folder that holds one factory. */
function loadOne(svc: Services, from: FetchedDefinitions): Config {
  const cfgs = svc.configs([from]);
  if (cfgs.length !== 1) throw new Error(`a factory folder holds one factory, not ${cfgs.length}`);
  return cfgs[0]!;
}

/** Why `cfg` cannot join the factories that `running` holds by name or by chat role: a newcomer never takes either from a running factory. Null when it can. */
export function clash(running: readonly Config[], cfg: Config): string | null {
  if (running.some((c) => c.name === cfg.name)) return `the factory name ${cfg.name} is already used by a running factory`;
  const chatting = running.find((c) => c.chat);
  if (cfg.chat && chatting) return `chat: true is already set by the running factory ${chatting.name}`;
  return null;
}

/** A definitions source and the commit of it that runs. */
type RunningSource = { source: DefinitionSource; sha: string };

/**
 * The definitions to run: the folder in the image, or, with definitions repos set, the newest folder
 * fetched from each. On first boot (no fetched folder for a repo yet) its config is fetched, validated
 * and loaded before the factory starts, and recorded only once every repo's folders have loaded together
 * and a start can derive the dashboard and chat from them (deriveStart). Null means refuse to start.
 */
async function startingConfigs(
  svc: Services,
  gh: GitHubApi,
  /** The registry is in use: a folder in the image with no factory is no failure, the registered repositories bring the factories. */
  noneIsFine: boolean,
): Promise<{ cfgs: Config[]; dashboard: DashboardSettings | { missing: string[] }; fetched: Array<RunningSource & { dir: string }> } | null> {
  const log = getLogger("factory");
  let sources: DefinitionSource[];
  try {
    sources = svc.definitionSources();
  } catch (e) {
    log.error(`cannot start: ${errorMessage(e)}. Refusing to start.`);
    return null;
  }
  // No definitions repo: the folder in the image loads as before, and its errors propagate as they always did.
  if (sources.length === 0) {
    let cfgs: Config[];
    try {
      cfgs = svc.configs();
    } catch (e) {
      if (!noneIsFine || !(e instanceof NoDefinitionsError)) throw e;
      cfgs = [];
    }
    return { cfgs, dashboard: deriveStart(svc, cfgs), fetched: [] };
  }
  try {
    // Each source's candidate folders, best first: a fresh fetch (first boot), or the recorded folder and
    // then the previous fetched ones. A recorded folder that will not load falls back to the previous
    // one: exiting would make Docker restart the container into the same failure forever.
    const candidates: FetchedDefinitions[][] = [];
    const recordedShas: Array<string | null> = [];
    for (const source of sources) {
      const recorded = currentFetched(source);
      recordedShas.push(recorded?.sha ?? null);
      if (recorded !== null) {
        candidates.push([recorded, ...earlierFetched(source, recorded.sha)]);
        continue;
      }
      const from = await fetchDefinitions(gh, source, null);
      if (from === null) throw new Error(`no definitions fetched from ${source.repo}`);
      const problems = validationProblems(from.dir);
      if (problems) throw new Error(`the definitions of ${source.repo} at ${from.sha} are invalid:\n${problems}`);
      candidates.push([from]);
    }
    const choice = sources.map(() => 0);
    const chosen = () => candidates.map((list, i) => list[choice[i]!]!);
    const start = (folders: FetchedDefinitions[]) => {
      const cfgs = svc.configs(folders);
      return { cfgs, dashboard: deriveStart(svc, cfgs) };
    };
    let failure: unknown;
    let started: ReturnType<typeof start>;
    for (;;) {
      try {
        started = start(chosen());
        break;
      } catch (e) {
        failure ??= e;
        // Fall back only the sources whose own folder will not load; a clash between sources cannot be fixed by falling back.
        const broken = sources.flatMap((_, i) => {
          if (sources.length === 1) return [i];
          try {
            start([chosen()[i]!]);
            return [];
          } catch {
            return [i];
          }
        });
        if (broken.length === 0 || broken.some((i) => choice[i]! + 1 >= candidates[i]!.length)) throw failure;
        for (const i of broken) choice[i] = choice[i]! + 1;
      }
    }
    const folders = chosen();
    sources.forEach((source, i) => {
      const from = folders[i]!;
      if (from.sha !== recordedShas[i]) {
        if (recordedShas[i] !== null) log.warning(`definitions ${source.repo}@${source.branch} commit ${recordedShas[i]} cannot load (${errorMessage(failure)}); falling back to commit ${from.sha}`);
        recordCurrent(source, from.sha);
      }
      log.info(`definitions ${source.repo}@${source.branch} commit ${from.sha}`);
    });
    try {
      pruneUnusedSources(sources);
    } catch (e) {
      log.warning(`could not prune unused definitions folders: ${errorMessage(e)}`);
    }
    return { ...started, fetched: sources.map((source, i) => ({ source, sha: folders[i]!.sha, dir: folders[i]!.dir })) };
  } catch (e) {
    log.error(`cannot start: ${errorMessage(e)}. Refusing to start.`);
    return null;
  }
}

/** `serve`'s exit code when a new config is recorded: Docker restarts the container, which loads it. */
export const RESTART_EXIT_CODE = 75;

export async function cmdServe(svc: Services, signal?: AbortSignal): Promise<number> {
  const log = getLogger("factory");
  if (process.env.ANTHROPIC_API_KEY) {
    log.error("ANTHROPIC_API_KEY is set; the factory runs Claude only on the subscription token. Refusing to start.");
    return 2;
  }
  const app = svc.githubApp();
  const connections = connectOnDemand(() => svc.db(), app);
  const githubToken = connections.tokens;
  const gh = svc.github(githubToken);
  // The folder of a factory repo that holds its factory: the deployment names it (compose defaults it).
  const registryFolder = process.env.FACTORY_DEFINITIONS_PATH?.trim().replace(/^\/+|\/+$/g, "") ?? "";
  try {
    const starting = await startingConfigs(svc, gh, registryFolder !== "");
    if (starting === null) return 2;
    const { cfgs, dashboard, fetched } = starting;
    // FACTORY_DEFINITIONS_REPO pins the repositories and ignores the registry.
    const registryOn = registryFolder !== "" && fetched.length === 0;
    let pollSeconds = 0;
    if (registryOn) {
      try {
        pollSeconds = pollSecondsFromEnv(process.env);
      } catch (e) {
        log.error(`cannot start: ${errorMessage(e)}. Refusing to start.`);
        return 2;
      }
    }
    const db = await connections.db();
    const sandboxes = svc.sandboxes();
    const hook = process.env.FACTORY_SLACK_WEBHOOK_URL ?? "";
    const boardIntakeChannel = process.env.BOARD_INTAKE_CHANNEL ?? "";
    const boardNotifyChannel = process.env.BOARD_NOTIFY_CHANNEL ?? "";
    const boardEscalationChannel = process.env.BOARD_ESCALATION_CHANNEL ?? "";
    const boardThreadsChannel = process.env.BOARD_THREADS_CHANNEL ?? "";
    const boardEnabled = Boolean(
      process.env.BOARD_URL || boardIntakeChannel || boardNotifyChannel || boardEscalationChannel || boardThreadsChannel,
    );
    const boardHandle = boardEnabled ? (svc.board ? svc.board() : createBoardClient()) : null;

    const notifiers: Notifier[] = [];
    if (hook) notifiers.push(svc.notifier(hook));
    if (boardHandle && (boardNotifyChannel || boardEscalationChannel)) {
      notifiers.push(
        new BoardNotifier({
          board: boardHandle,
          channel: boardNotifyChannel || boardEscalationChannel,
          ...(boardEscalationChannel ? { escalationChannel: boardEscalationChannel } : {}),
        }),
      );
    }
    const notifier: Notifier = notifiers.length === 0 ? new NullNotifier() : notifiers.length === 1 ? notifiers[0]! : new CompositeNotifier(notifiers);
    const threadSync = boardHandle && boardThreadsChannel ? new BoardThreadSync({ board: boardHandle, channel: boardThreadsChannel }) : new NullThreadSync();

    // One engine per factory: each polls its own repo and drives its own runs; they share the
    // database, GitHub App, sandboxes and notifier. A registered repository's engine reads GitHub with
    // the token of the connection that holds it (`github`, `tokens`).
    const engineFor = (cfg: Config, github: GitHubApi = gh, tokens: TokenSource = githubToken): Engine<StepCtx> => {
      const triggers: Trigger[] = cfg.issueTriggers().map((t) => [t.name, t.filter.assignees, t.filter.labels]);
      const ghIntake = new GitHubIntake(github, cfg.targetRepo, triggers);
      const intake: IntakeAdapter =
        boardHandle && boardIntakeChannel
          ? new CompositeIntake([
              { matches: isBoardRef, adapter: new BoardIntake({ board: boardHandle, repo: cfg.targetRepo, channel: boardIntakeChannel, triggers: triggers.map(([n, , l]) => [n, l]) }) },
              { matches: () => true, adapter: ghIntake },
            ])
          : ghIntake;
      const ctx: EngineCtx<StepCtx> = {
        cfg,
        db,
        gh: github,
        githubToken: tokens,
        intake,
        sandboxes,
        redactor: new Redactor(cfg.definitionPath(config.REDACTION_POLICY)),
        notifier,
        threadSync,
        execute,
      };
      return new Engine<StepCtx>(ctx);
    };
    const describe = (cfg: Config) => {
      const automations = cfg.issueTriggers().map((t) => `${t.name} labels [${t.filter.labels.join(", ")}]`);
      return `factory ${cfg.name} ${cfg.version} for ${cfg.targetRepo} (issue_assigned automations: ${automations.join(", ")})`;
    };
    // The factories that run, which grows when the registry starts one. The dashboard and its operator actions read these live.
    const live: Config[] = [...cfgs];
    const engines = cfgs.map((cfg) => {
      const engine = engineFor(cfg);
      log.info(describe(cfg));
      return engine;
    });
    const ready = new Ready();
    const server = await svc.api(db, ready);
    let dashboardServer: Pick<Server, "close"> | null = null;
    let newConfigReady = false;
    // The engines stop when the caller stops the factory or when a new config is ready to run.
    const stop = new AbortController();
    const running = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    /** Everything that runs until `running` aborts: engine loops and the registry poll. */
    const loops = new Set<Promise<unknown>>();
    const track = (p: Promise<unknown>) => {
      loops.add(p);
      p.then(() => loops.delete(p), () => loops.delete(p));
    };
    /** One watch per definitions repo (a pinned repo or a registered one); a new commit of any of them restarts the factory. */
    const watches: Promise<boolean>[] = [];
    const watch = (source: DefinitionSource, sha: string, github: GitHubApi, build: (from: FetchedDefinitions) => void) =>
      watches.push(
        watchDefinitions(github, source, sha, build, running).then((ready) => {
          if (ready) stop.abort();
          return ready;
        }),
      );
    try {
      const services: DashboardServices = { db, actions: routeRunActions(engines), ...("missing" in dashboard ? {} : { connector: createConnector({ db, app, webUrl: dashboard.githubWebUrl }) }) };
      let poller: RegistryPoller | null = null;
      if (registryOn) {
        poller = createRegistryPoller({
          db,
          app,
          github: svc.github,
          folder: registryFolder,
          pollSeconds,
          dataDir: config.DATA_DIR,
          host: {
            load: (from) => loadOne(svc, from),
            refusal(cfg) {
              const clashing = clash(live, cfg);
              if (clashing !== null) return clashing;
              try {
                deriveStart(svc, [...live, cfg]);
                return null;
              } catch (e) {
                return errorMessage(e);
              }
            },
            async start({ cfg, source, sha, gh: repoGh, tokens }: StartingFactory) {
              if (running.aborted) return;
              const engine = engineFor(cfg, repoGh, tokens);
              await engine.recover();
              live.push(cfg);
              engines.push(engine);
              log.info(`${describe(cfg)}, started from the registered repository ${source.repo} commit ${sha}`);
              refreshDashboard();
              track(engine.loop(running));
              // A changed definition of a running factory keeps today's behaviour: validate, record, restart on the new commit.
              watch(source, sha, repoGh, (from) => {
                const next = loadOne(svc, from);
                engineFor(next, repoGh, tokens);
                const others = live.filter((c) => c !== cfg);
                const clashing = clash(others, next);
                if (clashing !== null) throw new Error(clashing);
                deriveStart(svc, [...others, next]);
              });
            },
          },
        });
        services.registry = createRegistry({ db, app, states: () => poller!.states, afterRegister: poller.sync });
      } else if (registryFolder === "") log.warning("repository registry off: FACTORY_DEFINITIONS_PATH is not set");
      else log.info("repository registry ignored: FACTORY_DEFINITIONS_REPO pins the repositories");
      /** The dashboard's factory list and the chat's settings, derived again from the factories that run. */
      function refreshDashboard(): void {
        if ("missing" in dashboard) return;
        const next = svc.dashboard(live);
        if ("missing" in next) return;
        dashboard.factories.splice(0, dashboard.factories.length, ...next.factories);
        const chat = svc.chat(live, dashboard, db);
        if ("missing" in chat) delete services.chat;
        else services.chat = chat;
      }
      if ("missing" in dashboard) log.warning(`dashboard off: missing ${dashboard.missing.join(", ")}`);
      else {
        if (live.length === 0) log.info("dashboard chat off: no factory runs yet");
        else {
          const chat = svc.chat(live, dashboard, db);
          if ("missing" in chat) log.warning(`dashboard chat off: missing ${chat.missing.join(", ")}`);
          else services.chat = chat;
        }
        // An operator action goes to the engine of the run's factory.
        dashboardServer = await svc.dashboardServer(dashboard, services);
      }
      for (const engine of engines) await engine.recover();
      ready.set();
      for (const engine of [...engines]) track(engine.loop(running));
      if (poller) track(poller.run(running));
      fetched.forEach((current) =>
        watch(current.source, current.sha, gh, (from) => {
          const next = svc.configs(fetched.map((f) => (f === current ? from : { dir: f.dir, sha: f.sha })));
          next.map((c) => engineFor(c));
          deriveStart(svc, next);
        }),
      );
      try {
        await new Promise<void>((resolve) => (running.aborted ? resolve() : running.addEventListener("abort", () => resolve(), { once: true })));
        while (loops.size > 0) await Promise.all([...loops]);
      } finally {
        stop.abort();
      }
      newConfigReady = (await Promise.all(watches)).some(Boolean);
    } finally {
      dashboardServer?.close();
      server.close();
    }
    return newConfigReady ? RESTART_EXIT_CODE : 0;
  } finally {
    await connections.close();
  }
}

/** The factory named `name`; null means the first one. */
function pick(cfgs: Config[], name: string | null): Config {
  const cfg = name === null ? cfgs[0] : cfgs.find((c) => c.name === name);
  if (!cfg) throw new UsageError(`no factory named ${name} (factories: ${cfgs.map((c) => c.name).join(", ")})`);
  return cfg;
}

export async function cmdRunRecord(svc: Services, issue: string, io: Io = processIo): Promise<number> {
  const db = svc.db();
  try {
    const run = await db.runForIssue(issue);
    if (!run) {
      io.err(`no run for ${issue}\n`);
      return 3;
    }
    const cfg = svc.configs().find((c) => c.name === run.factory) ?? null;
    io.out(JSON.stringify(await records.build(run, db, cfg), null, 2) + "\n");
    return 0;
  } finally {
    await db.close();
  }
}

/** Run CMD in a fresh sandbox with the factory's agent image, user and egress policy (default: the first factory). */
export async function cmdSandboxExec(svc: Services, factory: string | null, command: readonly string[], io: Io = processIo): Promise<number> {
  const cfg = pick(svc.configs(), factory);
  const spec = cfg.runner(cfg.defaultRunner); // the same sandbox spec agent steps get
  const [uid, gid] = cfg.sandboxUser;
  const client = svc.sandboxes();
  const sid = await client.create({
    image: spec.image,
    env: {},
    metadata: { factory: cfg.name, "factory-run": "sandbox-exec" },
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
      try {
        return await cmdSandboxExec(svc, parsed.factory, parsed.command, io);
      } catch (e) {
        if (!(e instanceof UsageError)) throw e;
        io.err(`factory: error: ${e.message}\n`);
        return 2;
      }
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
    // Steps still running would keep the process alive, so a restart exits now; they run again after it.
    (code) => (code === RESTART_EXIT_CODE ? process.exit(code) : void (process.exitCode = code)),
    (e) => {
      getLogger("factory").exception("factory failed", e);
      process.exitCode = 1;
    },
  );
}
