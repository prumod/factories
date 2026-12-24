import type { GitHubApi } from "./adapters/github.js";
import type { IntakeAdapter } from "./adapters/intake.js";
import type { Notifier } from "./adapters/notify.js";
import type { ThreadSyncAdapter } from "./adapters/thread-sync.js";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import type { TokenSource } from "./github-app.js";
import type { PushBroker } from "./push-broker.js";

export interface SandboxInfo {
  id: string;
  metadata?: Record<string, string> | null;
}

export interface Sandboxes {
  list(): Promise<Array<SandboxInfo>>;
  delete(id: string): Promise<void>;
  snapshot(sid: string): Promise<string>;
  restore(snapshotId: string, opts: RestoreSandbox): Promise<string>;
  deleteSnapshot(snapshotId: string, strict?: boolean): Promise<void>;
}

export interface TextRedactor {
  text(s: string): string;
}

export interface IncidentIssue {
  repository: string;
  key: string;
  title: string;
  body: string;
  labels: ReadonlyArray<string>;
}

export interface FiledIssue {
  url: string;
  number: number;
}

export type IncidentResolution = { state: "open" } | { state: "fixed"; commit: string } | { state: "closed" };

export interface IncidentTracker {
  file(issue: IncidentIssue, since: Date): Promise<FiledIssue>;
  resolution(repository: string, number: number): Promise<IncidentResolution>;
  contains(repository: string, commit: string, revision: string): Promise<boolean>;
}

export interface Ctx {
  cfg: Config;
  db: Db;
  intake: IntakeAdapter;
  notifier: Notifier;
  incidents?: IncidentTracker;
  revision?: string | undefined;
  publicUrl?: string | undefined;
  threadSync?: ThreadSyncAdapter;
  redactor: TextRedactor;
  sandboxes: Sandboxes;
  pushBroker: PushBroker;
  githubToken?: TokenSource;
  dataDir?: string;
  gitRemote?: (repo: string) => string;
  clock?: Clock;
  reattach?: boolean;
}

export type StepExecutor<C extends Ctx = Ctx> = (ctx: C, stepId: string) => Promise<void>;

export type EngineCtx<C extends Ctx = Ctx> = C & { execute: StepExecutor<C> };

export interface CreateSandbox {
  image: string;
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

export type RestoreSandbox = Omit<CreateSandbox, "image">;

export interface RunOptions {
  uid: number;
  gid: number;
  envs?: Record<string, string> | null;
  cwd?: string;
  timeoutS?: number;
  abortS?: number;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandStatus {
  running: boolean;
  exitCode: number | null;
  error?: string;
}

export interface SandboxClient extends Sandboxes {
  create(opts: CreateSandbox): Promise<string>;
  run(id: string, command: string, opts: RunOptions): Promise<CommandResult>;
  startCommand(id: string, command: string, opts: RunOptions): Promise<string>;
  commandStatus(id: string, commandId: string, abortS?: number): Promise<CommandStatus | null>;
  interruptCommand(id: string, commandId: string): Promise<void>;
  upload(id: string, path: string, data: Uint8Array, mode?: number): Promise<void>;
  download(id: string, path: string): Promise<Buffer | null>;
}

export interface ByteRedactor extends TextRedactor {
  bytes(b: Uint8Array): Buffer;
}

export interface ClaudeGateway {
  url: string;
  token: string;
}

export interface HarnessCredentials {
  claudeOauthToken(): string | undefined;
  claudeGateway?(): ClaudeGateway | undefined;
  agyAuthFile(): string;
}

export interface StepCtx extends Ctx {
  gh: GitHubApi;
  githubToken: TokenSource;
  sandboxes: SandboxClient;
  redactor: ByteRedactor;
  dataDir?: string;
  gitRemote?: (repo: string) => string;
  credentials?: HarnessCredentials;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
