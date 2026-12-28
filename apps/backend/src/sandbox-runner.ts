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
import { assignmentFor, isTransitionRole, RECORD_ROLE, SCOPE_START_ROLE } from "./blueprint.js";
import type { StageAssignment } from "./blueprint.js";
import {
  FACTORY_MCP_COMMAND,
  FACTORY_MCP_CONFIG,
  FACTORY_MCP_DATA,
  FACTORY_MCP_SERVER,
  factoryMcpConfig,
  factoryRunSnapshot,
} from "./factory-read-tools.js";
import { DATA_DIR } from "./config.js";
import type { SandboxSpec, StageGate, Worker } from "./config.js";
import type {
  Clock,
  CommandResult,
  CommandStatus,
  HarnessCredentials,
  RestoreSandbox,
  RunOptions,
  SandboxClient,
  StepCtx,
} from "./ctx.js";
import { runningSinceS } from "./db.js";
import type { AgentCommand, Run, Step } from "./db.js";
import type { Workspace } from "./gitops.js";
import { SANDBOX_HOME, SANDBOX_PATH, SandboxTransportError, SandboxUnreachableError } from "./opensandbox.js";
import { getLogger } from "./log.js";
import { codepointCompare, isDir } from "./paths.js";
import { TarWriter } from "./tar.js";
import { finalResult, readTranscript } from "./transcript.js";
import { askingStep, gateReason, gateVerdicts, waitReplyForStage } from "./waits.js";
import type { GateWaitRequest } from "./waits.js";
import {
  inputsForStage,
  stageOutputInstructions,
  sessionScope,
  loadPreviousSessionSteps,
  ofsStage,
  readSessionTranscript,
} from "./worker-session.js";

type Dict = Record<string, any>;
const log = getLogger("factory.sandbox-runner");

/** The step could not produce a valid result (infrastructure or invalid output). */
export class StepFailure extends Error {
  override name = "StepFailure";
}

/** A Foreman choice that must escalate the run on the next tick. */
export class ForemanChoiceFailure extends StepFailure {}

/** The run moved on while this step ran; drop its effects. */
export class Superseded extends Error {
  override name = "Superseded";
}

