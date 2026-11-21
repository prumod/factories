/**
 * Step handlers (orchestrator/steps.py). Each run state with work is one step; agent steps
 * run in a fresh OpenSandbox sandbox that is destroyed when the step ends.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";

import { withOperatorComments } from "./adapters/intake.js";
import * as agy from "./agy.js";
import * as claude from "./claude.js";
import { DATA_DIR, STATE_AGENT, type Agent, type SandboxSpec } from "./config.js";
import type { Clock, CommandResult, StepCtx } from "./ctx.js";
import { now, type Run, type StakeAttachment, type StakeGrade, type Step } from "./db.js";
import { GitError, issueBranch, PolicyError, Workspace } from "./gitops.js";
import { getLogger } from "./log.js";
import { runOcrReview, type ShadowReviewResult } from "./ocr-review.js";
import { SANDBOX_HOME, SandboxError } from "./opensandbox.js";
import { redactJson } from "./redact.js";
import * as schedule from "./schedule.js";
import { codepointCompare, isDir, isFile } from "./paths.js";
import { redactStakeCheck, stakeContentHash } from "./stakes.js";
import * as tamper from "./tamper.js";
import { TarWriter } from "./tar.js";
import type { Lapse } from "./templates.js";
import { recordPullRequest, recordPush } from "./workspace-effects.js";

const log = getLogger("factory.steps");

type Dict = Record<string, any>;

/** The step could not produce a valid result (infrastructure or invalid output). */
export class StepFailure extends Error {
  override name = "StepFailure";
}

/** The run moved on while this step ran; drop its effects. */
export class Superseded extends Error {
  override name = "Superseded";
}

const REAL_CLOCK: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

function clock(ctx: StepCtx): Clock {
  return ctx.clock ?? REAL_CLOCK;
}

/** Python's s[:n] by code points. */
function cut(s: string, n: number): string {
  const cps = Array.from(s);
  return cps.length <= n ? s : cps.slice(0, n).join("");
}

/** Python's s[-n:] by code points. */
function tail(s: string, n: number): string {
  const cps = Array.from(s);
  return cps.length <= n ? s : cps.slice(cps.length - n).join("");
}

/** Python's str() of a value that may be None. */
function py(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  return String(v);
}

/** Python's dict.get(k, default): the default only when the key is missing (a None value stays None). */
function get(d: Dict, k: string, dflt: unknown): any {
  return Object.hasOwn(d, k) ? d[k] : dflt;
}

/** <dataDir>/runs/<run>/<parts...>; creates the directory (the parent when the last part names a file). */
export function runDir(ctx: StepCtx, runId: string, ...parts: string[]): string {
  const p = join(ctx.dataDir ?? DATA_DIR, "runs", runId, ...parts);
  const last = parts[parts.length - 1];
  mkdirSync(last !== undefined && last.includes(".") ? dirname(p) : p, { recursive: true });
  return p;
}

/** Throw Superseded when the run left the step's state (or re-entered it) while the step ran. */
export async function ensureCurrent(ctx: StepCtx, step: Step): Promise<void> {
  const run = (await ctx.db.getRun(step.run_id))!;
  if (run.state_seq !== step.state_seq || run.state !== step.state) {
    throw new Superseded(`run ${run.id} moved to ${run.state}`);
  }
}

export function workspace(ctx: StepCtx, run: Run): Workspace {
  const t = run.ticket;
  const repo = ctx.cfg.targetRepo;
  return new Workspace(run.id, repo, ctx.cfg.baseBranch, issueBranch(t.number, t.title), ctx.cfg.protectedPaths, {
    tokens: ctx.githubToken,
    dataDir: ctx.dataDir,
    remote: ctx.gitRemote ? ctx.gitRemote(repo) : undefined,
    authorEnv: ctx.cfg.gitAuthorEnv,
  });
}

/** The foreman's restated deliverable: the latest accepted TRIAGE outcome. */
export async function deliverable(ctx: StepCtx, run: Run): Promise<Dict> {
  const steps = await ctx.db.stepsForRun(run.id);
  for (const s of [...steps].reverse()) {
    if (s.state === "TRIAGE" && s.status === "succeeded" && (s.outcome || {}).decision === "accept") {
      return { deliverable: s.outcome!.deliverable, verification: s.outcome!.verification };
    }
  }
  return {};
}

