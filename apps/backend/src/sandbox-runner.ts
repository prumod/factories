/**
 * The sandbox of one agent step. A step creates one OpenSandbox sandbox, loads its inputs, runs its agent
 * (Claude Code or agy) there, and deletes the sandbox when it ends. Every step that holds a sandbox is fenced:
 * a run that moved on refuses the sandbox's creation and keeps no sandbox for a step it no longer counts.
 *
 * steps.ts holds the step handlers that drive a sandbox; the engine reads the step rows this module writes.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv/dist/2020.js";
import { z } from "zod";

import * as agy from "./agy.js";
import * as claude from "./claude.js";
import { assignmentFor, RECORD_ROLE } from "./blueprint.js";
import type { StageAssignment } from "./blueprint.js";
import { DATA_DIR } from "./config.js";
import type { SandboxSpec, Worker } from "./config.js";
import type {
  Clock,
  CommandResult,
  ProviderCredentials,
  RestoreSandbox,
  RunOptions,
  SandboxClient,
  StepCtx,
} from "./ctx.js";
import { runningSinceS } from "./db.js";
import type { Run, Step } from "./db.js";
import type { Workspace } from "./gitops.js";
import { SANDBOX_HOME, SandboxTransportError, SandboxUnreachableError } from "./opensandbox.js";
import { codepointCompare, isDir } from "./paths.js";
import { TarWriter } from "./tar.js";
import { finalResult, readTranscript } from "./transcript.js";

type Dict = Record<string, any>;

/** The step could not produce a valid result (infrastructure or invalid output). */
export class StepFailure extends Error {
  override name = "StepFailure";
}

/** The run moved on while this step ran; drop its effects. */
export class Superseded extends Error {
  override name = "Superseded";
}

/** The host's credentials: the subscription token from the environment, the agy token file from the host. */
export const HOST_CREDENTIALS: ProviderCredentials = {
  claudeOauthToken: () => process.env.CLAUDE_CODE_OAUTH_TOKEN,
  claudeGateway: () => {
    const url = process.env.FACTORY_CLAUDE_GATEWAY_URL?.trim();
    const token = process.env.FACTORY_CLAUDE_GATEWAY_TOKEN?.trim();
    return url && token ? { url, token } : undefined;
  },
  agyAuthFile: () => agy.resolveAuthFile(),
};

const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise((r) => {
      setTimeout(r, ms);
    }),
};

/** The step's clock: the injected one, or real time. */
export function clock(injected?: Clock): Clock {
  return injected ?? REAL_CLOCK;
}

/** Python's s[:n] by code points. */
export function cut(s: string, n: number): string {
  const cps = Array.from(s);
  return cps.length <= n ? s : cps.slice(0, n).join("");
}

/** Python's s[-n:] by code points. */
export function tail(s: string, n: number): string {
  const cps = Array.from(s);
  return cps.length <= n ? s : cps.slice(cps.length - n).join("");
}

/** <dataDir>/runs/<run>/<parts...>; creates the directory (the parent when the last part names a file). */
export function runDir(ctx: StepCtx, runId: string, ...parts: Array<string>): string {
  const p = join(ctx.dataDir ?? DATA_DIR, "runs", runId, ...parts);
  const last = parts.at(-1);
  mkdirSync(last !== undefined && last.includes(".") ? dirname(p) : p, { recursive: true });
  return p;
}

/**
 * The fence of a step's writes: refuses (Superseded) when the run left the step's state, re-entered it, or has a
 * Revert pending. The push broker runs it under the run's push lock, against the run's current row.
 */
export function fenceOf(step: Step): (run: Run) => void {
  return (run) => {
    if (run.state_seq !== step.state_seq || run.state !== step.state || run.revert_pending) {
      throw new Superseded(`run ${run.id} moved to ${run.state}`);
    }
  };
}

/** Throw Superseded when the run left the step's state (or re-entered it) while the step ran. */
export async function ensureCurrent(ctx: StepCtx, step: Step): Promise<void> {
  fenceOf(step)((await ctx.db.getRun(step.run_id))!);
}

/** How often a step whose call dropped looks for its agent's exit-code file, and the longest wait between looks after transport errors. */
const EXIT_POLL_MS = 5000;
const EXIT_POLL_MAX_MS = 60_000;
/** The longest a single look may run on the sandbox (also bounded by the step's remaining time). */
const EXIT_POLL_TIMEOUT_S = 30;

/** The longest the Orchestrator waits between the two reads that find a turn's process dead (a pid that is not alive, and no exit code yet). */
const DEAD_CONFIRM_MS = 6000;
/** How many times a dead agent is relaunched before its step fails. */
const MAX_RELAUNCHES = 2;
/**
 * The shortest time the read that settles a completed relaunch may take, however little of the step's time is left: the turn
 * is done, and that read says how it ended. It may run this far past the step's time.
 */
const POST_RELAUNCH_GRACE_S = 10;

export const DONE_CHECK_OUTPUT = "/workspace/.factory/evidence/done-check-output.txt";
/** A command's exit code is kept next to its output, so a re-attached step does not run it again to learn it. */
export const DONE_CHECK_EXIT = "/workspace/.factory/evidence/done-check-exit.txt";
/** Written last by loadInputs: the sandbox holds every input and its runner's setup is done. */
const INPUTS_DONE = "/workspace/.factory/inputs.done";

/** Build the sandbox input tarball. entries: path -> bytes; dirs: arcname -> local dir. */
export function buildTar(entries: Map<string, Uint8Array>, dirs: Map<string, string>): Buffer {
  const tar = new TarWriter();
  for (const [arc, local] of dirs) tar.addPath(arc, local);
  const mtime = Math.floor(Date.now() / 1000);
  for (const [arc, data] of entries) tar.addFile(arc, data, 0o644, mtime);
  return tar.gzip();
}

