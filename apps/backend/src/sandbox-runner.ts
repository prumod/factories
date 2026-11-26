/**
 * The sandbox of one agent step. A step creates one OpenSandbox sandbox, loads its inputs, runs its agent
 * (Claude Code or agy) there, and deletes the sandbox when it ends. Every step that holds a sandbox is fenced:
 * a run that moved on refuses the sandbox's creation and keeps no sandbox for a step it no longer counts.
 *
 * steps.ts holds the step handlers that drive a sandbox; the engine reads the step rows this module writes.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv/dist/2020.js";

import * as agy from "./agy.js";
import * as claude from "./claude.js";
import { assignmentFor, RECORD_ROLE } from "./blueprint.js";
import type { StageAssignment } from "./blueprint.js";
import { DATA_DIR } from "./config.js";
import type { SandboxSpec, Worker } from "./config.js";
import type { Clock, CommandResult, ProviderCredentials, RestoreSandbox, StepCtx } from "./ctx.js";
import type { Run, Step } from "./db.js";
import type { Workspace } from "./gitops.js";
import { SANDBOX_HOME } from "./opensandbox.js";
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
  agyAuthFile: () => agy.resolveAuthFile(),
};

const REAL_CLOCK: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => { setTimeout(r, ms); }) };

/** The step's clock: the context's, or real time. */
export function clock(ctx: StepCtx): Clock {
  return ctx.clock ?? REAL_CLOCK;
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

export const DONE_CHECK_OUTPUT = "/workspace/.factory/evidence/done-check-output.txt";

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
  return JSON.stringify(v, null, 2).replaceAll(/[\u007f-￿]/g, (c) => String.raw`\u` + c.charCodeAt(0).toString(16).padStart(4, "0"));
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
  return e.instancePath.split("/").slice(1).map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~")).join("/");
}

/**
 * One fresh sandbox for one step: one stage of the blueprint, or the core's Grading phase. Use with AgentSandbox.use().
 * It runs what the step's stage resolves to (blueprint.ts assignmentFor): its Worker, Runner and Skills. Satisfies
 * ocr-review's ReviewSandbox.
 */
export class AgentSandbox {
  sid: string | null = null;
  readonly assignment: StageAssignment;
  /** The step's Worker; undefined for a stage with none. */
  readonly worker: Worker | undefined;
  readonly spec: SandboxSpec;
  readonly uid: number;
  readonly gid: number;
  private readonly credentials: ProviderCredentials;
  /** When the sandbox was created: the step's Claude Code sessions share its state's timeout from here. */
  private startedMs = 0;
  /** Models of every Claude Code session in this sandbox. */
  private models = new Set<string>();
  /** The sandbox was restored from a snapshot: its Claude Code turns continue the Worker's session. */
  private restored = false;

  constructor(readonly ctx: StepCtx, readonly run: Run, readonly step: Step) {
    this.assignment = assignmentFor(ctx.cfg, step.state);
    this.worker = this.assignment.worker === null ? undefined : ctx.cfg.workers.get(this.assignment.worker);
    this.spec = ctx.cfg.runner(this.assignment.runner);
    [this.uid, this.gid] = ctx.cfg.sandboxUser;
    this.credentials = ctx.credentials ?? HOST_CREDENTIALS;
  }

  /** Create the sandbox, run fn with it, and delete it afterwards (the Python context manager). */
  static async use<T>(ctx: StepCtx, run: Run, step: Step, fn: (sb: AgentSandbox) => Promise<T>): Promise<T> {
    const sb = new AgentSandbox(ctx, run, step);
    await sb.enter();
    try {
      return await fn(sb);
    } finally {
      await sb.exit();
    }
  }

  /**
   * Restore a paused step's sandbox from its snapshot, run fn with it, and delete the sandbox afterwards. When fn returns, the
   * step has finished, so the snapshot goes too. A step that throws keeps the snapshot: a retry restores from it.
   */
  static async resume<T>(ctx: StepCtx, run: Run, step: Step, snapshotId: string, fn: (sb: AgentSandbox) => Promise<T>): Promise<T> {
    const sb = new AgentSandbox(ctx, run, step);
    await sb.restore(snapshotId);
    let out: T;
    try {
      out = await fn(sb);
    } finally {
      await sb.exit();
    }
    await ctx.sandboxes.deleteSnapshot(snapshotId);
    await ctx.db.updateRun(run.id, { wait_snapshot_id: null });
    return out;
  }

  /**
   * Pause the step for a wait: snapshot its sandbox, keep the snapshot's id on the run (the wait record), and delete the
   * sandbox. The Worker's process has already ended, since the step's Claude Code command returns before this runs.
   */
  async pause(): Promise<string> {
    if (this.sid === null) throw new StepFailure(`step ${this.step.id} has no sandbox to pause`);
    const snapshot = await this.ctx.sandboxes.snapshot(this.sid);
    try {
      await ensureCurrent(this.ctx, this.step);
      await this.ctx.db.updateRun(this.run.id, { wait_snapshot_id: snapshot });
    } catch (error) {
      await this.ctx.sandboxes.deleteSnapshot(snapshot);
      throw error;
    }
    await this.exit();
    return snapshot;
  }

