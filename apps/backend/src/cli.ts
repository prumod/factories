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
import { existsSync, readFileSync, realpathSync } from "node:fs";
import type { Server } from "node:http";
import { constants as osConstants } from "node:os";
import { join } from "node:path";

import { BoardIntake, BoardNotifier, BoardThreadSync, createBoardClient, isBoardRef } from "./adapters/board.js";
import type { BoardHandle } from "./adapters/board.js";
import { automationIntake } from "./adapters/automations.js";
import type { IntakeSource } from "./adapters/automations.js";
import { GitHub, GitHubIncidents } from "./adapters/github.js";
import type { GitHubApi } from "./adapters/github.js";
import { CompositeNotifier, NullNotifier, SlackNotifier } from "./adapters/notify.js";
import type { Notifier } from "./adapters/notify.js";
import { NullThreadSync } from "./adapters/thread-sync.js";
import { Ready, serve as serveApi } from "./api.js";
import * as config from "./config.js";
import { NoDefinitionsError } from "./config.js";
import type { Config } from "./config.js";
import type { EngineCtx, SandboxClient, StepCtx } from "./ctx.js";
import { connectOnDemand, createConnector } from "./connections.js";
import { dashboardFromDeployment, serveDashboard } from "./dashboard.js";
import type { DashboardServices, DashboardSettings } from "./dashboard.js";
import { PgDb } from "./db.js";
import type { Db } from "./db.js";
import {
  definitionFolder,
  definitionsBranchFromEnv,
  errorMessage,
  createDefinitionWake,
  pollSecondsFromEnv,
  watchDefinitions,
} from "./definition-source.js";
import type { DefinitionSource, DefinitionWake, FetchedDefinitions } from "./definition-source.js";
import { Engine, routeRunActions } from "./engine.js";
import { gitHubAppFromDir } from "./github-app.js";
import type { GitHubApp, TokenSource } from "./github-app.js";
import { getLogger } from "./log.js";
import { OpenSandbox, SANDBOX_HOME } from "./opensandbox.js";
import { createPushBroker, idleTogether } from "./push-broker.js";
import type { PushBroker } from "./push-broker.js";
import { deploymentSecrets } from "./deployment-secrets.js";
import { Redactor } from "./redact.js";
import * as records from "./records.js";
import { createRegistry } from "./registry.js";
import { createRegistryPoller } from "./registry-poller.js";
import type { RegistryPoller, StartingFactory } from "./registry-poller.js";
import { execute } from "./steps.js";

export const USAGE = `usage: factory <command>
  serve
  run-record --issue OWNER/REPO#N
  sandbox-exec [--factory NAME] -- CMD...`;

export type Command =
  | { cmd: "serve" }
  | { cmd: "run-record"; issue: string }
  | { cmd: "sandbox-exec"; factory: string | null; command: Array<string> };

/** A bad command line: the message goes to stderr with the usage, exit code 2 (argparse's). */
export class UsageError extends Error {}