/** The host's credentials: the subscription token from the environment, the agy token file from the host. */
export const HOST_CREDENTIALS: HarnessCredentials = {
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

/** How often a step reads the sandbox while it waits for its agent, and the longest wait between reads after transport errors. */
const POLL_MS = 5000;
const POLL_MAX_MS = 60_000;
/** The longest a single read may run on the sandbox (also bounded by the step's remaining time). */
const POLL_READ_TIMEOUT_S = 30;
/** How many times a dead agent is relaunched before its step fails. */
const MAX_RELAUNCHES = 2;
/**
 * The shortest time the last read of an agent's status may take once the step's time is spent: the agent's own timeout
 * ends it then, and that read says how it ended. It may run this far past the step's time.
 */
const FINAL_READ_GRACE_S = 10;

export const DONE_CHECK_OUTPUT = "/workspace/.factory/evidence/done-check-output.txt";
/** A command's exit code is kept next to its output, so a re-attached step does not run it again to learn it. */
export const DONE_CHECK_EXIT = "/workspace/.factory/evidence/done-check-exit.txt";
/** Written last by loadInputs: the sandbox holds every input and its runner's setup is done. */
const INPUTS_DONE = "/workspace/.factory/inputs.done";
const SESSION_TRANSCRIPT = "/workspace/.factory/session-transcript.jsonl";
const CLEAR_STAGE_INPUTS = `rm -rf /workspace/repo /workspace/.factory /workspace/schemas ${claude.shellQuote(SANDBOX_HOME + "/.claude/skills")}`;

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

const QuestionWaitSchema = z
  .object({
    skill: z.literal("question"),
    prompt: z.string().min(1),
    choices: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();

export type QuestionWaitRequest = z.infer<typeof QuestionWaitSchema>;
const GateSelectionSchema = z
  .object({
    skill: z.literal("gate"),
    gate: z.string().min(1),
    gate_verdicts: gateVerdicts.optional(),
    reask_reason: gateReason.optional(),
  })
  .strict();

export type WaitRequest = QuestionWaitRequest | GateWaitRequest;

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
  sessionSnapshot?: SessionSnapshot;
}

/** Owns a new snapshot until the Step's completion transfers it to the database. */
export class SessionSnapshot implements AsyncDisposable {
  private snapshotId: string | undefined;

  constructor(private readonly sandboxes: SandboxClient) {}

  get id(): string | undefined {
    return this.snapshotId;
  }

  async capture(sandbox: string): Promise<void> {
    this.snapshotId = await this.sandboxes.snapshot(sandbox);
  }

  recorded(): void {
    this.snapshotId = undefined;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    const snapshot = this.snapshotId;
    if (snapshot === undefined) return;
    try {
      await this.sandboxes.deleteSnapshot(snapshot);
    } catch (error) {
      log.warning(`could not discard unrecorded Worker session snapshot ${snapshot}: ${String(error)}`);
    }
  }
}

/** How an agent command ended: with its exit code, or dead (a signal ended it, or the sandbox's server lost it). */
type AgentEnd = { kind: "exited"; exitCode: number } | { kind: "dead" };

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
 * snapshot's. Only PATH can be set here. The agent's token travels on the command so no snapshot holds it.
 */
export function sandboxStart(
  cfg: StepCtx["cfg"],
  run: Pick<Run, "id">,
  step: Pick<Step, "id" | "state"> & Partial<Pick<Step, "role">>,
): RestoreSandbox {
  const { runner, worker } = assignmentFor(cfg, step.state, step.role);
  const spec = cfg.runner(runner, worker);
  const [uid, gid] = cfg.sandboxUser;
  return {
    env: spec.workspaceTools ? { PATH: `${SANDBOX_PATH}:/workspace/.tools/bin` } : {},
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

function waitSkillOf(value: unknown): "question" | "gate" | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const skill = (value as Record<string, unknown>).skill;
  return skill === "question" || skill === "gate" ? skill : null;
}

function parseQuestion(stageKind: string, raw: unknown): WaitRequest {
  if (stageKind === "grade") {
    throw new StepFailure("grade: wait requests are not allowed in GRADE");
  }
  const parsed = QuestionWaitSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join("/") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new StepFailure(`${stageKind}: invalid question wait request: ${detail}`);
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

  async startCommand(command: string, opts: RunOptions): Promise<string> {
    this.assertLive();
    return this.client.startCommand(this.sid, command, opts);
  }

  async commandStatus(commandId: string, abortS?: number): Promise<CommandStatus | null> {
    this.assertLive();
    return this.client.commandStatus(this.sid, commandId, abortS);
  }

  async interruptCommand(commandId: string): Promise<void> {
    this.assertLive();
    return this.client.interruptCommand(this.sid, commandId);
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

async function enterWorkerSandbox(
  ctx: StepCtx,
  run: Run,
  step: Step,
  image: string,
  opts: SandboxEntryOptions,
): Promise<{ live: LiveSandbox; sessionRestored: boolean; transcriptRecovery: boolean }> {
  const start = sandboxStart(ctx.cfg, run, step);
  const sandboxes = ctx.sandboxes;
  if (opts.adopt || opts.restoreFrom) {
    const sid = opts.adopt ?? (await sandboxes.restore(opts.restoreFrom!, start));
    return { live: new LiveSandbox(sid, sandboxes, true), sessionRestored: false, transcriptRecovery: false };
  }
  const scope = sessionScope(ctx, step);
  const previous = scope === undefined ? [] : await loadPreviousSessionSteps(ctx, step, scope);
  const snapshot = previous.findLast((prior) => prior.session_snapshot_id)?.session_snapshot_id;
  const [uid, gid] = ctx.cfg.sandboxUser;
  if (opts.reattach) {
    const live = new LiveSandbox(opts.reattach.sandbox, sandboxes, opts.reattach.restored);
    const transcriptRecovery =
      !live.restored &&
      previous.length > 0 &&
      (await live.run(`test -f ${SESSION_TRANSCRIPT}`, { uid, gid, timeoutS: 10 })).exitCode === 0;
    return { live, sessionRestored: Boolean(snapshot) && !transcriptRecovery, transcriptRecovery };
  }
  if (snapshot) {
    try {
      const sid = await sandboxes.restore(snapshot, start);
      return { live: new LiveSandbox(sid, sandboxes, false), sessionRestored: true, transcriptRecovery: false };
    } catch (error) {
      log.warning(`could not restore Worker session snapshot ${snapshot}: ${ctx.redactor.text(String(error))}`);
      await ensureCurrent(ctx, step);
    }
  }
  const transcript = previous.length > 0 ? await readSessionTranscript(previous) : null;
  const live = new LiveSandbox(await sandboxes.create({ ...start, image }), sandboxes, false);
  try {
    if (transcript !== null) {
      const prepared = await live.run(`mkdir -p ${dirname(SESSION_TRANSCRIPT)}`, { uid, gid, timeoutS: 10 });
      if (prepared.exitCode !== 0) throw new StepFailure("could not prepare the Worker session Transcript");
      await live.upload(SESSION_TRANSCRIPT, Buffer.from(transcript));
    }
  } catch (error) {
    await live.release();
    throw error;
  }
  return { live, sessionRestored: false, transcriptRecovery: transcript !== null };
}

/**
 * One sandbox for one step: one stage of the blueprint, or the core's Grading phase. Use with AgentSandbox.use().
 * Always holds a non-null LiveSandbox handle (fresh or restored from a snapshot). It runs what the step's stage
 * resolves to (blueprint.ts assignmentFor): its Worker, Runner and Skills. Satisfies ocr-review's ReviewSandbox.
 */
export class AgentSandbox {
  private readonly credentials: HarnessCredentials;
  /** Models of every agent session in this sandbox. */
  private models: Set<string>;
  /** The agent commands the step started, as recorded on the step: a new Orchestrator reads their status from it. */
  private commands: Array<AgentCommand>;
  /** A re-attached sandbox's first agent turn collects the step's latest agent command instead of starting one. */
  private attachPending: boolean;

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
    /** A completed inline Stage's session, distinct from a mid-Stage wait. */
    private readonly sessionRestored: boolean,
    readonly transcriptRecovery: boolean,
  ) {
    this.credentials = ctx.credentials ?? HOST_CREDENTIALS;
    this.models = new Set(step.models_used ?? []);
    this.commands = step.agent_commands;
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
   * finished loading them (their done-marker is in the sandbox), nor when its agent already began (an agent command is
   * recorded on the step). Setup that an Orchestrator restart interrupted leaves neither: they load again.
   */
  async needsInputs(): Promise<boolean> {
    if (this.restored) return false;
    if (!this.reattached) return true;
    if (this.agentBegan()) return false;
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
  agentBegan(): boolean {
    return this.attachPending && this.assignment.provider !== "agy" && this.commands.length > 0;
  }

  /**
   * Create (or restore from snapshot, or adopt the one the engine restored) a sandbox and record its id on the step, fenced. A run that moved on
   * before creation gets no sandbox; one that moved on or whose step left `running` during creation loses the
   * sandbox at once. Either way this throws Superseded.
   */
  static async enter(ctx: StepCtx, run: Run, step: Step, opts: SandboxEntryOptions = {}): Promise<AgentSandbox> {
    const timer = clock(ctx.clock);
    let startedMs = timer.now();
    const assignment = assignmentFor(ctx.cfg, step.state, step.role);
    const worker = assignment.worker === null ? undefined : ctx.cfg.workers.get(assignment.worker);
    const spec = ctx.cfg.runner(assignment.runner, assignment.worker);
    const [uid, gid] = ctx.cfg.sandboxUser;

    await ensureCurrent(ctx, step);
    const { reattach } = opts;
    const { live, sessionRestored, transcriptRecovery } = await enterWorkerSandbox(ctx, run, step, spec.image, opts);
    if (reattach) {
      const enteredAt =
        isTransitionRole(step.role) || step.follow_up_id ? (step.started_at ?? step.created_at) : run.state_entered_at;
      startedMs = timer.now() - (await runningSinceS((from, to) => ctx.db.downtimeS(from, to), enteredAt)) * 1000;
    }
    try {
      if (!reattach && sessionRestored) {
        const reset = await live.run(CLEAR_STAGE_INPUTS, { uid, gid, timeoutS: 60 });
        if (reset.exitCode !== 0) throw new StepFailure("could not clear the previous Stage's inputs");
      }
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
      sessionRestored,
      transcriptRecovery,
    );
  }

  private choiceDriver(): string {
    return this.assignment.workerRole === "foreman" ? "Foreman" : "Scope driver";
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
      const result = await fn(sb);
      if (opts.sessionSnapshot && sessionScope(ctx, step) !== undefined && !sb.live.isReleased) {
        await ensureCurrent(ctx, step);
        await opts.sessionSnapshot.capture(sb.sid);
      }
      return result;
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
   * step has finished, so the snapshot goes too and the run's wait record (snapshot and reply) clears while the run is still in that visit. A step that throws keeps the snapshot:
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
    if (!(await ctx.db.clearWait(run.id, run.state_seq, snapshotId)))
      throw new Error(`run ${run.id} moved on while its step resumed from snapshot ${snapshotId}`);
    await ctx.sandboxes.deleteSnapshot(snapshotId);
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
    const { kind } = this.assignment;
    const receivesFeedback =
      kind === "implement" ||
      kind === "stage" ||
      (this.step.role === SCOPE_START_ROLE && this.run.feedback?.scopeEntry === true);
    const feedback =
      receivesFeedback && this.run.feedback && this.run.feedback.source !== "wait"
        ? { "feedback.json": this.run.feedback }
        : {};
    const files = { ...feedback, ...inputs, ...(await inputsForStage(this.ctx, this.step)) };
    const entries = new Map(
      Object.entries(files).map(
        ([name, value]) => [`workspace/.factory/${name}`, Buffer.from(jsonIndent(value))] as const,
      ),
    );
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
    // Risk review gets a fresh, empty working directory. No checkout, setup hook or author session.
    if (kind === "risk") {
      const created = await this.sh("mkdir -p /workspace/repo");
      if (created.exitCode !== 0) throw new StepFailure("Cannot prepare the independent review directory");
    }
    for (const cmd of this.run.ticket.source === "question" || kind === "risk" ? [] : this.spec.setup) {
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

  private async prepareFactoryMcp(): Promise<{ config?: string; agyRegistrationAttempted: boolean }> {
    let agyRegistrationAttempted = false;
    try {
      if (this.agentBegan()) {
        // A re-attached turn may still be using its original snapshot.
        const config = (await this.fetch(FACTORY_MCP_CONFIG)) ? FACTORY_MCP_CONFIG : undefined;
        return { config, agyRegistrationAttempted };
      }
      await this.putInputs({
        "factory-read-server.mjs": readFileSync(join(this.ctx.cfg.coreDir, "dist/factory-read-server.mjs"), "utf8"),
        "factory-runs.json": JSON.stringify(await factoryRunSnapshot(this.ctx)),
        "factory-mcp.json": JSON.stringify(factoryMcpConfig),
      });
      if (this.assignment.provider === "agy") {
        agyRegistrationAttempted = true;
        const added = await this.sh(
          `agy mcp add factory ${FACTORY_MCP_COMMAND} ${FACTORY_MCP_SERVER} ${FACTORY_MCP_DATA}`,
          agy.env(),
        );
        if (added.exitCode !== 0) throw new Error("agy refused MCP registration");
        return { agyRegistrationAttempted };
      }
      return { config: FACTORY_MCP_CONFIG, agyRegistrationAttempted };
    } catch (error) {
      log.warning(`Foreman turn proceeding without factory read tools: ${this.ctx.redactor.text(String(error))}`);
      return { agyRegistrationAttempted };
    }
  }

  private async withFactoryMcp<T>(turn: (config?: string) => Promise<T>): Promise<T> {
    const blueprint = this.ctx.cfg.blueprint;
    if (!this.step.follow_up_id || !blueprint || this.assignment.worker !== blueprint.worker) {
      return turn();
    }
    const { config, agyRegistrationAttempted } = await this.prepareFactoryMcp();
    try {
      return await turn(config);
    } finally {
      await this.clearFactoryMcp(agyRegistrationAttempted);
    }
  }

  private async clearFactoryMcp(removeAgyRegistration: boolean): Promise<void> {
    const results = await Promise.allSettled([
      ...(removeAgyRegistration ? [this.sh("agy mcp remove factory", agy.env())] : []),
      this.sh(`rm -f ${FACTORY_MCP_CONFIG} ${FACTORY_MCP_SERVER} ${FACTORY_MCP_DATA}`),
    ]);
    if (results.some((result) => result.status === "rejected" || result.value.exitCode !== 0)) {
      log.warning("could not completely clean up factory read tools");
    }
  }

  /** Seconds left of the step's state timeout. */
  remainingS(): number {
    return this.ctx.cfg.timeoutS(this.step.state) - (clock(this.ctx.clock).now() - this.startedMs) / 1000;
  }

  /**
   * Read the sandbox until `read` returns a value (null: not yet), every 5 s, within the step's remaining time. A read the
   * server cannot take (an OpenSandbox restart, a dropped connection) backs off and reads again. Any other error, such as HTTP 404 for a
   * sandbox that is gone, ends the wait at once. When the step's time is spent, the wait fails: `after` says how it began.
   * With a `graceS`, each read asks for at least `graceS` seconds, however little of the step's time is left, and the spent
   * time still allows one read: an agent that ended is not lost to the clock. Without it, a read never asks for more than
   * the step has left.
   */
  private async poll<Value>(
    kind: string,
    after: string,
    read: (budgetS: number) => Promise<Value | null>,
    graceS = 0,
  ): Promise<Value> {
    const timer = clock(this.ctx.clock);
    let wait = POLL_MS;
    let graced = false;
    for (;;) {
      // The remaining time is read again for each poll: a read that was slow has used some of it.
      const remainingS = this.remainingS();
      if (remainingS <= 0) {
        if (graceS === 0 || graced) {
          if (kind === "transition") throw new ForemanChoiceFailure(`The ${this.choiceDriver()}'s choice timed out`);
          throw new StepFailure(`${kind}: timed out waiting for the agent${after === "" ? "" : ` ${after}`}`);
        }
        graced = true;
      }
      try {
        const value = await read(Math.max(remainingS, graceS));
        if (value !== null) return value;
        wait = POLL_MS;
      } catch (error) {
        if (!(error instanceof SandboxTransportError || error instanceof SandboxUnreachableError)) throw error;
        wait = Math.min(wait * 2, POLL_MAX_MS);
      }
      // Sleep no longer than the step's time left; when none is left, the next look ends the wait.
      const leftMs = this.remainingS() * 1000;
      if (leftMs > 0) await timer.sleep(Math.min(wait, leftMs));
    }
  }

  /**
   * Run one Claude turn as a background command and wait for its exit code. After a re-attach, the first call collects the
   * step's latest agent command instead of starting one. A re-attached step's agent that died is relaunched in the same
   * sandbox, its session continued with the restart prompt, at most twice for the step; anywhere else a dead agent fails it.
   */
  private async claudeTurn(
    prompt: string,
    resume: boolean,
    envs: Record<string, string>,
    restartPrompt: string | undefined,
    mcpConfig?: string,
  ): Promise<number> {
    const { kind } = this.assignment;
    const latest = this.commands.at(-1);
    const collect = this.attachPending && latest !== undefined;
    this.attachPending = false;
    let command = collect
      ? latest
      : await this.startAgent(prompt, resume, envs, { turn: (latest?.turn ?? 0) + 1, mcpConfig });
    let end = await this.awaitAgent(command, collect ? "after an Orchestrator restart" : "");
    while (end.kind === "dead") {
      if (!this.reattached) throw new StepFailure(`${kind}: the agent's turn ended without an exit code`);
      // A relaunch truncates the transcript: the dead command's output is kept first, also when the step fails here.
      await this.keepOutput();
      const relaunches = this.commands.filter((entry) => entry.relaunch > 0).length;
      if (relaunches >= MAX_RELAUNCHES) {
        throw new StepFailure(`${kind}: the agent died again after it was relaunched twice`);
      }
      if (restartPrompt === undefined) throw new StepFailure(`${kind}: the agent died inside its sandbox`);
      if (this.remainingS() <= 0) {
        throw new StepFailure(`${kind}: the step's time is spent, so the dead agent is not relaunched`);
      }
      command = await this.startAgent(this.resultPrompt(restartPrompt), true, envs, {
        turn: command.turn,
        relaunch: relaunches + 1,
        mcpConfig,
      });
      end = await this.awaitAgent(command, "after its relaunch");
    }
    return end.exitCode;
  }

  /**
   * Start the agent as a background command. Its entry is recorded on the step before the start, and its id right after
   * it: a start whose call dropped leaves an entry with no id, which a later re-attach refuses, so no second agent is
   * started beside one that may run. A start the fence refuses (the run moved on) does not start, or is interrupted.
   */
  private async startAgent(
    prompt: string,
    resume: boolean,
    envs: Record<string, string>,
    { turn, relaunch = 0, mcpConfig }: { turn: number; relaunch?: number; mcpConfig?: string },
  ): Promise<AgentCommand> {
    const { kind, model, effort } = this.assignment;
    const earlier = this.commands;
    await this.recordCommands([...earlier, { id: null, turn, relaunch }]);
    let id: string;
    try {
      id = await this.live.startCommand(claude.command(prompt, model, undefined, effort, resume, mcpConfig), {
        uid: this.uid,
        gid: this.gid,
        envs,
        cwd: "/workspace/repo",
        // A backstop for a leaked process: `poll` bounds the wait by the step's time, so execd must not end the agent before.
        timeoutS: Math.max(this.remainingS(), 0) + FINAL_READ_GRACE_S,
      });
    } catch (error) {
      if (!(error instanceof SandboxTransportError)) throw error;
      throw new StepFailure(`${kind}: the agent's start call dropped before its command id was known`);
    }
    const started = { id, turn, relaunch };
    try {
      await this.recordCommands([...earlier, started]);
    } catch (error) {
      await this.live.interruptCommand(id).catch(() => undefined);
      throw error;
    }
    return started;
  }

  /** Record the step's agent commands, fenced: a run that moved on refuses them (Superseded). */
  private async recordCommands(commands: Array<AgentCommand>): Promise<void> {
    if (!(await this.ctx.db.recordAgentCommands(this.step, commands))) {
      await ensureCurrent(this.ctx, this.step);
      throw new Superseded(`step ${this.step.id} is no longer running`);
    }
    this.commands = commands;
  }

  /**
   * Wait for an agent command to end: read its status every 5 s within the step's time (see `poll`). A status with an exit
   * code of 0 or more is how the agent ended; a signal's -1 is a dead agent. A command the sandbox's server does not know
   * (HTTP 404) fails the step: an execd that forgot it may leave its process running, so the sandbox is deleted, not reused.
   */
  private async awaitAgent(command: AgentCommand, after: string): Promise<AgentEnd> {
    const { kind } = this.assignment;
    const { id } = command;
    if (id === null) throw new StepFailure(`${kind}: the agent's command started with no id recorded`);
    const read = async (budgetS: number): Promise<AgentEnd | null> => {
      const status = await this.live.commandStatus(id, Math.min(POLL_READ_TIMEOUT_S, budgetS));
      if (status === null)
        throw new StepFailure(`${kind}: the sandbox's server does not know the agent's command ${id}`);
      if (status.running) return null;
      const exitCode = status.exitCode ?? -1;
      return exitCode >= 0 ? { kind: "exited", exitCode } : { kind: "dead" };
    };
    return this.poll(kind, after, read, FINAL_READ_GRACE_S);
  }

  /**
   * Keep the output of a dead agent before it is relaunched, and record it on the step now: a step that fails after this
   * still shows its transcript and models. The step's one transcript holds every session. The sandbox's copy goes once kept,
   * so a relaunch that fails before Claude starts, or a later re-attach of the same dead agent, keeps it only once.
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
    await this.sh(`rm -f ${claude.TRANSCRIPT_FILE} ${claude.STDERR_FILE}`);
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
        Math.min(POLL_READ_TIMEOUT_S, remainingS),
        remainingS,
      );
      const text = read.exitCode === 0 ? read.stdout.trim() : "";
      return { exit: /^\d+$/.test(text) ? Number(text) : null };
    });
    return found.exit;
  }

  private resumedWaitReply() {
    if (!this.restored) return null;
    return waitReplyForStage(this.run.wait_snapshot_id, this.run.feedback, this.step.state);
  }

  private availableGates(): Array<StageGate> {
    if (this.assignment.kind === "transition" || this.assignment.kind === "followup") return [];
    const stage = ofsStage(this.ctx, this.step.state);
    const answered = this.resumedWaitReply()?.gates ?? {};
    return (stage?.gates ?? []).filter(({ name }) => !Object.hasOwn(answered, this.ctx.redactor.text(name)));
  }

  private resultPrompt(prompt: string): string {
    const gates = this.availableGates();
    const instructions = gates.length > 0 ? this.ctx.cfg.emit("stage-gates-prompt", this.run, { gates }) : "";
    const body = instructions ? `${prompt}\n\n${instructions}` : prompt;
    return claude.prompt(body, this.assignment.kind, this.declaresOutputs());
  }

  private readGateVerdicts(value: unknown, available: Array<StageGate>, opening?: string) {
    const conditional = available.filter(({ when }) => when !== undefined);
    if (conditional.length === 0 && value === undefined) return undefined;
    const parsed = gateVerdicts.safeParse(value);
    const byName = new Map(parsed.success ? parsed.data.map((verdict) => [verdict.name, verdict]) : []);
    if (
      !parsed.success ||
      parsed.data.length !== conditional.length ||
      conditional.some(({ name }) => byName.get(name)?.opened !== (name === opening))
    ) {
      throw new StepFailure(
        `${this.assignment.kind}: gate_verdicts must record one verdict per unanswered conditional Gate, with opened and a one-line reason`,
      );
    }
    return parsed.data;
  }

  private async openGate(wait: GateWaitRequest): Promise<Extract<StepAgentOutcome, { kind: "wait" }>> {
    return { kind: "wait", wait, snapshotId: await this.snapshotAndRelease() };
  }

  private async selectGate(raw: unknown): Promise<Extract<StepAgentOutcome, { kind: "wait" }>> {
    const choice = GateSelectionSchema.safeParse(raw);
    if (!choice.success) throw new StepFailure(`${this.assignment.kind}: invalid Gate request`);

    const available = this.availableGates();
    const { gate: name, gate_verdicts: verdicts, reask_reason } = choice.data;
    const reasking = reask_reason !== undefined;
    const answered = this.resumedWaitReply()?.gate?.name;
    const gate = reasking
      ? ofsStage(this.ctx, this.step.state)?.gates?.find(
          ({ name: declared }) => declared === name && this.ctx.redactor.text(declared) === answered,
        )
      : available.find(({ name: declared, when }) => declared === name && when !== undefined);
    if (!gate || this.assignment.kind === "transition") {
      throw new StepFailure(
        `${this.assignment.kind}: select an unanswered conditional Gate or re-ask the Gate just answered`,
      );
    }

    const evaluations = this.readGateVerdicts(verdicts, available, reasking ? undefined : name);
    const previous = reasking
      ? askingStep(await this.ctx.db.stepsForRun(this.run.id), "AWAIT_GATE")?.outcome?.pending_result
      : undefined;
    return this.openGate({
      skill: "gate",
      gate: name,
      prompt: gate.prompt,
      outputs: gate.outputs,
      ...(evaluations === undefined ? {} : { gate_verdicts: evaluations }),
      ...(reasking ? { reask_reason } : {}),
      ...(previous === undefined ? {} : { pending_result: previous }),
    });
  }

  async completionGate(result: Dict): Promise<Extract<StepAgentOutcome, { kind: "wait" }> | null> {
    const gate = this.availableGates().find(({ when }) => when === undefined);
    if (!gate) return null;
    const { gate_verdicts, ...pending_result } = result;
    return this.openGate({
      skill: "gate",
      gate: gate.name,
      prompt: gate.prompt,
      outputs: gate.outputs,
      pending_result,
      ...(gate_verdicts === undefined ? {} : { gate_verdicts }),
    });
  }

  private declaresOutputs(): boolean {
    const stage = ofsStage(this.ctx, this.step.state);
    return (
      this.assignment.kind !== "transition" &&
      this.assignment.kind !== "followup" &&
      stage !== undefined &&
      stageOutputInstructions(this.ctx.cfg.blueprint!, stage) !== undefined
    );
  }

  private async runAgentTurn(
    prompt: string,
    resume: boolean,
    restartPrompt: string | undefined,
    mcpConfig?: string,
  ): Promise<{ result: CommandResult; transcriptFile: string; stderrFile: string }> {
    const { kind, model, effort, provider } = this.assignment;
    if (provider === "agy") {
      const timeout = Math.max(300, this.remainingS() - 120);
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
        const result = await this.sh(agy.command(prompt, model, effort, resume), agy.env(), timeout);
        return { result, transcriptFile: agy.TRANSCRIPT_FILE, stderrFile: agy.STDERR_FILE };
      } finally {
        await this.sh(
          `rm -f ${claude.shellQuote(agy.SANDBOX_AUTH_STAGE)} "$HOME/${agy.SANDBOX_AUTH_REL}"`,
          null,
          30,
        ).catch(() => undefined);
      }
    }
    const gateway = this.credentials.claudeGateway?.();
    const token = this.credentials.claudeOauthToken() ?? "";
    if (!gateway && !token) throw new StepFailure("CLAUDE_CODE_OAUTH_TOKEN is not set");
    const exitCode = await this.claudeTurn(prompt, resume, claude.env(token, gateway), restartPrompt, mcpConfig);
    return {
      result: { exitCode, stdout: "", stderr: "" },
      transcriptFile: claude.TRANSCRIPT_FILE,
      stderrFile: claude.STDERR_FILE,
    };
  }

  /**
   * Run the step's agent (Claude Code or `agy`); store the redacted transcript; return a typed StepAgentOutcome.
   * `prompt` is the step's rendered stage prompt; the core adds the step protocol.
   * Continuing a session (`--continue`) is enabled automatically when restored from a snapshot or on `round > 1`.
   * If the Worker submits a Gate or Question, the sandbox is snapshotted and released here before returning `wait`.
   */
  async claude(prompt: string, opts: AgentTurnOptions = {}): Promise<StepAgentOutcome> {
    const { kind, provider } = this.assignment;
    const role = RECORD_ROLE[kind];
    const round = opts.round ?? 1;
    const resume = opts.continueSession ?? (this.restored || this.sessionRestored || round > 1);
    // Claude's command removes the previous result itself; `agy` removes it here first.
    if (resume && provider === "agy") await this.sh(`rm -f ${claude.RESULT_FILE}`);
    const recovery =
      this.transcriptRecovery && !resume
        ? this.ctx.cfg.emit("session-recovery-prompt", this.run, { transcript: SESSION_TRANSCRIPT })
        : "";
    const fullPrompt = this.resultPrompt(recovery ? `${recovery}\n\n${prompt}` : prompt);

    const {
      result: r,
      transcriptFile,
      stderrFile,
    } = await this.withFactoryMcp((config) => this.runAgentTurn(fullPrompt, resume, opts.restartPrompt, config));
    const transcript = this.ctx.redactor.bytes((await this.fetch(transcriptFile)) ?? Buffer.alloc(0));
    const stderr = this.ctx.redactor.bytes((await this.fetch(stderrFile)) ?? Buffer.alloc(0));
    // Every session of the step goes to one transcript (and one stderr file), in order: the dashboard shows a step's
    // single transcript, with a "Finished" line after each session.
    const tpath = runDir(this.ctx, this.run.id, "transcripts", `${this.step.id}-${role}.jsonl`);
    const spath = runDir(this.ctx, this.run.id, "transcripts", `${this.step.id}-${role}.stderr.txt`);
    const appendTranscript = round > 1 || ((resume || this.commands.length > 1) && existsSync(tpath));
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
    // A Claude command that exits non-zero may have failed before claude started (its `rm -f`), and then the result file is
    // an earlier turn's: it is not collected. `agy` keeps its own behavior.
    if ((kind === "risk" || provider !== "agy") && r.exitCode !== 0) {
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
    if (kind === "risk" && waitSkill !== null) throw new StepFailure("Risk review must return ratings");
    if (waitSkill === "gate") return this.selectGate(result);
    if (waitSkill !== null) {
      if (kind === "followup") throw new StepFailure("a Foreman follow-up must return a reply");
      if (kind === "transition") {
        const reason = `The ${this.choiceDriver()} asked a Question during a Transition choice`;
        const question = QuestionWaitSchema.safeParse(result);
        const prompt = question.success ? this.ctx.redactor.text(question.data.prompt).trim().slice(0, 500) : "";
        throw new ForemanChoiceFailure(prompt ? `${reason}. ${prompt}` : reason);
      }
      const wait = parseQuestion(kind, result);
      const snapshotId = await this.snapshotAndRelease();
      return { kind: "wait", wait, snapshotId };
    }
    return { kind: "result", result: this.validateStageResult(result) };
  }

  private validateStageResult(result: unknown): Dict {
    const { kind } = this.assignment;
    const available = this.availableGates();
    const conditional = available.some(({ when }) => when !== undefined);
    const stageOutputs = this.declaresOutputs();
    const fields =
      (stageOutputs || conditional) && result !== null && typeof result === "object" && !Array.isArray(result)
        ? Object.fromEntries(
            Object.entries(result).filter(
              ([key]) => !(stageOutputs && key === "outputs") && !(conditional && key === "gate_verdicts"),
            ),
          )
        : result;
    const validate = validator(this.ctx.cfg.schemaPath(`${kind}.result.schema.json`));
    if (!validate(fields)) {
      const errors = [...(validate.errors ?? [])].sort((a, b) => codepointCompare(a.instancePath, b.instancePath));
      throw new StepFailure(
        `${kind}: result does not match its schema: ` +
          errors
            .slice(0, 5)
            .map((e) => `${errorPath(e) || "(root)"}: ${e.message}`)
            .join("; "),
      );
    }
    const outcome = result as Dict;
    if (conditional) outcome.gate_verdicts = this.readGateVerdicts(outcome.gate_verdicts, available);
    if (kind !== "transition" && ofsStage(this.ctx, this.step.state)) delete outcome.route;
    return outcome;
  }
}