/** Python's json.dumps(v, indent=2): non-ASCII escaped as \uXXXX. */
export function jsonIndent(v: unknown): string {
  return JSON.stringify(v, null, 2).replaceAll(
    /[\u007f-￿]/g,
    (c) => String.raw`\u` + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
const validators = new Map<string, ValidateFunction>();

function validator(path: string): ValidateFunction {
  let v = validators.get(path);
  if (!v) {
    v = ajv.compile(JSON.parse(readFileSync(path, "utf8")));
    validators.set(path, v);
  }
  return v;
}

function errorPath(e: ErrorObject): string {
  return e.instancePath
    .split("/")
    .slice(1)
    .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"))
    .join("/");
}

export const APPROVAL_KINDS = ["content", "tool use", "stage move"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

const ApprovalWaitSchema = z
  .object({
    skill: z.literal("approval"),
    kind: z.enum(APPROVAL_KINDS),
    text: z.string().min(1),
  })
  .strict();

const QuestionWaitSchema = z
  .object({
    skill: z.literal("question"),
    prompt: z.string().min(1),
    choices: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();

export type ApprovalWaitRequest = z.infer<typeof ApprovalWaitSchema>;
export type QuestionWaitRequest = z.infer<typeof QuestionWaitSchema>;
export type WaitRequest = ApprovalWaitRequest | QuestionWaitRequest;

/** What one agent turn in an AgentSandbox produced: a validated stage result, or a wait request whose sandbox was snapshotted and released. */
export type StepAgentOutcome =
  | { kind: "result"; result: Dict }
  | { kind: "wait"; wait: WaitRequest; snapshotId: string };

/**
 * Options for entering a step's sandbox: fresh from the runner image, restored from a wait snapshot (`restoreFrom`),
 * the sandbox the engine already restored for the step (`adopt`, engine.ts resumeWait), or the sandbox an Orchestrator
 * restart re-attached the step to (`reattach`). Restored and adopted sandboxes continue the Worker's session; a
 * re-attached one does when a wait's reply had restored it (`restored`).
 */
export interface SandboxEntryOptions {
  restoreFrom?: string;
  adopt?: string;
  reattach?: { sandbox: string; restored: boolean };
}

/** The latest agent turn of the step in its sandbox, as its files tell it: none yet, ended with its exit code, or with no exit code yet (its process alive or not). */
type LatestTurn =
  | { kind: "none" }
  | { kind: "exited"; turn: number; exitCode: number; relaunches: number }
  | { kind: "running"; turn: number; alive: boolean; relaunches: number };

/** What a re-attached step finds when its turn is settled: nothing to wait for, an exit code, or an agent that died. */
type SettledTurn =
  | { kind: "none" }
  | { kind: "exited"; turn: number; exitCode: number; relaunches: number }
  | { kind: "dead"; turn: number; relaunches: number };

/** The number of the turn a state describes; 0 when there is none. */
function turnNumber(state: LatestTurn | SettledTurn): number {
  return state.kind === "none" ? 0 : state.turn;
}

/**
 * Store a session's output in a step's transcript file. An append starts on a new line when the file ends mid-line (a
 * session killed while it wrote), so the session's first line is not run into that torn line.
 */
function writeOutput(path: string, bytes: Buffer, append: boolean): void {
  if (!append || !existsSync(path)) {
    writeFileSync(path, bytes);
    return;
  }
  if (bytes.length === 0) return;
  const size = statSync(path).size;
  let torn = false;
  if (size > 0) {
    const fd = openSync(path, "r");
    try {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      torn = last[0] !== 0x0a;
    } finally {
      closeSync(fd);
    }
  }
  appendFileSync(path, torn ? Buffer.concat([Buffer.from("\n"), bytes]) : bytes);
}

/**
 * Everything a step's sandbox starts with but the image: a fresh create adds the runner's image, a restore takes the
 * snapshot's. The create-time env is empty, so the agent's token travels only on the command and no snapshot holds it.
 */
export function sandboxStart(
  cfg: StepCtx["cfg"],
  run: Pick<Run, "id">,
  step: Pick<Step, "id" | "state">,
): RestoreSandbox {
  const spec = cfg.runner(assignmentFor(cfg, step.state).runner);
  const [uid, gid] = cfg.sandboxUser;
  return {
    env: {},
    uid,
    gid,
    home: SANDBOX_HOME,
    metadata: {
      factory: cfg.name,
      ...(cfg.environment ? { "factory-env": cfg.environment } : {}),
      "factory-run": run.id,
      "factory-step": step.id,
    },
    egressAllow: spec.egress,
    cpu: spec.cpu,
    memory: spec.memory,
    timeoutS: cfg.timeoutS(step.state) + 600,
  };
}

/** Options for one agent turn inside an AgentSandbox. */
export interface AgentTurnOptions {
  /** Continue the sandbox's prior agent session (`--continue`). Defaults to `true` when the sandbox was restored or `round > 1`. */
  continueSession?: boolean;
  /** 1-based goal-loop round number. Rounds > 1 imply `continueSession: true` and append to the step's transcript. */
  round?: number;
  /** The prompt that relaunches the agent if it died inside a re-attached sandbox (the `restart-prompt` event). */
  restartPrompt?: string;
}

function waitSkillOf(value: unknown): "approval" | "question" | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const skill = (value as Record<string, unknown>).skill;
  return skill === "approval" || skill === "question" ? skill : null;
}

function parseWaitRequest(stageKind: string, skill: "approval" | "question", raw: unknown): WaitRequest {
  if (stageKind === "grade") {
    throw new StepFailure("grade: wait requests are not allowed in GRADE");
  }
  const parsed = skill === "approval" ? ApprovalWaitSchema.safeParse(raw) : QuestionWaitSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join("/") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new StepFailure(`${stageKind}: invalid ${skill} wait request: ${detail}`);
  }
  return parsed.data;
}

/**
 * Explicit handle for a live (created) sandbox. Always holds a non-null `sid`, guarantees idempotent release,
 * and rejects I/O or snapshotting after release.
 */
export class LiveSandbox {
  private released = false;

  constructor(
    readonly sid: string,
    private readonly client: SandboxClient,
    readonly restored: boolean,
  ) {}

  get isReleased(): boolean {
    return this.released;
  }

  private assertLive(): void {
    if (this.released) throw new StepFailure(`sandbox ${this.sid} is already released`);
  }

  async run(command: string, opts: RunOptions): Promise<CommandResult> {
    this.assertLive();
    return this.client.run(this.sid, command, opts);
  }

  async upload(path: string, data: Uint8Array, mode?: number): Promise<void> {
    this.assertLive();
    return this.client.upload(this.sid, path, data, mode);
  }

  async download(path: string): Promise<Buffer | null> {
    this.assertLive();
    return this.client.download(this.sid, path);
  }

  /** Delete the sandbox at most once; subsequent calls are no-ops. */
  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    await this.client.delete(this.sid);
  }

  /** Snapshot the live sandbox and release it afterwards (always releasing even if snapshotting fails). */
  async snapshotAndRelease(): Promise<string> {
    this.assertLive();
    try {
      return await this.client.snapshot(this.sid);
    } finally {
      await this.release();
    }
  }
}

/**
 * One sandbox for one step: one stage of the blueprint, or the core's Grading phase. Use with AgentSandbox.use().
 * Always holds a non-null LiveSandbox handle (fresh or restored from a snapshot). It runs what the step's stage
 * resolves to (blueprint.ts assignmentFor): its Worker, Runner and Skills. Satisfies ocr-review's ReviewSandbox.
 */
export class AgentSandbox {
  private readonly credentials: ProviderCredentials;
  /** Models of every agent session in this sandbox. */
  private models: Set<string>;
  /** The number of the step's latest agent turn in this sandbox: each turn's pid and exit-code files carry it. */
  private turns = 0;
  /** A re-attached sandbox's first agent turn reads the latest turn's files instead of launching one. */
  private attachPending: boolean;
  /** What the latest turn's files said when a re-attached step first looked (`agentBegan`); the first agent call starts from it. */
  private attachRead: LatestTurn | null = null;

  private constructor(
    readonly ctx: StepCtx,
    readonly run: Run,
    readonly step: Step,
    readonly assignment: StageAssignment,
    /** The step's Worker; undefined for a stage with none. */
    readonly worker: Worker | undefined,
    readonly spec: SandboxSpec,
    readonly uid: number,
    readonly gid: number,
    readonly live: LiveSandbox,
    /** When the step's sessions began to share its state's timeout: the sandbox's entry, or for a re-attach, the state's entry. */
    private readonly startedMs: number,
    /** An Orchestrator restart re-attached the step to this sandbox, where its agent may still be at work. */
    readonly reattached: boolean,
  ) {
    this.credentials = ctx.credentials ?? HOST_CREDENTIALS;
    this.models = new Set(step.models_used ?? []);
    this.attachPending = reattached;
  }

  get sid(): string {
    return this.live.sid;
  }

  get restored(): boolean {
    return this.live.restored;
  }

  /**
   * Whether the step loads its inputs into the sandbox: not when a snapshot put them there, nor when an earlier Orchestrator
   * finished loading them (their done-marker is in the sandbox), nor when its agent already began (its turn files exist).
   * Setup that an Orchestrator restart interrupted leaves neither: they load again.
   */
  async needsInputs(): Promise<boolean> {
    if (this.restored) return false;
    if (!this.reattached) return true;
    if (await this.agentBegan()) return false;
    const found = await this.poll(this.assignment.kind, "after an Orchestrator restart", async (remainingS) => ({
      marked: (await this.sh(`test -f ${INPUTS_DONE}`, null, Math.min(60, remainingS), remainingS)).exitCode === 0,
    }));
    return !found.marked;
  }

  /**
   * Whether this re-attached step's agent already began a turn, which may still run: then the step's own commands that
   * come before the agent (a test command, a done check) are not run again, as they would race the agent and overwrite
   * its evidence. False for a sandbox no Orchestrator restart re-attached, and for one whose agent has not begun.
   */
  async agentBegan(): Promise<boolean> {
    if (!this.attachPending || this.assignment.provider === "agy") return false;
    this.attachRead ??= await this.poll(this.assignment.kind, "after an Orchestrator restart", (remainingS) =>
      this.latestTurn(this.assignment.kind, remainingS),
    );
    return this.attachRead.kind !== "none";
  }

  /**
   * Create (or restore from snapshot, or adopt the one the engine restored) a sandbox and record its id on the step, fenced. A run that moved on
   * before creation gets no sandbox; one that moved on or whose step left `running` during creation loses the
   * sandbox at once. Either way this throws Superseded.
   */
  static async enter(ctx: StepCtx, run: Run, step: Step, opts: SandboxEntryOptions = {}): Promise<AgentSandbox> {
    const timer = clock(ctx.clock);
    let startedMs = timer.now();
    const assignment = assignmentFor(ctx.cfg, step.state);
    const worker = assignment.worker === null ? undefined : ctx.cfg.workers.get(assignment.worker);
    const spec = ctx.cfg.runner(assignment.runner);
    const [uid, gid] = ctx.cfg.sandboxUser;

    await ensureCurrent(ctx, step);
    const start = sandboxStart(ctx.cfg, run, step);
    const { reattach } = opts;
    const sid =
      reattach?.sandbox ??
      opts.adopt ??
      (opts.restoreFrom !== undefined
        ? await ctx.sandboxes.restore(opts.restoreFrom, start)
        : await ctx.sandboxes.create({ ...start, image: spec.image }));
    const restored = reattach ? reattach.restored : opts.adopt !== undefined || opts.restoreFrom !== undefined;
    const live = new LiveSandbox(sid, ctx.sandboxes, restored);
    // A re-attached step's time runs from its state's entry, less the downtime, as the engine's step timeout counts it.
    if (reattach)
      startedMs =
        timer.now() - (await runningSinceS((from, to) => ctx.db.downtimeS(from, to), run.state_entered_at)) * 1000;
    try {
      const updated = await ctx.db.updateStep(step.id, { sandbox_id: live.sid });
      await ensureCurrent(ctx, step);
      if (!updated) throw new Superseded(`step ${step.id} is no longer running`);
    } catch (error) {
      await live.release();
      throw error;
    }
    return new AgentSandbox(
      ctx,
      run,
      step,
      assignment,
      worker,
      spec,
      uid,
      gid,
      live,
      startedMs,
      reattach !== undefined,
    );
  }

  /** Enter the sandbox (fresh or restored), run fn with it, and release it afterwards (idempotently). */
  static async use<T>(
    ctx: StepCtx,
    run: Run,
    step: Step,
    fn: (sb: AgentSandbox) => Promise<T>,
    opts: SandboxEntryOptions = {},
  ): Promise<T> {
    const sb = await AgentSandbox.enter(ctx, run, step, opts);
    try {
      return await fn(sb);
    } finally {
      await sb.release();
    }
  }

  release(): Promise<void> {
    return this.live.release();
  }

  snapshotAndRelease(): Promise<string> {
    return this.live.snapshotAndRelease();
  }

  /**
   * Restore a paused step's sandbox from its snapshot, run fn with it, and release the sandbox afterwards. When fn returns, the
   * step has finished, so the snapshot goes too and the run's wait record clears. A step that throws keeps the snapshot:
   * a retry restores from it.
   */
  static async resume<T>(
    ctx: StepCtx,
    run: Run,
    step: Step,
    snapshotId: string,
    fn: (sb: AgentSandbox) => Promise<T>,
  ): Promise<T> {
    const out = await AgentSandbox.use(ctx, run, step, fn, { restoreFrom: snapshotId });
    await ctx.sandboxes.deleteSnapshot(snapshotId);
    await ctx.db.updateRun(run.id, { wait_snapshot_id: null });
    return out;
  }

  /**
   * Pause the step for a wait: snapshot its sandbox, keep the snapshot's id on the run (the wait record), and release the
   * sandbox. The Worker's process has already ended, since the step's agent command returns before this runs.
   */
  async pause(): Promise<string> {
    const snapshot = await this.snapshotAndRelease();
    try {
      await ensureCurrent(this.ctx, this.step);
      await this.ctx.db.updateRun(this.run.id, { wait_snapshot_id: snapshot });
    } catch (error) {
      await this.ctx.sandboxes.deleteSnapshot(snapshot);
      throw error;
    }
    return snapshot;
  }

  /** `abortS`: how long the client waits for the call (see RunOptions); a read of the step's own state passes the step's remaining time. */
  sh(
    command: string,
    envs: Record<string, string> | null = null,
    timeoutS = 600,
    abortS?: number,
  ): Promise<CommandResult> {
    return this.live.run(command, { uid: this.uid, gid: this.gid, envs, timeoutS, abortS });
  }

  /** Upload a file into the sandbox. `mode` is the file's permission as execd reads it (decimal octal: 644, not 0o644). */
  upload(path: string, data: Uint8Array, mode?: number): Promise<void> {
    return this.live.upload(path, data, mode);
  }

  async loadInputs(ws: Workspace | null, inputs: Record<string, unknown>): Promise<void> {
    const entries = new Map<string, Uint8Array>();
    for (const [k, v] of Object.entries(inputs)) entries.set(`workspace/.factory/${k}`, Buffer.from(jsonIndent(v)));
    // The stage's Skills as Claude Code skills: the repo-wide ones, then the Worker's own, which replace a repo-wide skill of the same name.
    const skills = SANDBOX_HOME.replace(/^\/+/, "") + "/.claude/skills";
    const dirs = new Map<string, string>([["workspace/schemas", join(this.ctx.cfg.coreDir, "schemas")]]);
    for (const name of this.assignment.skills) {
      const own = this.worker === undefined ? null : join(this.worker.skillsDir, name);
      dirs.set(`${skills}/${name}`, own !== null && isDir(own) ? own : this.ctx.cfg.definitionPath(`skills/${name}`));
    }
    if (ws !== null) dirs.set("workspace/repo", ws.path);
    // execd writes the upload as root; /workspace belongs to the sandbox user and is not
    // sticky (unlike /tmp), so that user can remove the archive after extracting it.
    await this.live.upload("/workspace/.factory-input.tgz", buildTar(entries, dirs));
    let r = await this.sh(
      "tar -xzf /workspace/.factory-input.tgz -C / --no-same-owner && rm -f /workspace/.factory-input.tgz && " +
        "mkdir -p /workspace/.factory/evidence && git config --global --add safe.directory '*'",
    );
    if (r.exitCode !== 0) throw new StepFailure(`could not load inputs into sandbox: ${tail(r.stderr, 400)}`);
    for (const cmd of this.spec.setup) {
      // runners/<name>.yaml setupCommands
      r = await this.sh(`cd /workspace/repo 2>/dev/null || cd /workspace; ${cmd}`, null, 900);
      if (r.exitCode !== 0) {
        throw new StepFailure(
          `runner ${this.assignment.runner} setup command failed (${r.exitCode}): ${tail(r.stderr, 400)}`,
        );
      }
    }
    r = await this.sh(`touch ${INPUTS_DONE}`);
    if (r.exitCode !== 0) throw new StepFailure(`could not mark the inputs as loaded: ${tail(r.stderr, 400)}`);
  }

  /**
   * Write files into /workspace/.factory after commands of the repo have run in the sandbox. Removes first what
   * those commands may have left at these paths or as a result file, so the agent reads only the factory's inputs.
   */
  async putInputs(files: Record<string, string>): Promise<void> {
    const paths = Object.keys(files).map((name) => `/workspace/.factory/${name}`);
    const r = await this.sh(`rm -rf ${[...paths, claude.RESULT_FILE].join(" ")}`);
    if (r.exitCode !== 0) throw new StepFailure(`could not clear the sandbox inputs: ${tail(r.stderr, 400)}`);
    for (const [name, text] of Object.entries(files))
      await this.upload(`/workspace/.factory/${name}`, Buffer.from(text));
  }

  /** Put /workspace/repo back at `sha`, without what a command changed or added (ignored files such as dependencies stay). */
  async restoreRepo(sha: string): Promise<void> {
    const r = await this.sh(`cd /workspace/repo && git checkout --quiet --force --detach ${sha} && git clean -fdq`);
    if (r.exitCode !== 0) throw new StepFailure(`could not restore the checkout to ${sha}: ${tail(r.stderr, 400)}`);
  }

  /** Run a stake's command check at `sha`. Returns its exit code and redacted output; the raw output does not stay in the sandbox. */
  async stakeCheck(command: string, sha: string, index: number): Promise<{ exitCode: number; output: string }> {
    await this.restoreRepo(sha);
    const path = `/workspace/.factory/evidence/stake-check-${index}.txt`;
    const r = await this.sh(`cd /workspace/repo && (${command}) > ${path} 2>&1`, null, 900);
    const output = this.ctx.redactor.text(((await this.fetch(path)) ?? Buffer.alloc(0)).toString("utf8"));
    await this.sh(`rm -f ${path}`);
    return { exitCode: r.exitCode, output };
  }

  /** Seconds left of the step's state timeout. */
  remainingS(): number {
    return this.ctx.cfg.timeoutS(this.step.state) - (clock(this.ctx.clock).now() - this.startedMs) / 1000;
  }

  /**
   * Wait for a turn the Orchestrator lost contact with (`after`: how): read its exit-code file every 5 s, until it
   * appears or the step's time is spent.
   * A poll the server cannot take (an OpenSandbox restart, a dropped connection) backs off and polls again. Any other error, such as
   * HTTP 404 for a sandbox that is gone, ends the wait at once. The result is the agent's own exit code.
   */
  private awaitExit(exitFile: string, kind: string, after: string): Promise<CommandResult> {
    return this.poll(kind, after, async (remainingS) => {
      const read = await this.live.run(`cat ${claude.shellQuote(exitFile)}`, {
        uid: this.uid,
        gid: this.gid,
        envs: null,
        timeoutS: Math.min(EXIT_POLL_TIMEOUT_S, remainingS),
        abortS: remainingS,
      });
      const code = /^\d+$/.test(read.stdout.trim()) ? Number(read.stdout) : null;
      return read.exitCode === 0 && code !== null ? { exitCode: code, stdout: "", stderr: "" } : null;
    });
  }

  /**
   * Read the sandbox until `read` returns a value (null: not yet), every 5 s, within the step's remaining time. A read the
   * server cannot take (an OpenSandbox restart, a dropped connection) backs off and reads again. Any other error, such as HTTP 404 for a
   * sandbox that is gone, ends the wait at once. When the step's time is spent, the wait fails: `after` says how it began.
   * With a `graceS`, each read asks for at least `graceS` seconds, however little of the step's time is left, and the spent
   * time still allows one read: a turn that completed is not lost to the clock. Without it, a read never asks for more than
   * the step has left.
   */
  private async poll<Value>(
    kind: string,
    after: string,
    read: (budgetS: number) => Promise<Value | null>,
    graceS = 0,
  ): Promise<Value> {
    const timer = clock(this.ctx.clock);
    let wait = EXIT_POLL_MS;
    let graced = false;
    for (;;) {
      // The remaining time is read again for each poll: a read that was slow has used some of it.
      const remainingS = this.remainingS();
      if (remainingS <= 0) {
        if (graceS === 0 || graced) throw new StepFailure(`${kind}: timed out waiting for the agent ${after}`);
        graced = true;
      }
      try {
        const value = await read(Math.max(remainingS, graceS));
        if (value !== null) return value;
        wait = EXIT_POLL_MS;
      } catch (error) {
        if (!(error instanceof SandboxTransportError || error instanceof SandboxUnreachableError)) throw error;
        wait = Math.min(wait * 2, EXIT_POLL_MAX_MS);
      }
      // Sleep no longer than the step's time left; when none is left, the next look ends the wait.
      const leftMs = this.remainingS() * 1000;
      if (leftMs > 0) await timer.sleep(Math.min(wait, leftMs));
    }
  }

  /**
   * The step's latest agent turn, as its files in the sandbox tell it (claude.turnStateCommand). A pid file with no
   * exit-code file is a turn still running, if its process is alive.
   */
  private async latestTurn(kind: string, remainingS: number): Promise<LatestTurn> {
    const read = await this.sh(claude.turnStateCommand(this.step.id), null, Math.min(60, remainingS), remainingS);
    const state = read.exitCode === 0 ? claude.parseTurnState(read.stdout) : null;
    if (state === null) {
      throw new StepFailure(`${kind}: could not read the agent's turn files: ${tail(read.stderr, 300)}`);
    }
    if (state.turn === 0) return { kind: "none" };
    if (state.exit !== null) {
      return { kind: "exited", turn: state.turn, exitCode: state.exit, relaunches: state.relaunches };
    }
    return { kind: "running", turn: state.turn, alive: state.alive ?? false, relaunches: state.relaunches };
  }

  /**
   * Settle the step's latest turn after a re-attach or a relaunch: wait until it has an exit code, which is collected, or
   * until its process is dead. Dead is a pid that is not alive with no exit code yet, on two reads 6 s apart: an exit
   * code that appears between them is collected. Reads the server cannot take back off and go on (see `poll`).
   */
  private settle(kind: string): Promise<SettledTurn> {
    const timer = clock(this.ctx.clock);
    return this.poll(kind, "after an Orchestrator restart", async (remainingS) => {
      let state = this.attachRead ?? (await this.latestTurn(kind, remainingS));
      this.attachRead = null;
      if (state.kind === "running" && !state.alive) {
        const confirmMs = Math.min(DEAD_CONFIRM_MS, this.remainingS() * 1000);
        if (confirmMs > 0) await timer.sleep(confirmMs);
        const left = this.remainingS();
        if (left <= 0) return null;
        state = await this.latestTurn(kind, left);
      }
      if (state.kind === "running")
        return state.alive ? null : { kind: "dead", turn: state.turn, relaunches: state.relaunches };
      return state;
    });
  }

  /**
   * The outcome of a turn that was launched here when its call reported no wrapper exit code: its files say how it ended.
   * Only an exited turn is final; a turn whose process died with no exit code fails the step, as nothing else can collect it.
   */
  private async settleLaunched(kind: string, turn: number): Promise<CommandResult> {
    const latest = await this.settle(kind);
    if (latest.kind !== "exited" || latest.turn !== turn) {
      throw new StepFailure(`${kind}: the agent's turn ended without an exit code`);
    }
    return { exitCode: latest.exitCode, stdout: "", stderr: "" };
  }

  /** Stop the processes of a dead turn: its wrapper is dead, and the agent it started must not run beside a relaunch. */
  private async stopTurn(kind: string, turn: number): Promise<void> {
    const stop = await this.sh(claude.stopTurnCommand(this.step.id, turn), null, 30);
    if (stop.exitCode !== 0) {
      throw new StepFailure(`${kind}: the dead agent's processes could not be stopped; it is not relaunched`);
    }
  }

  /**
   * Keep the output of a turn that is about to be replaced (a relaunch truncates the sandbox's transcript), and record it on
   * the step now: a step that fails after this turn still shows its transcript and models. The step's one transcript holds
   * every session.
   */
  private async keepOutput(): Promise<void> {
    const { kind, provider } = this.assignment;
    const role = RECORD_ROLE[kind];
    const transcript = this.ctx.redactor.bytes((await this.fetch(claude.TRANSCRIPT_FILE)) ?? Buffer.alloc(0));
    const stderr = this.ctx.redactor.bytes((await this.fetch(claude.STDERR_FILE)) ?? Buffer.alloc(0));
    const tpath = runDir(this.ctx, this.run.id, "transcripts", `${this.step.id}-${role}.jsonl`);
    const spath = runDir(this.ctx, this.run.id, "transcripts", `${this.step.id}-${role}.stderr.txt`);
    const append = existsSync(tpath);
    writeOutput(tpath, transcript, append);
    if (stderr.toString("latin1").trim()) writeOutput(spath, stderr, append);
    for (const m of readTranscript(provider, transcript.toString("utf8")).models) this.models.add(m);
    await this.ctx.db.updateStep(this.step.id, {
      transcripts: existsSync(spath) ? [tpath, spath] : [tpath],
      models_used: [...this.models].sort(codepointCompare),
    });
  }

  /**
   * Run a verification command in /workspace/repo; its combined output goes to DONE_CHECK_OUTPUT. Its exit code file is removed
   * first, so a run that never finishes leaves no code behind for a later read to take as its own.
   */
  async doneCheck(command: string): Promise<{ exitCode: number; output: string }> {
    const r = await this.sh(
      `rm -f ${DONE_CHECK_EXIT}; cd /workspace/repo && (${command}) > ${DONE_CHECK_OUTPUT} 2>&1; code=$?; echo $code > ${DONE_CHECK_EXIT}; exit $code`,
      null,
      900,
    );
    const out = this.ctx.redactor.text(((await this.fetch(DONE_CHECK_OUTPUT)) ?? Buffer.alloc(0)).toString("utf8"));
    return { exitCode: r.exitCode, output: tail(out, 3000) };
  }

  async fetch(path: string): Promise<Buffer | null> {
    const r = await this.sh(`test -f ${path}`);
    return r.exitCode === 0 ? this.live.download(path) : null;
  }

  /**
   * The exit code a command left in `path` (null when it left none). It is read with `cat` through the sandbox's command path,
   * bounded by the step's time, so a read the server cannot take backs off and reads again: a blip, or a download that fails,
   * does not fail the step. A file that is missing reads as no code.
   */
  async recordedExit(path: string): Promise<number | null> {
    const found = await this.poll(this.assignment.kind, "after an Orchestrator restart", async (remainingS) => {
      const read = await this.sh(
        `cat ${claude.shellQuote(path)}`,
        null,
        Math.min(EXIT_POLL_TIMEOUT_S, remainingS),
        remainingS,
      );
      const text = read.exitCode === 0 ? read.stdout.trim() : "";
      return { exit: /^\d+$/.test(text) ? Number(text) : null };
    });
    return found.exit;
  }

  /**
   * Run the step's agent (Claude Code or `agy`); store the redacted transcript; return a typed StepAgentOutcome.
   * `prompt` is the step's rendered stage prompt; the core adds the step protocol.
   * Continuing a session (`--continue`) is enabled automatically when restored from a snapshot or on `round > 1`.
   * If the Worker submits an Approval request or Question, the sandbox is snapshotted and released here before returning `wait`.
   */
  async claude(prompt: string, opts: AgentTurnOptions = {}): Promise<StepAgentOutcome> {
    const { kind, model, provider } = this.assignment;
    const role = RECORD_ROLE[kind];
    const round = opts.round ?? 1;
    const resume = opts.continueSession ?? (this.restored || round > 1);
    // Claude's turn removes the previous result itself, after it writes its pid file; `agy` removes it here first.
    if (resume && provider === "agy") await this.sh(`rm -f ${claude.RESULT_FILE}`);
    const timeout = Math.max(300, this.remainingS() - 120);
    const fullPrompt = claude.prompt(prompt, kind);

    let r: CommandResult;
    let transcriptFile: string;
    let stderrFile: string;
    if (provider === "agy") {
      const authPath = this.credentials.agyAuthFile();
      if (!existsSync(authPath)) {
        throw new StepFailure(`agy OAuth token file not found at ${authPath} (set FACTORY_AGY_AUTH_FILE)`);
      }
      await this.upload(agy.SANDBOX_AUTH_STAGE, readFileSync(authPath), 644);
      const staged = await this.sh(
        `mkdir -p "$HOME/.gemini/antigravity-cli" && ` +
          `cp ${claude.shellQuote(agy.SANDBOX_AUTH_STAGE)} "$HOME/${agy.SANDBOX_AUTH_REL}" && ` +
          `chmod 600 "$HOME/${agy.SANDBOX_AUTH_REL}" && rm -f ${claude.shellQuote(agy.SANDBOX_AUTH_STAGE)}`,
        null,
        60,
      );
      if (staged.exitCode !== 0) {
        await this.sh(
          `rm -f ${claude.shellQuote(agy.SANDBOX_AUTH_STAGE)} "$HOME/${agy.SANDBOX_AUTH_REL}"`,
          null,
          30,
        ).catch(() => undefined);
        throw new StepFailure(`${kind}: failed to stage agy auth: ${tail(staged.stderr, 300)}`);
      }
      try {
        r = await this.sh(agy.command(fullPrompt, model, this.assignment.effort, resume), agy.env(), timeout);
      } finally {
        await this.sh(
          `rm -f ${claude.shellQuote(agy.SANDBOX_AUTH_STAGE)} "$HOME/${agy.SANDBOX_AUTH_REL}"`,
          null,
          30,
        ).catch(() => undefined);
      }
      transcriptFile = agy.TRANSCRIPT_FILE;
      stderrFile = agy.STDERR_FILE;
    } else {
      const gateway = this.credentials.claudeGateway?.();
      const token = this.credentials.claudeOauthToken() ?? "";
      if (!gateway && !token) throw new StepFailure("CLAUDE_CODE_OAUTH_TOKEN is not set");
      // After a re-attach the first call settles the latest turn instead of launching one, and relaunches an agent that died.
      let latest: SettledTurn = { kind: "none" };
      if (this.attachPending) {
        latest = await this.settle(kind);
        this.attachPending = false;
      }
      // The relaunch that ran to completion: its result is the turn's outcome, as a launch's is.
      let relaunched: CommandResult | null = null;
      // Relaunches this call started. The bound counts them as well as the relaunch files, so it holds even when a
      // relaunch's shell wrote no file; a dead turn's output is kept once, however many of its relaunches fail.
      let attempts = 0;
      let keptTurn = 0;
      while (latest.kind === "dead") {
        const dead = latest;
        // The dead turn's processes are stopped first, so no agent runs beside the relaunched one. Its output is kept before
        // the relaunch truncates the transcript, or before the step fails.
        await this.stopTurn(kind, dead.turn);
        if (keptTurn !== dead.turn) {
          await this.keepOutput();
          keptTurn = dead.turn;
        }
        if (Math.max(dead.relaunches, attempts) >= MAX_RELAUNCHES) {
          throw new StepFailure(`${kind}: the agent died again after it was relaunched twice`);
        }
        if (opts.restartPrompt === undefined) throw new StepFailure(`${kind}: the agent died inside its sandbox`);
        if (this.remainingS() <= 0) {
          throw new StepFailure(`${kind}: the step's time is spent, so the dead agent is not relaunched`);
        }
        attempts++;
        // The relaunch continues the session of the agent that died, with the restart prompt.
        this.turns = dead.turn;
        const relaunch = claude.turnFiles(this.step.id, ++this.turns);
        let completed: CommandResult | null;
        try {
          completed = await this.sh(
            claude.command(
              claude.prompt(opts.restartPrompt, kind),
              model,
              relaunch,
              undefined,
              this.assignment.effort,
              true,
              {
                stepId: this.step.id,
                number: dead.relaunches + 1,
              },
            ),
            claude.env(token, gateway),
            Math.max(300, this.remainingS() - 120),
          );
        } catch (error) {
          // The call dropped, not the agent: its turn is settled as it stands.
          if (!(error instanceof SandboxTransportError)) throw error;
          completed = null;
        }
        // A call that returns a shell's own exit code ended its wrapper normally: that result is the turn's outcome, and a
        // missing exit-code file is not a reason to relaunch again. Any other code (OpenSandbox's -1 and 127, a signal) or a
        // dropped call says nothing of the agent: its turn is settled from its files, and only an exited turn is final.
        if (completed !== null && claude.isWrapperExit(completed.exitCode)) {
          const started = await this.poll(
            kind,
            "after its relaunch",
            (budgetS) => this.latestTurn(kind, budgetS),
            POST_RELAUNCH_GRACE_S,
          );
          if (turnNumber(started) !== this.turns) {
            throw new StepFailure(`${kind}: the agent could not be relaunched: ${tail(completed.stderr, 300)}`);
          }
          relaunched = completed;
          break;
        }
        latest = await this.settle(kind);
        if (turnNumber(latest) === dead.turn) throw new StepFailure(`${kind}: the agent could not be relaunched`);
      }
      if (relaunched !== null) {
        r = relaunched;
      } else if (latest.kind === "exited") {
        // The agent ended while no Orchestrator watched it: its outcome is collected, and it is not launched again.
        this.turns = latest.turn;
        r = { exitCode: latest.exitCode, stdout: "", stderr: "" };
      } else {
        const number = ++this.turns;
        const turn = claude.turnFiles(this.step.id, number);
        let launched: CommandResult | null;
        try {
          launched = await this.sh(
            claude.command(fullPrompt, model, turn, undefined, this.assignment.effort, resume),
            claude.env(token, gateway),
            timeout,
          );
        } catch (error) {
          // The call dropped, not the agent: it goes on in the sandbox and leaves its exit code in the turn's exit file.
          if (!(error instanceof SandboxTransportError)) throw error;
          launched = null;
        }
        if (launched === null) r = await this.awaitExit(turn.exit, kind, "after its call dropped");
        else if (claude.isWrapperExit(launched.exitCode)) r = launched;
        else r = await this.settleLaunched(kind, number);
      }
      transcriptFile = claude.TRANSCRIPT_FILE;
      stderrFile = claude.STDERR_FILE;
    }

    const transcript = this.ctx.redactor.bytes((await this.fetch(transcriptFile)) ?? Buffer.alloc(0));
    const stderr = this.ctx.redactor.bytes((await this.fetch(stderrFile)) ?? Buffer.alloc(0));
    // Every session of the step goes to one transcript (and one stderr file), in order: the dashboard shows a step's
    // single transcript, with a "Finished" line after each session.
    const tpath = runDir(this.ctx, this.run.id, "transcripts", `${this.step.id}-${role}.jsonl`);
    const spath = runDir(this.ctx, this.run.id, "transcripts", `${this.step.id}-${role}.stderr.txt`);
    const appendTranscript = round > 1 || ((resume || this.turns > 1) && existsSync(tpath));
    writeOutput(tpath, transcript, appendTranscript);
    if (stderr.toString("latin1").trim()) writeOutput(spath, stderr, appendTranscript);
    const paths = existsSync(spath) ? [tpath, spath] : [tpath];
    const text = transcript.toString("utf8");
    const read = readTranscript(provider, text);
    for (const m of read.models) this.models.add(m);
    await this.ctx.db.updateStep(this.step.id, {
      provider,
      transcripts: paths,
      models_used: [...this.models].sort(codepointCompare),
    });
    const raw = await this.fetch(claude.RESULT_FILE);
    if (raw === null) {
      const fr = finalResult(read);
      throw new StepFailure(
        `${kind}: no result file (${provider} exit ${r.exitCode}; ${fr?.subtype ?? ""} ${cut(fr?.result ?? "", 200)}; ` +
          `stderr: ${tail(stderr.toString("utf8"), 300)})`,
      );
    }
    // A Claude turn whose shell exits non-zero may have failed before claude started (its setup), and then the result
    // file is an earlier turn's: it is not collected. `agy` keeps its own behavior.
    if (provider !== "agy" && r.exitCode !== 0) {
      throw new StepFailure(
        `${kind}: the agent's turn exited ${r.exitCode}; its result file is not used (stderr: ${tail(stderr.toString("utf8"), 300)})`,
      );
    }
    let result: unknown;
    try {
      result = JSON.parse(raw.toString("utf8"));
    } catch (error) {
      throw new StepFailure(`${kind}: result file is not JSON: ${(error as Error).message}`);
    }
    const waitSkill = waitSkillOf(result);
    if (waitSkill !== null) {
      const wait = parseWaitRequest(kind, waitSkill, result);
      const snapshotId = await this.snapshotAndRelease();
      return { kind: "wait", wait, snapshotId };
    }
    const validate = validator(this.ctx.cfg.schemaPath(`${kind}.result.schema.json`));
    if (!validate(result)) {
      const errors = [...(validate.errors ?? [])].sort((a, b) => codepointCompare(a.instancePath, b.instancePath));
      throw new StepFailure(
        `${kind}: result does not match its schema: ` +
          errors
            .slice(0, 5)
            .map((e) => `${errorPath(e) || "(root)"}: ${e.message}`)
            .join("; "),
      );
    }
    return { kind: "result", result: result as Dict };
  }
}
