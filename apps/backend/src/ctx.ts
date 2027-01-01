/**
 * What the engine needs from the rest of the core (orchestrator/steps.py Ctx, opensandbox.py). Stage 4 implements these with the real step handlers and HTTP clients; the
 * engine imports none of them.
 */
import type { GitHubApi } from "./adapters/github.js";
import type { IntakeAdapter } from "./adapters/intake.js";
import type { Notifier } from "./adapters/notify.js";
import type { ThreadSyncAdapter } from "./adapters/thread-sync.js";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import type { TokenSource } from "./github-app.js";
import type { PushBroker } from "./push-broker.js";

/** One sandbox as OpenSandbox lists it. */
export interface SandboxInfo {
  id: string;
  metadata?: Record<string, string> | null;
}

/** The OpenSandbox client, as the engine uses it (opensandbox.OpenSandbox list and delete, and the snapshots of mid-Stage waits). */
export interface Sandboxes {
  list(): Promise<Array<SandboxInfo>>;
  delete(id: string): Promise<void>;
  /** Snapshots a running sandbox; resolves with the snapshot id once it is Ready. */
  snapshot(sid: string): Promise<string>;
  /** Creates a sandbox from a snapshot, with no image; resolves with the new sandbox id once it runs. */
  restore(snapshotId: string, opts: RestoreSandbox): Promise<string>;
  deleteSnapshot(snapshotId: string, strict?: boolean): Promise<void>;
}

/** Text redaction (redact.Redactor). */
export interface TextRedactor {
  text(s: string): string;
}

/** One incident issue to file: its repository, the key that names it once, its text and labels. */
export interface IncidentIssue {
  repository: string;
  key: string;
  title: string;
  body: string;
  /** The labels it opens with: an automation that routes by one of them picks the incident up. */
  labels: ReadonlyArray<string>;
}

/** An incident issue the tracker opened. */
export interface FiledIssue {
  url: string;
  number: number;
}

/**
 * Where an incident issue stands: open; fixed, closed by a merged pull request or a commit (`commit`: the merge commit or
 * that commit); or closed any other way (not planned, or by hand), which leaves the run to a person.
 */
export type IncidentResolution = { state: "open" } | { state: "fixed"; commit: string } | { state: "closed" };

/** Files incidents (`incidents.repository`) where a person or an agent picks them up, and reads how they end. */
export interface IncidentTracker {
  /**
   * Open the issue once per `key` and return it. `since` is no later than the first attempt for the key: an issue a
   * lost answer hid is found among those changed since. A second call with the key returns that issue.
   */
  file(issue: IncidentIssue, since: Date): Promise<FiledIssue>;
  /** How issue `number` of `repository` stands now. */
  resolution(repository: string, number: number): Promise<IncidentResolution>;
  /** Whether `revision` contains `commit` in `repository`: false when either is not a commit there. */
  contains(repository: string, commit: string, revision: string): Promise<boolean>;
}

/** The shared context of the engine and the step handlers (steps.Ctx, plus the store). */
export interface Ctx {
  cfg: Config;
  db: Db;
  intake: IntakeAdapter;
  notifier: Notifier;
  /** Files incident issues; the incident events of a factory without one stay pending. */
  incidents?: IncidentTracker;
  /**
   * The commit of the core this process runs (FACTORY_REVISION, set by the image build). A run that escalated with an
   * incident continues once this commit contains the incident's fix; without it, none continues by itself.
   */
  revision?: string | undefined;
  /** The public dashboard origin (FACTORY_PUBLIC_URL), when configured. */
  publicUrl?: string | undefined;
  threadSync?: ThreadSyncAdapter;
  redactor: TextRedactor;
  sandboxes: Sandboxes;
  /** The one door from a run to its GitHub branch: workspaces, the Revert claim and the push lock (push-broker.ts). */
  pushBroker: PushBroker;
  /** A GitHub token that is valid now: the App's installation token (github-app.ts). Used by the push broker's Workspace. */
  githubToken?: TokenSource;
  /** Run data root (default config.DATA_DIR): run clones, transcripts and evidence. */
  dataDir?: string;
  /** The git URL of a repository, OWNER/NAME (default https://github.com/OWNER/NAME.git). */
  gitRemote?: (repo: string) => string;
  /** Wall clock and sleep: the PR comment ordering, the CI wait, an agent's wait and the startup listing (default: real time). */
  clock?: Clock;
  /** Whether an Orchestrator restart re-attaches running steps to their sandboxes (FACTORY_REATTACH; default on). */
  reattach?: boolean;
}

/**
 * Runs one claimed step to its end (steps.execute). It writes only its own step row: status,
 * outcome, error and artifacts. The engine reads that row on its next tick. The engine passes
 * its own context back, so an executor can ask for a richer context than Ctx (StepCtx).
 */