/** The verification command of a deliverable, or null when its verification is a criterion for the reviewer. */
export function doneCheckCommand(d: Dict): string | null {
  const v = d.verification;
  return v !== null && typeof v === "object" && typeof v.run === "string" ? v.run : null;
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
function jsonIndent(v: unknown): string {
  return JSON.stringify(v, null, 2).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
const validators = new Map<string, ValidateFunction>();

function validator(path: string): ValidateFunction {
  let v = validators.get(path);
  if (!v) {
    v = ajv.compile(JSON.parse(readFileSync(path, "utf-8")));
    validators.set(path, v);
  }
  return v;
}

function errorPath(e: ErrorObject): string {
  return e.instancePath.split("/").slice(1).map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~")).join("/");
}

/** One fresh sandbox for one agent step. Use with AgentSandbox.use(). */
export class AgentSandbox {
  sid: string | null = null;
  readonly agent: Agent;
  readonly spec: SandboxSpec;
  readonly uid: number;
  readonly gid: number;
  /** When the sandbox was created: the step's Claude Code sessions share its state's timeout from here. */
  private startedMs = 0;
  /** Models of every Claude Code session in this sandbox. */
  private models = new Set<string>();

  constructor(readonly ctx: StepCtx, readonly run: Run, readonly step: Step) {
    this.agent = ctx.cfg.agentForState(step.state);
    this.spec = ctx.cfg.runner(this.agent.runner);
    [this.uid, this.gid] = ctx.cfg.sandboxUser;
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

  async enter(): Promise<void> {
    this.startedMs = clock(this.ctx).now();
    const sb = this.spec;
    this.sid = await this.ctx.sandboxes.create({
      image: sb.image,
      env: {},
      uid: this.uid,
      gid: this.gid,
      home: SANDBOX_HOME,
      metadata: { factory: this.ctx.cfg.name, "factory-run": this.run.id, "factory-step": this.step.id },
      egressAllow: sb.egress,
      cpu: sb.cpu,
      memory: sb.memory,
      timeoutS: this.ctx.cfg.timeoutS(this.step.state) + 600,
    });
    try {
      await this.ctx.db.updateStep(this.step.id, { sandbox_id: this.sid });
    } catch (e) {
      await this.exit();
      throw e;
    }
  }

  async exit(): Promise<void> {
    if (this.sid) await this.ctx.sandboxes.delete(this.sid);
  }

  sh(command: string, envs: Record<string, string> | null = null, timeoutS = 600): Promise<CommandResult> {
    return this.ctx.sandboxes.run(this.sid!, command, { uid: this.uid, gid: this.gid, envs, timeoutS });
  }

  async loadInputs(ws: Workspace | null, inputs: Record<string, unknown>): Promise<void> {
    const entries = new Map<string, Uint8Array>();
    for (const [k, v] of Object.entries(inputs)) entries.set(`workspace/.factory/${k}`, Buffer.from(jsonIndent(v)));
    // Repo-wide skills, then the agent's own skills (agents/<name>/skills), as Claude Code skills.
    const skills = SANDBOX_HOME.replace(/^\/+/, "") + "/.claude/skills";
    const dirs = new Map<string, string>([
      ["workspace/schemas", join(this.ctx.cfg.coreDir, "schemas")],
      [skills, this.ctx.cfg.definitionPath("skills")],
    ]);
    if (isDir(this.agent.skillsDir)) {
      for (const name of readdirSync(this.agent.skillsDir).sort(codepointCompare)) {
        dirs.set(`${skills}/${name}`, join(this.agent.skillsDir, name));
      }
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
        throw new StepFailure(`runner ${this.agent.runner} setup command failed (${r.exitCode}): ${tail(r.stderr, 400)}`);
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
    for (const [name, text] of Object.entries(files)) await this.ctx.sandboxes.upload(this.sid!, `/workspace/.factory/${name}`, Buffer.from(text));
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
    const output = this.ctx.redactor.text(((await this.fetch(path)) ?? Buffer.alloc(0)).toString("utf-8"));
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
    const out = this.ctx.redactor.text(((await this.fetch(DONE_CHECK_OUTPUT)) ?? Buffer.alloc(0)).toString("utf-8"));
    return { exitCode: r.exitCode, output: tail(out, 3000) };
  }

  async fetch(path: string): Promise<Buffer | null> {
    const r = await this.sh(`test -f ${path}`);
    return r.exitCode === 0 ? this.ctx.sandboxes.download(this.sid!, path) : null;
  }

  /** Run the step's agent (Claude Code or `agy`); store the redacted transcript; return the validated result. */
  /** `prompt` is the step's rendered prompts/<step>.tsx; the core adds the step protocol. */
  /** `round` > 1 continues the sandbox's last session (`--continue`) and needs a fresh result file. */
  async claude(prompt: string, round = 1): Promise<Dict> {
    const [, role, skill] = STATE_AGENT[this.step.state]!;
    const model = this.agent.model;
    const provider = this.agent.provider;
    const resume = round > 1;
    if (resume) await this.sh(`rm -f ${claude.RESULT_FILE}`);
    const timeout = Math.max(300, this.remainingS() - 120);
    const fullPrompt = claude.prompt(prompt, skill);

    let r: CommandResult;
    let transcriptFile: string;
    let stderrFile: string;
    if (provider === "agy") {
      const authPath = agy.resolveAuthFile();
      if (!existsSync(authPath)) {
        throw new StepFailure(`agy OAuth token file not found at ${authPath} (set FACTORY_AGY_AUTH_FILE)`);
      }
      await this.ctx.sandboxes.upload(this.sid!, agy.SANDBOX_AUTH_STAGE, readFileSync(authPath), 644);
      const staged = await this.sh(
        `mkdir -p "$HOME/.gemini/antigravity-cli" && ` +
          `cp ${claude.shellQuote(agy.SANDBOX_AUTH_STAGE)} "$HOME/${agy.SANDBOX_AUTH_REL}" && ` +
          `chmod 600 "$HOME/${agy.SANDBOX_AUTH_REL}" && rm -f ${claude.shellQuote(agy.SANDBOX_AUTH_STAGE)}`,
        null,
        60,
      );
      if (staged.exitCode !== 0) {
        await this.sh(`rm -f ${claude.shellQuote(agy.SANDBOX_AUTH_STAGE)} "$HOME/${agy.SANDBOX_AUTH_REL}"`, null, 30).catch(() => undefined);
        throw new StepFailure(`${skill}: failed to stage agy auth: ${tail(staged.stderr, 300)}`);
      }
      try {
        r = await this.sh(agy.command(fullPrompt, model, this.agent.effort, resume), agy.env(), timeout);
      } finally {
        await this.sh(`rm -f ${claude.shellQuote(agy.SANDBOX_AUTH_STAGE)} "$HOME/${agy.SANDBOX_AUTH_REL}"`, null, 30).catch(() => undefined);
      }
      transcriptFile = agy.TRANSCRIPT_FILE;
      stderrFile = agy.STDERR_FILE;
    } else {
      const token = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "";
      if (!token) throw new StepFailure("CLAUDE_CODE_OAUTH_TOKEN is not set");
      r = await this.sh(claude.command(fullPrompt, model, undefined, this.agent.effort, resume), claude.env(token), timeout);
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
    const text = transcript.toString("utf-8");
    const used = provider === "agy" ? agy.modelsUsed(text) : claude.modelsUsed(text);
    for (const m of used) this.models.add(m);
    await this.ctx.db.updateStep(this.step.id, { transcripts: paths, models_used: [...this.models].sort(codepointCompare) });
    const raw = await this.fetch(claude.RESULT_FILE);
    if (raw === null) {
      const fr = (provider === "agy" ? agy.finalResult(text) : claude.finalResult(text)) || {};
      throw new StepFailure(
        `${skill}: no result file (${provider} exit ${r.exitCode}; ${get(fr, "subtype", "")} ${cut(py(get(fr, "result", "")), 200)}; ` +
          `stderr: ${tail(stderr.toString("utf-8"), 300)})`,
      );
    }
    let result: unknown;
    try {
      result = JSON.parse(raw.toString("utf-8"));
    } catch (e) {
      throw new StepFailure(`${skill}: result file is not JSON: ${(e as Error).message}`);
    }
    const validate = validator(this.ctx.cfg.schemaPath(`${skill}.result.schema.json`));
    if (!validate(result)) {
      const errors = [...(validate.errors ?? [])].sort((a, b) => codepointCompare(a.instancePath, b.instancePath));
      throw new StepFailure(
        `${skill}: result does not match its schema: ` + errors.slice(0, 5).map((e) => `${errorPath(e) || "(root)"}: ${e.message}`).join("; "),
      );
    }
    return result as Dict;
  }
}

/** The ticket the agents read: the source's current ticket, with the operator's comments the run holds. */
export async function ticket(ctx: StepCtx, run: Run): Promise<Dict> {
  const t = withOperatorComments(await ctx.intake.get(run.issue_ref), run.ticket);
  await ctx.db.updateRun(run.id, { ticket: t as unknown as Dict });
  return t as unknown as Dict;
}

// ---- handlers: each returns the step outcome (an object) ----

export async function doTriage(ctx: StepCtx, run: Run, step: Step): Promise<Dict> {
  const ws = workspace(ctx, run);
  await ws.checkout(await freshBase(ws));
  return AgentSandbox.use(ctx, run, step, async (sb) => {
    await sb.loadInputs(ws, { "ticket.json": await ticket(ctx, run) });
    return sb.claude(ctx.cfg.emit("triage-prompt", run, { agent: sb.agent }));
  });
}

export async function doPlan(ctx: StepCtx, run: Run, step: Step): Promise<Dict> {
  const ws = workspace(ctx, run);
  await ws.checkout(await freshBase(ws));
  return AgentSandbox.use(ctx, run, step, async (sb) => {
    await sb.loadInputs(ws, { "ticket.json": await ticket(ctx, run), "deliverable.json": await deliverable(ctx, run) });
    return sb.claude(ctx.cfg.emit("plan-prompt", run, { agent: sb.agent }));
  });
}

async function freshBase(ws: Workspace): Promise<string> {
  await ws.sync();
  return ws.baseSha();
}

export const COMMIT_AND_BUNDLE =
  "cd /workspace/repo && git add -A && " +
  '(git diff --cached --quiet || git commit -q -m "$STEP_COMMIT_MESSAGE") && ' +
  'if [ "$(git rev-parse HEAD)" = "$STEP_START_SHA" ]; then echo NO_CHANGES; else ' +
  'git bundle create /workspace/.factory/out.bundle "$STEP_START_SHA..HEAD" && echo BUNDLED; fi';

/** Seconds a `--continue` round needs at least: Claude Code's minimum plus the margin `claude()` keeps. */
const ROUND_MIN_S = 420;

/** The run's attachments. The first IMPLEMENT step takes every due stake that is not suspended or stuck; later steps reuse them. */
async function runAttachments(ctx: StepCtx, run: Run, step: Step): Promise<StakeAttachment[]> {
  await ensureCurrent(ctx, step);
  const redact = (text: string) => ctx.redactor.text(text);
  const stakes = [...ctx.cfg.stakes.values()]
    .filter((s) => !s.suspended)
    .map((s) => ({
      name: s.name,
      rule: redact(s.rule),
      check: redactStakeCheck(s.check, redact),
      content_hash: stakeContentHash(s),
    }));
  return ctx.db.attachStakes(run, stakes, ctx.cfg.scheduler, new Date(clock(ctx).now()));
}

export async function doImplement(ctx: StepCtx, run: Run, step: Step): Promise<Dict> {
  const attachments = await runAttachments(ctx, run, step);
  const enforced = attachments.filter((a) => a.kind === "enforced").map((a) => ({ stake: a.stake, rule: a.rule }));
  const ws = workspace(ctx, run);
  const start = await ws.checkoutWorkBranch();
  const d = await deliverable(ctx, run);
  const check = doneCheckCommand(d);
  const inputs: Dict = {
    "ticket.json": await ticket(ctx, run),
    "deliverable.json": d,
    "plan.json": run.plan || {},
  };
  if (run.feedback) inputs["feedback.json"] = run.feedback;
  let result: Dict = {};
  const rounds: Dict[] = [];
  let failing: { exitCode: number; output: string } | null = null;
  const bundle = await AgentSandbox.use(ctx, run, step, async (sb): Promise<Buffer | null | "NO_CHANGES"> => {
    await sb.loadInputs(ws, inputs);
    result = await sb.claude(ctx.cfg.emit("implement-prompt", run, { agent: sb.agent, verification: d.verification ?? null, enforced }));
    if (check !== null) {
      // The goal loop: continue the session while the verification command fails, up to max_goal_rounds sessions.
      const of = ctx.cfg.limit("max_goal_rounds");
      for (let round = 1; ; round++) {
        const c = await sb.doneCheck(check);
        rounds.push({ round, exit_code: c.exitCode });
        failing = c.exitCode === 0 ? null : c;
        if (failing === null || result.status === "blocked" || round >= of || sb.remainingS() < ROUND_MIN_S) break;
        const prompt = ctx.cfg.emit("goal-round-prompt", run, {
          agent: sb.agent,
          check: { command: check, exitCode: c.exitCode, output: c.output, round: round + 1, of },
        });
        result = await sb.claude(prompt, round + 1);
      }
    }
    const r = await sb.sh(COMMIT_AND_BUNDLE, {
      STEP_COMMIT_MESSAGE: cut(result.commit_message, 500),
      STEP_START_SHA: start,
      ...ctx.cfg.gitAuthorEnv,
    });
    if (r.exitCode !== 0) throw new StepFailure(`could not commit the agent's changes: ${tail(r.stderr, 400)}`);
    if (r.stdout.includes("NO_CHANGES")) return "NO_CHANGES";
    return sb.fetch("/workspace/.factory/out.bundle");
  });
  const goal: Dict = check === null ? {} : { done_check: { command: check, rounds } };
  if (bundle === "NO_CHANGES") return { ok: false, reason: "the coder made no changes", implement: result, ...goal };
  if (!bundle || bundle.length === 0) throw new StepFailure("bundle missing after commit");
  await ensureCurrent(ctx, step);
  let head: string;
  try {
    head = await ws.applyBundle(bundle, start);
    await ws.push(head);
    await recordPush(ctx.db, run.id, ws.branch, head);
  } catch (e) {
    if (e instanceof PolicyError) return { ok: false, reason: `policy: ${e.message}`, implement: result, ...goal };
    throw e;
  }
  await ctx.db.updateRun(run.id, { head_sha: head, branch: ws.branch });
  if (failing !== null && result.status === "done") {
    const f: { exitCode: number; output: string } = failing;
    const reason = `done check \`${check}\` still exits ${f.exitCode} after ${rounds.length} round(s): ${tail(f.output.trim(), 300)}`;
    return { ok: false, head_sha: head, branch: ws.branch, reason, implement: result, ...goal };
  }
  return { ok: result.status === "done", head_sha: head, branch: ws.branch, reason: result.notes || result.summary, implement: result, ...goal };
}

const MEDIA = [".png", ".jpg", ".jpeg", ".webm", ".mp4"];

export async function doVerify(ctx: StepCtx, run: Run, step: Step): Promise<Dict> {
  const ws = workspace(ctx, run);
  const head = run.head_sha!;
  await ws.checkout(head);
  const base = await ws.mergeBase(head);
  const nameStatus = await ws.nameStatus(base, head);
  const found = tamper.findings(nameStatus, await ws.diff(base, head));
  const context = {
    base_sha: base,
    head_sha: head,
    changed_files: nameStatus.map(([s, p]) => ({ status: s, path: p })),
    factory_tamper_findings: found,
    test_command: ctx.cfg.testCommand,
  };
  const evidenceDir = runDir(ctx, run.id, "evidence", step.id);
  const d = await deliverable(ctx, run);
  const check = doneCheckCommand(d);
  let testExit = null as number | null;
  let checkExit = null as number | null;
  let shadowReview: ShadowReviewResult | null = null;
  const stored: string[] = [];
  const verdict = await AgentSandbox.use(ctx, run, step, async (sb) => {
    await sb.loadInputs(ws, {
      "ticket.json": await ticket(ctx, run),
      "deliverable.json": d,
      "plan.json": run.plan || {},
      "verify-context.json": context,
    });
    if (ctx.cfg.testCommand) {
      const t = await sb.sh(
        `cd /workspace/repo && (${ctx.cfg.testCommand}) > /workspace/.factory/evidence/test-command-output.txt 2>&1`,
        null,
        900,
      );
      testExit = t.exitCode;
    }
    if (check !== null) checkExit = (await sb.doneCheck(check)).exitCode;
    const verdict = await sb.claude(ctx.cfg.emit("verify-prompt", run, { agent: sb.agent }));
    const files = new Map<string, string>([
      ["test-command-output.txt", "/workspace/.factory/evidence/test-command-output.txt"],
      ["done-check-output.txt", DONE_CHECK_OUTPUT],
    ]);
    for (const ev of get(verdict, "evidence", []) as Dict[]) files.set(basename(ev.path), "/workspace/" + ev.path);
    for (const [name, path] of files) {
      let data: Buffer | null = await sb.fetch(path);
      if (data === null) continue;
      if (!MEDIA.some((ext) => name.toLowerCase().endsWith(ext))) data = ctx.redactor.bytes(data);
      const local = join(evidenceDir, name);
      writeFileSync(local, data);
      stored.push(local);
    }
    const reviewCfg = ctx.cfg.codeReview;
    if (reviewCfg?.enabled) {
      try {
        shadowReview = await runOcrReview(
          {
            sh: (cmd, envs, timeoutS) => sb.sh(cmd, envs, timeoutS),
            upload: (path, data, mode) => ctx.sandboxes.upload(sb.sid!, path, data, mode),
            restoreRepo: (sha) => sb.restoreRepo(sha),
            remainingS: () => sb.remainingS(),
          },
          {
            cfg: reviewCfg,
            baseSha: base,
            headSha: head,
            changedFiles: nameStatus.map(([, p]) => p),
          },
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log.warning(`step ${step.id}: shadow code review failed: ${cut(ctx.redactor.text(msg), 300)}`);
        shadowReview = {
          mode: reviewCfg.mode,
          provider: reviewCfg.provider,
          model: reviewCfg.model,
          status: "error",
          verdict: "error",
          summary: `shadow review crashed: ${cut(msg, 200)}`,
          checks: [],
          batches: [],
          duration_s: 0,
          total_tokens: 0,
          error: cut(msg, 500),
        };
      }
    }
    return verdict;
  });
  await ctx.db.updateStep(step.id, { evidence: stored });
  // The factory's facts override the agent where they disagree.
  let reasons: string[] = [...(verdict.tamper_reasons || [])];
  if (found.length > 0) {
    verdict.tamper_check = "suspicious";
    reasons = [...reasons, ...found.map((f) => `factory: ${f}`)];
  }
  verdict.tamper_reasons = reasons;
  const checks: Dict[] = verdict.checks;
  if (testExit !== null) {
    checks.push({
      name: "factory test command",
      result: testExit === 0 ? "pass" : "fail",
      detail: `\`${ctx.cfg.testCommand}\` exited ${testExit}`,
    });
    if (testExit !== 0) verdict.verdict = "fail";
  }
  if (checkExit !== null) {
    checks.push({ name: "factory done check", result: checkExit === 0 ? "pass" : "fail", detail: `\`${check}\` exited ${checkExit}` });
    if (checkExit !== 0) verdict.verdict = "fail";
  }
  if (verdict.commit_sha !== head) {
    checks.push({ name: "commit", result: "fail", detail: `verdict names ${verdict.commit_sha}, head is ${head}` });
    verdict.verdict = "fail";
    verdict.commit_sha = head;
  }
  if (verdict.tamper_check === "suspicious") verdict.verdict = "fail";
  verdict.model = ctx.cfg.agentForState("VERIFY").model;
  verdict.step_id = step.id;
  verdict.evidence_files = stored;
  if (shadowReview !== null) {
    const redactedShadow = redactJson(shadowReview, (text) => ctx.redactor.text(text)) as ShadowReviewResult;
    const shadowPath = runDir(ctx, run.id, "shadow-review", `${step.id}.json`);
    writeFileSync(shadowPath, JSON.stringify({ run_id: run.id, step_id: step.id, head_sha: head, primary_verdict: verdict.verdict, shadow_review: redactedShadow }, null, 2));
    verdict.shadow_review = redactedShadow;
    if (redactedShadow.mode === "enforce" && redactedShadow.verdict === "fail") {
      for (const c of redactedShadow.checks) {
        if (c.result === "fail") checks.push(c);
      }
      verdict.verdict = "fail";
    }
  }
  return verdict;
}

/** The redacted transcript of the IMPLEMENT step that produced the run's head. */
function implementTranscript(steps: Step[]): string {
  const implement = steps.filter((s) => s.state === "IMPLEMENT" && s.status === "succeeded").at(-1);
  const path = implement?.transcripts?.find((p) => p.endsWith(".jsonl"));
  if (!path || !isFile(path)) throw new StepFailure("GRADE: the run has no IMPLEMENT transcript");
  return readFileSync(path, "utf-8");
}

/** What the factory saw when it ran a stake's command check. */
interface StakeCommand {
  exit_code: number;
  output: string;
}

/** Check the grader's result against the run's unaided attachments: exactly one result each. */
function gradesFor(result: Dict, unaided: StakeAttachment[], commands: Map<string, StakeCommand>): StakeGrade[] {
  const grades = result.grades as StakeGrade[];
  const names = unaided.map((a) => a.stake).sort(codepointCompare);
  const given = grades.map((g) => g.stake).sort(codepointCompare);
  if (given.length !== names.length || given.some((g, i) => g !== names[i])) {
    throw new StepFailure(`grade: expected one result each for ${names.join(", ")}; got ${given.join(", ")}`);
  }
  return grades.map((g) => {
    const command = commands.get(g.stake);
    if (command === undefined) {
      if (g.grade === "again" && g.cited_lines.length === 0) throw new StepFailure(`grade: ${g.stake}: a criterion violation needs cited lines`);
      return g;
    }
    // The factory's exit code decides a command check, in both directions.
    if (command.exit_code === 0) {
      if (g.grade === "again") throw new StepFailure(`grade: ${g.stake}: the command check passed, so its grade cannot be again`);
      return g;
    }
    if (g.grade === "again") return g;
    return { ...g, grade: "again", violation_count: 1, cited_lines: [], reason: `The command check exited ${command.exit_code}.` };
  });
}

/** GRADE: grade the run's unaided attachments against its change. The grades go on the attachments. */
export async function doGrade(ctx: StepCtx, run: Run, step: Step): Promise<Dict> {
  const unaided = (await ctx.db.attachmentsForRun(run.id)).filter((a) => a.kind === "unaided");
  if (unaided.length === 0) throw new StepFailure("GRADE: the run has no unaided attachment");
  const ws = workspace(ctx, run);
  const head = run.head_sha!;
  await ws.checkout(head);
  const base = await ws.mergeBase(head);
  const diff = ctx.redactor.text(await ws.diff(base, head));
  const transcript = implementTranscript(await ctx.db.stepsForRun(run.id));
  const evidenceDir = runDir(ctx, run.id, "evidence", step.id);
  const commands = new Map<string, StakeCommand>();
  const result = await AgentSandbox.use(ctx, run, step, async (sb) => {
    await sb.loadInputs(ws, {});
    const stored: string[] = [];
    for (const [i, a] of unaided.entries()) {
      if (typeof a.stake_check === "string") continue;
      const c = await sb.stakeCheck(a.stake_check.run, head, i);
      commands.set(a.stake, { exit_code: c.exitCode, output: tail(c.output, 3000) });
      const local = join(evidenceDir, `stake-check-${encodeURIComponent(a.stake)}.txt`);
      writeFileSync(local, c.output);
      stored.push(local);
    }
    await ctx.db.updateStep(step.id, { evidence: stored });
    await sb.restoreRepo(head);
    await sb.putInputs({
      "grade-context.json": jsonIndent({
        base_sha: base,
        head_sha: head,
        attachments: unaided.map((a) => ({ stake: a.stake, rule: a.rule, check: a.stake_check, command: commands.get(a.stake) ?? null })),
      }),
      "change.diff": diff,
      "implement-transcript.jsonl": transcript,
    });
    return sb.claude(ctx.cfg.emit("grade-prompt", run, { agent: sb.agent }));
  });
  const grades = redactJson(gradesFor(result, unaided, commands), (text) => ctx.redactor.text(text)) as StakeGrade[];
  if (!(await ctx.db.recordGrades(run, grades))) throw new Superseded(`run ${run.id} left GRADE`);
  return { commit_sha: head, grades };
}

/** The PR description: plan, verdict, checks, evidence links and the test output tail; redacted. */
export function prBody(ctx: StepCtx, run: Run, evidenceBranch: string | null, evidenceNames: string[], lapses: Lapse[]): string {
  const testOut = ((run.verdict?.evidence_files ?? []) as string[]).find((p) => p.endsWith("test-command-output.txt"));
  const body = ctx.cfg.emit("pr-body", run, {
    evidenceBranch,
    evidenceNames,
    testOutput: testOut && isFile(testOut) ? readFileSync(testOut).toString("utf-8") : "",
    lapses,
  });
  return ctx.redactor.text(body);
}

export async function doOpenPr(ctx: StepCtx, run: Run, step: Step): Promise<Dict> {
  const ws = workspace(ctx, run);
  await ws.sync();
  const remote = await ws.remoteBranchSha();
  const v: Dict = run.verdict || {};
  if (v.verdict !== "pass" || v.commit_sha !== run.head_sha || remote !== run.head_sha) {
    return { invalidated: true, remote_sha: remote, reason: `verdict is for ${py(v.commit_sha)}, branch head is ${py(remote)}` };
  }
  await ensureCurrent(ctx, step);
  const evidence = new Map<string, Buffer>();
  for (const p of (get(v, "evidence_files", []) as string[])) if (isFile(p)) evidence.set(basename(p), readFileSync(p));
  const evidenceBranch = await ws.pushEvidence(evidence);
  const lapses = (await ctx.db.attachmentsForRun(run.id))
    .filter((a) => a.grade === "again")
    .map((a) => ({ stake: a.stake, violation_count: a.violation_count!, reason: a.reason! }));
  const body = prBody(ctx, run, evidenceBranch, [...evidence.keys()].sort(codepointCompare), lapses);
  const repo = ctx.cfg.targetRepo;
  const owner = repo.split("/")[0]!;
  const title = ctx.redactor.text(`${run.ticket.title} (factory #${run.ticket.number})`);
  const existing: Dict[] = await ctx.gh.json("GET", `/repos/${repo}/pulls`, { params: { head: `${owner}:${ws.branch}`, state: "all" } });
  let pr: Dict;
  if (existing && existing.length > 0) {
    pr = await ctx.gh.json("PATCH", `/repos/${repo}/pulls/${existing[0]!.number}`, { json: { body, title } });
  } else {
    pr = await ctx.gh.json("POST", `/repos/${repo}/pulls`, { json: { title, head: ws.branch, base: ctx.cfg.baseBranch, body } });
  }
  await recordPullRequest(ctx.db, run.id, pr.number, pr.html_url);
  // The PR carries the routing label(s) that started the run: the issue's labels that are in
  // the automation's `labels` filter (adding a label the PR already has is a no-op).
  const filterLabels: string[] = ctx.cfg.issueTrigger(run.automation!).filter.labels;
  const routing = ((run.ticket.labels ?? []) as string[]).filter((x) => filterLabels.includes(x));
  if (routing.length > 0) await ctx.gh.json("POST", `/repos/${repo}/issues/${pr.number}/labels`, { json: { labels: routing } });
  if (!(existing && existing.length > 0)) {
    // GitHub timestamps have one-second resolution; post the link comment in a later second
    // than the PR so the issue's history orders them correctly.
    await clock(ctx).sleep(1500);
  }
  const info = {
    url: pr.html_url,
    number: pr.number,
    branch: ws.branch,
    head_sha: run.head_sha,
    merged_at: pr.merged_at ?? null,
    ci: "pending",
    done: false,
  };
  await ctx.db.updateRun(run.id, { pr: info });
  await ctx.intake.comment(run.issue_ref, `${run.id}:pr`, ctx.redactor.text(ctx.cfg.emit("pr-opened", { ...run, pr: info }, {})));
  const [ci, detail] = ctx.cfg.waitForChecks ? await waitForChecks(ctx, run.head_sha!) : (["none", []] as [string, Dict[]]);
  if (ci !== "failure") await scheduleStakes(ctx, run, step);
  return { pr_url: pr.html_url, pr_number: pr.number, ci, ci_detail: detail };
}

/**
 * The run's change reached its PR: move the schedule of each stake it carried, once per run. An enforced attachment
 * passes its learning or relearning step as Good; an unaided attachment moves its stake by its grade.
 */
async function scheduleStakes(ctx: StepCtx, run: Run, step: Step): Promise<void> {
  const settings = ctx.cfg.scheduler;
  const at = new Date(clock(ctx).now());
  const moved = await ctx.db.scheduleStakes({ id: run.id, state_seq: step.state_seq }, at, (s, a) => {
    const grade = a.kind === "enforced" ? "good" : a.grade;
    return grade === null ? s : schedule.next(s, grade, settings, at);
  });
  if (!moved) throw new Superseded(`run ${run.id} left OPEN_PR`);
}

export async function waitForChecks(ctx: StepCtx, sha: string): Promise<[string, Dict[]]> {
  const repo = ctx.cfg.targetRepo;
  const c = clock(ctx);
  const deadline = c.now() + Math.max(300, ctx.cfg.timeoutS("OPEN_PR") - 300) * 1000;
  const firstSeen = c.now() + 180_000;
  while (c.now() < deadline) {
    // GitHub Actions workflow runs, not check runs: fine-grained tokens can read them (Actions: Read).
    const runs: Dict[] = (await ctx.gh.json("GET", `/repos/${repo}/actions/runs`, { params: { head_sha: sha, per_page: 100 } }))
      .workflow_runs;
    if (runs.length === 0 && c.now() > firstSeen) return ["none", []];
    if (runs.length > 0 && runs.every((r) => r.status === "completed")) {
      const bad = runs.filter((r) => !["success", "neutral", "skipped"].includes(r.conclusion));
      const detail = bad.map((r) => ({ name: r.name, conclusion: r.conclusion, url: r.html_url }));
      return [bad.length > 0 ? "failure" : "success", detail];
    }
    await c.sleep(20_000);
  }
  return ["timeout", []];
}

export type Handler = (ctx: StepCtx, run: Run, step: Step) => Promise<Dict>;

export const HANDLERS: Readonly<Record<string, Handler>> = {
  TRIAGE: doTriage,
  PLAN: doPlan,
  IMPLEMENT: doImplement,
  VERIFY: doVerify,
  GRADE: doGrade,
  OPEN_PR: doOpenPr,
};

/** Run one claimed step to completion and record its outcome. Never throws. */
export async function execute(ctx: StepCtx, stepId: string): Promise<void> {
  const step = (await ctx.db.getStep(stepId))!;
  const run = (await ctx.db.getRun(step.run_id))!;
  log.info(`step ${stepId} (${step.state}) started`);
  try {
    const handler = Object.hasOwn(HANDLERS, step.state) ? HANDLERS[step.state]! : null;
    if (!handler) throw new Error(`no handler for state ${step.state}`);
    let outcome = await handler(ctx, run, step);
    outcome = redactJson(outcome, (text) => ctx.redactor.text(text)) as Dict; // agent text is stored redacted
    await ctx.db.updateStep(stepId, { status: "succeeded", outcome, finished_at: now() });
    log.info(`step ${stepId} succeeded`);
  } catch (e) {
    try {
      if (e instanceof Superseded) {
        await ctx.db.updateStep(stepId, { status: "interrupted", error: e.message, finished_at: now() });
      } else if (e instanceof StepFailure || e instanceof SandboxError || e instanceof GitError) {
        await ctx.db.updateStep(stepId, { status: "failed", error: cut(ctx.redactor.text(e.message), 2000), finished_at: now() });
        log.warning(`step ${stepId} failed: ${cut(ctx.redactor.text(e.message), 500)}`);
      } else {
        const name = e instanceof Error ? e.name : "Error";
        const msg = e instanceof Error ? e.message : String(e);
        log.warning(`step ${stepId} crashed: ${cut(ctx.redactor.text(`${name}: ${msg}`), 500)}`);
        await ctx.db.updateStep(stepId, { status: "failed", error: cut(ctx.redactor.text(`${name}: ${msg}`), 2000), finished_at: now() });
      }
    } catch (e2) {
      log.exception(`step ${stepId}: could not record its failure`, e2);
    }
  }
}

