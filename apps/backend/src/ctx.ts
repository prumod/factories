/**
 * What the engine needs from the rest of the core (orchestrator/steps.py Ctx, superplane.py,
 * opensandbox.py). Stage 4 implements these with the real step handlers and HTTP clients; the
 * engine imports none of them.
 */
import type { GitHubApi } from "./adapters/github.js";
import type { IntakeAdapter } from "./adapters/intake.js";
import type { Notifier } from "./adapters/notify.js";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import type { TokenSource } from "./github-app.js";

/** The SuperPlane work-order client, as the engine uses it (superplane.SuperPlane). */
export interface WorkOrders {
  /** Create a work order on the board; its id. */
  createWorkOrder(title: string, description: string): Promise<string>;
  /** Start the state's line for the work order; the line's app calls the factory back to start the step. */
  dispatch(orderId: string, state: string): Promise<void>;
  comment(orderId: string, body: string): Promise<void>;
  artifact(orderId: string, kind: string, data: Record<string, unknown>): Promise<void>;
  close(orderId: string, result: string): Promise<void>;
}

/** One sandbox as OpenSandbox lists it. */
export interface SandboxInfo {
  id: string;
  metadata?: Record<string, string> | null;
}

/** The OpenSandbox client, as the engine uses it (opensandbox.OpenSandbox list and delete). */
export interface Sandboxes {
  list(): Promise<SandboxInfo[]>;
  delete(id: string): Promise<void>;
}

/** Text redaction (redact.Redactor). */
export interface TextRedactor {
  text(s: string): string;
}

/** The shared context of the engine and the step handlers (steps.Ctx, plus the store). */
export interface Ctx {
  cfg: Config;
  db: Db;
  intake: IntakeAdapter;
  notifier: Notifier;
  redactor: TextRedactor;
  superplane: WorkOrders;
  sandboxes: Sandboxes;
}

/**
 * Runs one claimed step to its end (steps.execute). It writes only its own step row: status,
 * outcome, error and artifacts. The engine reads that row on its next tick. The engine passes
 * its own context back, so an executor can ask for a richer context than Ctx (StepCtx).
 */
export type StepExecutor<C extends Ctx = Ctx> = (ctx: C, stepId: string) => Promise<void>;

/** The engine's one input: the shared context and the one step driver. */
export type EngineCtx<C extends Ctx = Ctx> = C & { execute: StepExecutor<C> };

// ---- what the step handlers need on top of the engine's view (steps.Ctx) ----

/** opensandbox.OpenSandbox.create keyword arguments. */
export interface CreateSandbox {
  image: string;
  env: Record<string, string>;
  metadata: Record<string, string>;
  egressAllow: string[];
  cpu: string;
  memory: string;
  timeoutS: number;
  uid: number;
  gid: number;
  home: string;
}

export interface RunOptions {
  uid: number;
  gid: number;
  envs?: Record<string, string> | null;
  cwd?: string;
  timeoutS?: number;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** The whole OpenSandbox client (opensandbox.OpenSandbox). */
export interface SandboxClient extends Sandboxes {
  create(opts: CreateSandbox): Promise<string>;
  run(id: string, command: string, opts: RunOptions): Promise<CommandResult>;
  upload(id: string, path: string, data: Uint8Array, mode?: number): Promise<void>;
  /** The file's bytes; null when it does not exist. */
  download(id: string, path: string): Promise<Buffer | null>;
}

/** The SuperPlane client as the step handlers use it: the engine's calls plus the PR mirror. */
export interface StepWorkOrders extends WorkOrders {
  pullRequest(orderId: string, repo: string, number: number, url: string, title: string): Promise<void>;
}

/** Text and byte redaction (redact.Redactor). */
export interface ByteRedactor extends TextRedactor {
  bytes(b: Uint8Array): Buffer;
}

/** The context of the step handlers (steps.Ctx): the engine's context plus GitHub and the full clients. */
export interface StepCtx extends Ctx {
  gh: GitHubApi;
  /** A GitHub token that is valid now: the App's installation token (github-app.ts). */
  githubToken: TokenSource;
  sandboxes: SandboxClient;
  superplane: StepWorkOrders;
  redactor: ByteRedactor;
  /** Run data root (default config.DATA_DIR): run clones, transcripts and evidence. */
  dataDir?: string;
  /** The git URL of a repository, OWNER/NAME (default https://github.com/OWNER/NAME.git). */
  gitRemote?: (repo: string) => string;
  /** Wall clock and sleep, for the PR comment ordering and the CI wait (default: real time). */
  clock?: Clock;
}

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  sleep(ms: number): Promise<void>;
}