  /** The create arguments of this step's sandbox: everything but its start (an image, or a snapshot to restore). */
  private startOptions(): RestoreSandbox {
    const sb = this.spec;
    return {
      env: {},
      uid: this.uid,
      gid: this.gid,
      home: SANDBOX_HOME,
      metadata: {
        factory: this.ctx.cfg.name,
        ...(this.ctx.cfg.environment ? { "factory-env": this.ctx.cfg.environment } : {}),
        "factory-run": this.run.id,
        "factory-step": this.step.id,
      },
      egressAllow: sb.egress,
      cpu: sb.cpu,
      memory: sb.memory,
      timeoutS: this.ctx.cfg.timeoutS(this.step.state) + 600,
    };
  }

  /**
   * Create the sandbox and record its id on the step, fenced. A run that moved on before the creation gets no sandbox;
   * one that moved on during it loses the sandbox at once. Either way the step throws Superseded.
   */
  async enter(): Promise<void> {
    this.startedMs = clock(this.ctx).now();
    await ensureCurrent(this.ctx, this.step);
    await this.adopt(await this.ctx.sandboxes.create({ ...this.startOptions(), image: this.spec.image }));
  }

  /** Restore the paused step's sandbox from its snapshot, fenced as enter() is. The step's Claude Code session continues. */
  async restore(snapshotId: string): Promise<void> {
    this.startedMs = clock(this.ctx).now();
    this.restored = true;
    await ensureCurrent(this.ctx, this.step);
    await this.adopt(await this.ctx.sandboxes.restore(snapshotId, this.startOptions()));
  }

  /** Keep a new sandbox on the step, fenced. A run that moved on meanwhile loses it at once. */
  private async adopt(sid: string): Promise<void> {
    this.sid = sid;
    try {
      await this.ctx.db.updateStep(this.step.id, { sandbox_id: sid });
      await ensureCurrent(this.ctx, this.step);
    } catch (error) {
      await this.exit();
      throw error;
    }
  }

  async exit(): Promise<void> {
    const sid = this.sid;
    if (sid === null) return;
    this.sid = null;
    await this.ctx.sandboxes.delete(sid);
  }

  sh(command: string, envs: Record<string, string> | null = null, timeoutS = 600): Promise<CommandResult> {
    return this.ctx.sandboxes.run(this.sid!, command, { uid: this.uid, gid: this.gid, envs, timeoutS });
  }

  /** Upload a file into the sandbox. `mode` is the file's permission as execd reads it (decimal octal: 644, not 0o644). */
  upload(path: string, data: Uint8Array, mode?: number): Promise<void> {
    return this.ctx.sandboxes.upload(this.sid!, path, data, mode);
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
    await this.ctx.sandboxes.upload(this.sid!, "/workspace/.factory-input.tgz", buildTar(entries, dirs));
    let r = await this.sh(
      "tar -xzf /workspace/.factory-input.tgz -C / --no-same-owner && rm -f /workspace/.factory-input.tgz && " +
        "mkdir -p /workspace/.factory/evidence && git config --global --add safe.directory '*'",
    );
    if (r.exitCode !== 0) throw new StepFailure(`could not load inputs into sandbox: ${tail(r.stderr, 400)}`);
    for (const cmd of this.spec.setup) {
      // runners/<name>.yaml setupCommands
      r = await this.sh(`cd /workspace/repo 2>/dev/null || cd /workspace; ${cmd}`, null, 900);
      if (r.exitCode !== 0) {
        throw new StepFailure(`runner ${this.assignment.runner} setup command failed (${r.exitCode}): ${tail(r.stderr, 400)}`);
      }
    }
  }

  /**
   * Write files into /workspace/.factory after commands of the repo have run in the sandbox. Removes first what
   * those commands may have left at these paths or as a result file, so the agent reads only the factory's inputs.
   */
  async putInputs(files: Record<string, string>): Promise<void> {
    const paths = Object.keys(files).map((name) => `/workspace/.factory/${name}`);
    const r = await this.sh(`rm -rf ${[...paths, claude.RESULT_FILE].join(" ")}`);
    if (r.exitCode !== 0) throw new StepFailure(`could not clear the sandbox inputs: ${tail(r.stderr, 400)}`);
    for (const [name, text] of Object.entries(files)) await this.upload(`/workspace/.factory/${name}`, Buffer.from(text));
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
    return this.ctx.cfg.timeoutS(this.step.state) - (clock(this.ctx).now() - this.startedMs) / 1000;
  }