/** argparse's grammar for the three verbs. */
export function parseArgs(argv: ReadonlyArray<string>): Command {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) throw new UsageError("a command is required");
  switch (cmd) {
    case "serve":
      if (rest.length > 0) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
      return { cmd };
    case "run-record": {
      let issue: string | undefined;
      const extra: Array<string> = [];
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
export function shellJoin(words: ReadonlyArray<string>): string {
  return words.map(shellQuote).join(" ");
}

function secretFile(name: string): string {
  return join(process.env.FACTORY_SECRETS_DIR ?? "/run/factory-secrets", name);
}

function readSecret(path: string): string {
  return readFileSync(path, "utf8").trim();
}

/** The outside world the commands connect to. Tests replace these with fakes. */
export interface Services {
  /** Every factory definition (config.loadAll): from the folder in the image, or from `from`, a fetched definitions folder. */
  configs(from?: ReadonlyArray<FetchedDefinitions>): Array<Config>;
  db(): Db & { close(): Promise<void> };
  /** The factory's GitHub App (github-app.ts). */
  githubApp(): GitHubApp;
  github: (tokens: TokenSource) => GitHubApi;
  sandboxes(): SandboxClient;
  notifier(webhookUrl: string): Notifier;
  board?(): BoardHandle;
  /** The dashboard's settings from the deployment (dashboard.ts), or the names of the missing ones. */
  dashboard(cfgs: Array<Config>): DashboardSettings | { missing: Array<string> };
  /** Start the health check (port 8080, internal); resolves when it listens. */
  api(db: Db, ready: Ready): Promise<Pick<Server, "close">>;
  /** Start the dashboard on its own listener (port 8081, published); resolves when it listens. */
  dashboardServer(settings: DashboardSettings, services: DashboardServices): Promise<Pick<Server, "close">>;
  /** Override the git remote URL for a repository (tests use a local bare remote). */
  gitRemote?: (repo: string) => string;
}

export const realServices: Services = {
  configs: (from) =>
    from ? config.loadFolders(from.map(({ dir, ...githubFolder }) => ({ dir, githubFolder }))) : config.loadAll(),
  db: () => new PgDb(),
  githubApp: () => gitHubAppFromDir(),
  github: (tokens) => new GitHub(tokens),
  sandboxes: () =>
    new OpenSandbox(
      config.env("OPENSANDBOX_URL", "http://opensandbox:8090"),
      readSecret(secretFile("opensandbox-api-key")),
      {
        toolsVolume: process.env.FACTORY_TOOLS_VOLUME || null,
      },
    ),
  notifier: (url) => new SlackNotifier(url),
  board: () => createBoardClient(),
  dashboard: (cfgs) => dashboardFromDeployment(cfgs, { env: process.env }),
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

/** The config of a fetched folder that holds one factory. */
function loadOne(svc: Services, from: FetchedDefinitions): Config {
  const cfgs = svc.configs([from]);
  if (cfgs.length !== 1) throw new Error(`a factory folder holds one factory, not ${cfgs.length}`);
  return cfgs[0]!;
}

/** Why `cfg` cannot join the factories that `running` holds by name. Null when it can. */
export function clash(running: ReadonlyArray<Config>, cfg: Config): string | null {
  if (running.some((c) => c.name === cfg.name))
    return `the factory name ${cfg.name} is already used by a running factory`;
  return null;
}

/**
 * The factories to run: the definitions folder in the image, which loads as it always did, its errors
 * included. With the registry on (`noneIsFine`) the folder may hold no factory: the registered
 * repositories bring them. The dashboard's settings are derived here, so a start that cannot build them throws.
 */
function startingConfigs(
  svc: Services,
  noneIsFine: boolean,
): { cfgs: Array<Config>; dashboard: DashboardSettings | { missing: Array<string> } } {
  let cfgs: Array<Config>;
  try {
    cfgs = svc.configs();
  } catch (error) {
    if (!noneIsFine || !(error instanceof NoDefinitionsError)) throw error;
    cfgs = [];
  }
  return { cfgs, dashboard: svc.dashboard(cfgs) };
}

/** `serve`'s exit code when a new config is recorded: Docker restarts the container, which loads it. */
export const RESTART_EXIT_CODE = 75;

/**
 * How long a shutdown waits for a push in progress. The Orchestrator's compose service gives it 60 s to stop
 * (`stop_grace_period`); what is left covers closing the database and Docker's own work.
 */
export const SHUTDOWN_PUSH_WAIT_MS = 25_000;

/**
 * After `serve` returns: exit now when it was stopped by a signal or by a new definition (exit code 75). Steps still running
 * would keep the process alive; they are not waited for, and the next Orchestrator re-attaches to them (ADR 0005). A second
 * signal ends the process at once, as no handler is left for it.
 */
export function exitIfStopped(stopped: AbortSignal, code: number): void {
  if (stopped.aborted || code === RESTART_EXIT_CODE) process.exit(code);
}

/** The signals that stop `serve`: a deploy sends SIGTERM, an operator at a terminal SIGINT. */
export const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

/**
 * Stop `stop` on the first shutdown signal, of either kind. A second one, of either kind, exits the process at once: the first
 * already asked for a clean stop, and a shutdown that still waits for a push must not hold a second signal up. Returns a
 * function that removes the listeners.
 */
export function stopOnShutdownSignals(
  stop: AbortController,
  exit: (code: number) => void = (code) => process.exit(code),
): () => void {
  let received = 0;
  const listeners = SHUTDOWN_SIGNALS.map((signal) => {
    const listener = () => {
      received += 1;
      if (received === 1) stop.abort();
      else exit(128 + osConstants.signals[signal]);
    };
    process.on(signal, listener);
    return { signal, listener };
  });
  return () => {
    for (const { signal, listener } of listeners) process.off(signal, listener);
  };
}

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
  const registryFolder = process.env.FACTORY_DEFINITIONS_PATH?.trim().replaceAll(/^\/+|\/+$/g, "") ?? "";
  const registryOn = registryFolder !== "";
  // The kill switch of re-attach: FACTORY_REATTACH=0 makes an Orchestrator restart interrupt every running step, as before.
  const reattach = process.env.FACTORY_REATTACH?.trim() !== "0";
  if (!reattach) log.info("re-attach is off (FACTORY_REATTACH=0): an Orchestrator restart interrupts running steps");
  try {
    const { cfgs, dashboard } = startingConfigs(svc, registryOn);
    let pollSeconds = 0;
    if (registryOn) {
      try {
        pollSeconds = pollSecondsFromEnv(process.env);
      } catch (error) {
        log.error(`cannot start: ${errorMessage(error)}. Refusing to start.`);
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
      process.env.BOARD_URL ||
      boardIntakeChannel ||
      boardNotifyChannel ||
      boardEscalationChannel ||
      boardThreadsChannel,
    );
    const boardHandle = boardEnabled ? (svc.board ? svc.board() : createBoardClient()) : null;

    const notifiers: Array<Notifier> = [];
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
    const notifier: Notifier =
      notifiers.length === 0
        ? new NullNotifier()
        : notifiers.length === 1
          ? notifiers[0]!
          : new CompositeNotifier(notifiers);
    const threadSync =
      boardHandle && boardThreadsChannel
        ? new BoardThreadSync({ board: boardHandle, channel: boardThreadsChannel })
        : new NullThreadSync();

    // One engine per factory: each polls its own repo and drives its own runs; they share the
    // database, GitHub App, sandboxes and notifier. A registered repository's engine reads GitHub with
    // the token of the connection that holds it (`github`, `tokens`).
    /** The push broker of each started engine: a shutdown waits until none holds a push lock or awaits a step's end. */
    const pushBrokers: Array<PushBroker> = [];
    const intakeFor = (cfg: Config, github: GitHubApi = gh) => {
      const boardTriggers = cfg.githubTriggers().filter((t) => t.event === "issue_assigned");
      const extra: Array<IntakeSource> =
        boardHandle && boardIntakeChannel
          ? [
              {
                matches: isBoardRef,
                adapter: new BoardIntake({
                  board: boardHandle,
                  repo: cfg.targetRepo,
                  channel: boardIntakeChannel,
                  triggers: boardTriggers.map((t) => [t.name, t.labels]),
                }),
              },
            ]
          : [];
      return automationIntake(cfg, github, { extra });
    };
    const redactorFor = (cfg: Config) => new Redactor(cfg.redactionPolicyPath, deploymentSecrets());
    /** The engine of `cfg` and its push broker, not yet started: startEngine starts it, a dry run only builds it. */
    const engineFor = (
      cfg: Config,
      github: GitHubApi = gh,
      tokens: TokenSource = githubToken,
      loadDefinition?: (sha: string) => Config | null,
    ): { engine: Engine<StepCtx>; pushBroker: PushBroker } => {
      const intake = intakeFor(cfg, github);
      const holder: { ctx?: EngineCtx<StepCtx> } = {};
      const pushBroker = createPushBroker({
        db,
        cfg: () => holder.ctx?.cfg ?? cfg,
        githubToken: tokens,
        ...(svc.gitRemote ? { gitRemote: svc.gitRemote } : {}),
      });
      const ctx: EngineCtx<StepCtx> = {
        cfg,
        db,
        gh: github,
        githubToken: tokens,
        intake,
        sandboxes,
        pushBroker,
        redactor: redactorFor(cfg),
        notifier,
        incidents: new GitHubIncidents(github),
        revision: process.env.FACTORY_REVISION || undefined,
        publicUrl: process.env.FACTORY_PUBLIC_URL,
        threadSync,
        execute,
        reattach,
        ...(loadDefinition ? { loadDefinition } : {}),
        ...(svc.gitRemote ? { gitRemote: svc.gitRemote } : {}),
      };
      holder.ctx = ctx;
      return { engine: new Engine<StepCtx>(ctx), pushBroker };
    };
    /** Start the engine of `cfg`: its push broker joins the ones a shutdown waits for. */
    const startEngine = (
      cfg: Config,
      github?: GitHubApi,
      tokens?: TokenSource,
      loadDefinition?: (sha: string) => Config | null,
    ): Engine<StepCtx> => {
      const { engine, pushBroker } = engineFor(cfg, github, tokens, loadDefinition);
      pushBrokers.push(pushBroker);
      return engine;
    };
    const describe = (cfg: Config) => {
      const automations = [
        ...cfg.githubTriggers().map((t) => `${t.name} ${t.event} labels [${t.labels.join(", ")}]`),
        ...cfg.scheduleTriggers().map((t) => `${t.name} schedule ${t.cron} ${t.timezone}`),
      ];
      return `factory ${cfg.name} ${cfg.version} for ${cfg.targetRepo} (automations: ${automations.join(", ")})`;
    };
    // The factories that run, which grows when the registry starts one. The dashboard and its operator actions read these live.
    const live: Array<Config> = [...cfgs];
    const engines = cfgs.map((cfg) => {
      const engine = startEngine(cfg);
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
      p.then(
        () => loops.delete(p),
        () => loops.delete(p),
      );
    };
    /** One watch per registered repository; a valid new commit swaps that factory's config in place. */
    const watches: Array<Promise<boolean>> = [];
    const definitionWatchers = new Set<{ source: DefinitionSource; wake: DefinitionWake }>();
    const wakeDefinitions = (repo: string, branch: string): void => {
      [...definitionWatchers]
        .filter(
          ({ source }) =>
            source.repo.toLowerCase() === repo.toLowerCase() && source.branch.toLowerCase() === branch.toLowerCase(),
        )
        .forEach(({ wake }) => wake.notify());
    };
    const watch = (
      source: DefinitionSource,
      sha: string,
      github: GitHubApi,
      build: (from: FetchedDefinitions) => void,
      onReload?: (from: FetchedDefinitions) => void,
      keepShas?: () => Promise<ReadonlyArray<string>>,
    ) => {
      const watcher = { source, wake: createDefinitionWake() };
      definitionWatchers.add(watcher);
      watches.push(
        watchDefinitions(github, source, sha, build, running, onReload, keepShas, watcher.wake)
          .finally(() => definitionWatchers.delete(watcher))
          .then((ready) => {
            if (ready) stop.abort();
            return ready;
          }),
      );
    };
    try {
      const services: DashboardServices = {
        db,
        actions: routeRunActions(engines),
        wakeDefinitions,
        ...("missing" in dashboard ? {} : { connector: createConnector({ db, app, webUrl: dashboard.githubWebUrl }) }),
      };
      let poller: RegistryPoller | null = null;
      if (registryOn) {
        poller = createRegistryPoller({
          db,
          app,
          github: svc.github,
          folder: registryFolder,
          definitionsBranch: definitionsBranchFromEnv(process.env),
          pollSeconds,
          dataDir: config.DATA_DIR,
          host: {
            load: (from) => loadOne(svc, from),
            refusal(cfg) {
              const clashing = clash(live, cfg);
              if (clashing !== null) return clashing;
              try {
                svc.dashboard([...live, cfg]);
                return null;
              } catch (error) {
                return errorMessage(error);
              }
            },
            async start({ cfg, source, sha, gh: repoGh, tokens }: StartingFactory) {
              if (running.aborted) return;
              const pinnedSource = { ...source };
              const loadPinned = (pinnedSha: string): Config | null => {
                const dir = definitionFolder(pinnedSource, pinnedSha);
                if (!existsSync(join(dir, ".fetched"))) return null;
                return loadOne(svc, { dir, repo: pinnedSource.repo, path: pinnedSource.path, sha: pinnedSha });
              };
              const engine = startEngine(cfg, repoGh, tokens, loadPinned);
              await engine.recover();
              live.push(cfg);
              engines.push(engine);
              log.info(
                `${describe(cfg)}, started from the registered repository ${source.repo} branch ${source.branch} commit ${sha}`,
              );
              refreshDashboard();
              track(engine.loop(running));
              // A changed definition of a running factory validates, records and swaps only that factory's config in place.
              let current = cfg;
              let pending: Config | null = null;
              watch(
                source,
                sha,
                repoGh,
                (from) => {
                  const next = loadOne(svc, from);
                  engineFor(next, repoGh, tokens);
                  const others = live.filter((c) => c !== current);
                  const clashing = clash(others, next);
                  if (clashing !== null) throw new Error(clashing);
                  svc.dashboard([...others, next]);
                  pending = next;
                },
                (from) => {
                  const next = pending;
                  pending = null;
                  if (!next || running.aborted) return;
                  if (
                    current.targetRepo.toLowerCase() === next.targetRepo.toLowerCase() &&
                    current.currentTargetRepo !== current.targetRepo
                  ) {
                    next.setCurrentTargetRepo(current.currentTargetRepo);
                  }
                  engine.ctx.cfg = next;
                  engine.ctx.intake = intakeFor(next, repoGh);
                  engine.ctx.redactor = redactorFor(next);
                  const idx = live.indexOf(current);
                  if (idx !== -1) live[idx] = next;
                  else live.push(next);
                  current = next;
                  refreshDashboard();
                  log.info(
                    `reloaded ${describe(next)} from the registered repository ${source.repo} branch ${source.branch} commit ${from.sha}`,
                  );
                },
                () => db.activeDefinitionShas(current.name),
              );
            },
          },
        });
        services.registry = createRegistry({ db, app, states: () => poller!.states, afterRegister: poller.sync });
      } else log.warning("repository registry off: FACTORY_DEFINITIONS_PATH is not set");
      /** Refresh the dashboard's factory list from the running engines. */
      function refreshDashboard(): void {
        if ("missing" in dashboard) return;
        const next = svc.dashboard(live);
        if ("missing" in next) return;
        dashboard.factories.splice(0, dashboard.factories.length, ...next.factories);
      }
      if ("missing" in dashboard) log.warning(`dashboard off: missing ${dashboard.missing.join(", ")}`);
      for (const engine of engines) await engine.recover();
      // The dashboard listens once recovery has run, so an operator action (Answer, Approve, ...) cannot start a step beside a
      // re-attached one. An action goes to the engine of the run's factory.
      if (!("missing" in dashboard)) dashboardServer = await svc.dashboardServer(dashboard, services);
      ready.set();
      for (const engine of engines) track(engine.loop(running));
      if (poller) track(poller.run(running));
      try {
        await new Promise<void>((resolve) => {
          if (running.aborted) resolve();
          else running.addEventListener("abort", () => resolve(), { once: true });
        });
        while (loops.size > 0) await Promise.all(loops);
      } finally {
        stop.abort();
      }
      newConfigReady = (await Promise.all(watches)).some(Boolean);
      // Shut down: no new Owner action reaches the engines, then a push in progress finishes. Running agents are not waited
      // for; the next Orchestrator re-attaches to them (ADR 0005).
      dashboardServer?.close();
      dashboardServer = null;
      await pushesFinished(pushBrokers, log);
    } finally {
      dashboardServer?.close();
      server.close();
    }
    return newConfigReady ? RESTART_EXIT_CODE : 0;
  } finally {
    await connections.close();
  }
}

/**
 * Wait, for at most SHUTDOWN_PUSH_WAIT_MS in all, until no engine's push broker holds a push lock, or awaits a pushed step's
 * end, at the same moment.
 */
async function pushesFinished(brokers: ReadonlyArray<PushBroker>, log: ReturnType<typeof getLogger>): Promise<void> {
  if (!(await idleTogether(brokers, SHUTDOWN_PUSH_WAIT_MS)))
    log.warning(`a push still held its lock after ${SHUTDOWN_PUSH_WAIT_MS / 1000} s; exiting`);
}

/** The factory named `name`; null means the first one. */
function pick(cfgs: Array<Config>, name: string | null): Config {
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
export async function cmdSandboxExec(
  svc: Services,
  factory: string | null,
  command: ReadonlyArray<string>,
  io: Io = processIo,
): Promise<number> {
  const cfg = pick(svc.configs(), factory);
  const spec = cfg.runner(cfg.defaultRunner); // the default Runner's spec; in 0.1 it has the factory's networkPolicy, not a Worker's
  const [uid, gid] = cfg.sandboxUser;
  const client = svc.sandboxes();
  const sid = await client.create({
    image: spec.image,
    env: {},
    metadata: {
      factory: cfg.name,
      ...(cfg.environment ? { "factory-env": cfg.environment } : {}),
      "factory-run": "sandbox-exec",
    },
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

export async function main(
  argv: ReadonlyArray<string>,
  svc: Services = realServices,
  io: Io = processIo,
  signal?: AbortSignal,
): Promise<number> {
  let parsed: Command;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.err(`${USAGE}\nfactory: error: ${error.message}\n`);
    return 2;
  }
  switch (parsed.cmd) {
    case "serve":
      return cmdServe(svc, signal);
    case "run-record":
      return cmdRunRecord(svc, parsed.issue, io);
    case "sandbox-exec":
      try {
        return await cmdSandboxExec(svc, parsed.factory, parsed.command, io);
      } catch (error) {
        if (!(error instanceof UsageError)) throw error;
        io.err(`factory: error: ${error.message}\n`);
        return 2;
      }
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(import.meta.filename);
  } catch {
    return false;
  }
}

/**
 * Run the command line. `serve` stops on a shutdown signal (stopOnShutdownSignals): a deploy's SIGTERM or an operator's SIGINT
 * finishes a push in progress and closes the database. The other commands keep the default Ctrl-C.
 */
export async function runCommandLine(argv: ReadonlyArray<string>): Promise<void> {
  const serving = argv[0] === "serve";
  const stopped = new AbortController();
  if (serving) stopOnShutdownSignals(stopped);
  try {
    const code = await main(argv, realServices, processIo, serving ? stopped.signal : undefined);
    exitIfStopped(stopped.signal, code);
    process.exitCode = code;
  } catch (error: unknown) {
    getLogger("factory").exception("factory failed", error);
    // Exit now: a step still running would keep the process alive until Docker's SIGKILL.
    process.exit(1);
  }
}

if (isMain()) await runCommandLine(process.argv.slice(2));