export type StepExecutor<C extends Ctx = Ctx> = (ctx: C, stepId: string) => Promise<void>;

/** The engine's one input: the shared context and the one step driver. */
export type EngineCtx<C extends Ctx = Ctx> = C & {
  execute: StepExecutor<C>;
  /**
   * Load the Config for a run's pinned definition commit SHA, or null when no fetched folder exists for it.
   * When omitted, every run uses `cfg`.
   */
  loadDefinition?: (sha: string) => Config | null;
};

// ---- what the step handlers need on top of the engine's view (steps.Ctx) ----

/** opensandbox.OpenSandbox.create keyword arguments. */
export interface CreateSandbox {
  image: string;
  /** Snapshot id to restore from instead of starting fresh from `image`. */
  restoreFrom?: string;
  env: Record<string, string>;
  metadata: Record<string, string>;
  egressAllow: Array<string>;
  cpu: string;
  memory: string;
  timeoutS: number;
  uid: number;
  gid: number;
  home: string;
}

/** opensandbox.OpenSandbox.restore keyword arguments: the create arguments without the image, which the snapshot holds. */
export type RestoreSandbox = Omit<CreateSandbox, "image">;

export interface RunOptions {
  uid: number;
  gid: number;
  envs?: Record<string, string> | null;
  cwd?: string;
  /** How long the command may run in the sandbox (server side). */
  timeoutS?: number;
  /** How long the client waits for the call before it gives up (default: timeoutS + 120 s). */
  abortS?: number;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * A background command's status as execd keeps it. A command that ended has its exit code; one a signal ended (a kill, an
 * interrupt, its timeout) has -1 and an `error` such as `signal: killed`.
 */
export interface CommandStatus {
  running: boolean;
  exitCode: number | null;
  error?: string;
}

/** The whole OpenSandbox client (opensandbox.OpenSandbox). */
export interface SandboxClient extends Sandboxes {
  create(opts: CreateSandbox): Promise<string>;
  run(id: string, command: string, opts: RunOptions): Promise<CommandResult>;
  /** Start a command in the background; resolves with its id once the server has it. */
  startCommand(id: string, command: string, opts: RunOptions): Promise<string>;
  /** A background command's status; null when the server does not know the command. `abortS` bounds the call. */
  commandStatus(id: string, commandId: string, abortS?: number): Promise<CommandStatus | null>;
  /** Interrupt a background command and its child processes; a command that already ended is fine. */
  interruptCommand(id: string, commandId: string): Promise<void>;
  upload(id: string, path: string, data: Uint8Array, mode?: number): Promise<void>;
  /** The file's bytes; null when it does not exist. */
  download(id: string, path: string): Promise<Buffer | null>;
}

/** Text and byte redaction (redact.Redactor). */
export interface ByteRedactor extends TextRedactor {
  bytes(b: Uint8Array): Buffer;
}

/** Where Claude Code sends its requests instead of api.anthropic.com, and the key the gateway accepts. */
export interface ClaudeGateway {
  url: string;
  token: string;
}

/**
 * The host secrets the harnesses run on. The sandbox runner reads them through this, so a step's code never
 * touches the environment or the host's files (sandbox-runner.ts: HOST_CREDENTIALS is the default).
 */
export interface HarnessCredentials {
  /** The Claude Code subscription token (CLAUDE_CODE_OAUTH_TOKEN), or undefined when it is not set. */
  claudeOauthToken(): string | undefined;
  /**
   * A Claude gateway (an Anthropic-compatible proxy) the agent's Claude Code uses instead of the subscription token, or
   * undefined when none is set. Both values must be set for it to count.
   */
  claudeGateway?(): ClaudeGateway | undefined;
  /** The host path of the agy OAuth token file. The file may not exist; the runner checks it. */
  agyAuthFile(): string;
}

/** The context of the step handlers (steps.Ctx): the engine's context plus GitHub and the full clients. */
export interface StepCtx extends Ctx {
  gh: GitHubApi;
  /** A GitHub token that is valid now: the App's installation token (github-app.ts). */
  githubToken: TokenSource;
  sandboxes: SandboxClient;
  redactor: ByteRedactor;
  /** Run data root (default config.DATA_DIR): run clones, transcripts and evidence. */
  dataDir?: string;
  /** The git URL of a repository, OWNER/NAME (default https://github.com/OWNER/NAME.git). */
  gitRemote?: (repo: string) => string;
  /** Provider credentials (default: the host's, sandbox-runner.ts HOST_CREDENTIALS). Tests pass their own. */
  credentials?: HarnessCredentials;
}

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  sleep(ms: number): Promise<void>;
}