  /** Run a verification command in /workspace/repo; its combined output goes to DONE_CHECK_OUTPUT. */
  async doneCheck(command: string): Promise<{ exitCode: number; output: string }> {
    const r = await this.sh(`cd /workspace/repo && (${command}) > ${DONE_CHECK_OUTPUT} 2>&1`, null, 900);
    const out = this.ctx.redactor.text(((await this.fetch(DONE_CHECK_OUTPUT)) ?? Buffer.alloc(0)).toString("utf8"));
    return { exitCode: r.exitCode, output: tail(out, 3000) };
  }

  async fetch(path: string): Promise<Buffer | null> {
    const r = await this.sh(`test -f ${path}`);
    return r.exitCode === 0 ? this.ctx.sandboxes.download(this.sid!, path) : null;
  }

  /** Run the step's agent (Claude Code or `agy`); store the redacted transcript; return the validated result. */
  /** `prompt` is the step's rendered stage prompt; the core adds the step protocol. */
  /** `round` > 1 continues the sandbox's last session (`--continue`) and needs a fresh result file. */
  async claude(prompt: string, round = 1): Promise<Dict> {
    const { kind, model, provider } = this.assignment;
    const role = RECORD_ROLE[kind];
    const resume = round > 1 || this.restored;
    if (resume) await this.sh(`rm -f ${claude.RESULT_FILE}`);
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
        await this.sh(`rm -f ${claude.shellQuote(agy.SANDBOX_AUTH_STAGE)} "$HOME/${agy.SANDBOX_AUTH_REL}"`, null, 30).catch(() => undefined);
        throw new StepFailure(`${kind}: failed to stage agy auth: ${tail(staged.stderr, 300)}`);
      }
      try {
        r = await this.sh(agy.command(fullPrompt, model, this.assignment.effort, resume), agy.env(), timeout);
      } finally {
        await this.sh(`rm -f ${claude.shellQuote(agy.SANDBOX_AUTH_STAGE)} "$HOME/${agy.SANDBOX_AUTH_REL}"`, null, 30).catch(() => undefined);
      }
      transcriptFile = agy.TRANSCRIPT_FILE;
      stderrFile = agy.STDERR_FILE;
    } else {
      const token = this.credentials.claudeOauthToken() ?? "";
      if (!token) throw new StepFailure("CLAUDE_CODE_OAUTH_TOKEN is not set");
      r = await this.sh(claude.command(fullPrompt, model, undefined, this.assignment.effort, resume), claude.env(token), timeout);
      transcriptFile = claude.TRANSCRIPT_FILE;
      stderrFile = claude.STDERR_FILE;
    }

    const transcript = this.ctx.redactor.bytes((await this.fetch(transcriptFile)) ?? Buffer.alloc(0));
    const stderr = this.ctx.redactor.bytes((await this.fetch(stderrFile)) ?? Buffer.alloc(0));
    // Every session of the step goes to one transcript (and one stderr file), in order: the dashboard shows a step's
    // single transcript, with a "Finished" line after each session.
    const tpath = runDir(this.ctx, this.run.id, "transcripts", `${this.step.id}-${role}.jsonl`);
    const spath = runDir(this.ctx, this.run.id, "transcripts", `${this.step.id}-${role}.stderr.txt`);
    (resume ? appendFileSync : writeFileSync)(tpath, transcript);
    if (stderr.toString("latin1").trim()) (resume && existsSync(spath) ? appendFileSync : writeFileSync)(spath, stderr);
    const paths = existsSync(spath) ? [tpath, spath] : [tpath];
    const text = transcript.toString("utf8");
    const read = readTranscript(provider, text);
    for (const m of read.models) this.models.add(m);
    await this.ctx.db.updateStep(this.step.id, { provider, transcripts: paths, models_used: [...this.models].sort(codepointCompare) });
    const raw = await this.fetch(claude.RESULT_FILE);
    if (raw === null) {
      const fr = finalResult(read);
      throw new StepFailure(
        `${kind}: no result file (${provider} exit ${r.exitCode}; ${fr?.subtype ?? ""} ${cut(fr?.result ?? "", 200)}; ` +
          `stderr: ${tail(stderr.toString("utf8"), 300)})`,
      );
    }
    let result: unknown;
    try {
      result = JSON.parse(raw.toString("utf8"));
    } catch (error) {
      throw new StepFailure(`${kind}: result file is not JSON: ${(error as Error).message}`);
    }
    const validate = validator(this.ctx.cfg.schemaPath(`${kind}.result.schema.json`));
    if (!validate(result)) {
      const errors = [...(validate.errors ?? [])].sort((a, b) => codepointCompare(a.instancePath, b.instancePath));
      throw new StepFailure(
        `${kind}: result does not match its schema: ` + errors.slice(0, 5).map((e) => `${errorPath(e) || "(root)"}: ${e.message}`).join("; "),
      );
    }
    return result as Dict;
  }
}
