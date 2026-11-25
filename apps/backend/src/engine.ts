/**
 * The run state machine (orchestrator/engine.py).
 *
 * RECEIVED -> TRIAGE -> PLAN -> IMPLEMENT -> VERIFY -> [GRADE] -> OPEN_PR, plus NEEDS_INFO,
 * REJECTED, AWAIT_PLAN_APPROVAL and ESCALATED. One scheduler loop owns every
 * transition; step executions only write their own step row. All state is in Postgres,
 * so a restarted orchestrator resumes each run from its last completed state.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { RunThreadPrompt } from "@factory/api";
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv/dist/2020.js';

import { operatorComment, withOperatorComments } from './adapters/intake.js';
import type { Ticket } from './adapters/intake.js';
import { STATE_AGENT } from "./config.js";
import type { Ctx, EngineCtx, SandboxInfo } from "./ctx.js";
import { now } from './db.js';
import type { Run, RunFields, Step } from './db.js';
import { createRunActions, routeRunActions, RunActionError } from './engine-actions.js';
import type { RunActionOutcome, RunActions } from './engine-actions.js';
import { getLogger } from "./log.js";
import { runPrompt } from "./run-views.js";
import type { EventData, RunEvent } from "./templates.js";

export { routeRunActions, RunActionError, type RunActionOutcome, type RunActions };

const log = getLogger("factory.engine");

type Dict = Record<string, any>;

export const STEP_STATES: ReadonlyArray<string> = ["TRIAGE", "PLAN", "IMPLEMENT", "VERIFY", "GRADE", "OPEN_PR"];
export const AGENT_STATES: ReadonlyArray<string> = ["TRIAGE", "PLAN", "IMPLEMENT", "VERIFY", "GRADE"];
export const WAIT_STATES: ReadonlyArray<string> = ["NEEDS_INFO", "AWAIT_PLAN_APPROVAL"];
export const TERMINAL: ReadonlyArray<string> = ["REJECTED", "ESCALATED", "CANCELLED"];
/** States a run can be stopped from via Stop (OPEN_PR also requires pr.done !== true). */
export const STOPPABLE_STATES: ReadonlyArray<string> = ["RECEIVED", ...STEP_STATES, ...WAIT_STATES];
/** States a run can be resumed from via Continue. */
export const RESUMABLE_STATES: ReadonlyArray<string> = ["STOPPED", "ESCALATED"];
/** States a run can be rewound or rerun from (OPEN_PR also requires pr.done !== true): every state Stop or Continue acts on. */
export const REWINDABLE_STATES: ReadonlyArray<string> = [...STOPPABLE_STATES, ...RESUMABLE_STATES];
/** The states a run needs a person in: each has a Run Thread (run-threads.ts) from the moment the run enters it. */
export const ATTENTION_STATES: ReadonlyArray<string> = ["NEEDS_INFO", "AWAIT_PLAN_APPROVAL", "ESCALATED"];
/** Every non-terminal state in the order a run goes through them. */
export const PIPELINE: ReadonlyArray<string> = ["RECEIVED", "TRIAGE", "NEEDS_INFO", "PLAN", "AWAIT_PLAN_APPROVAL", "IMPLEMENT", "VERIFY", "GRADE", "OPEN_PR", "STOPPED"];

/**
 * Where a run is in its life: not started (queued), being worked on (active), waiting on a human,
 * or over (done: REJECTED, ESCALATED, or OPEN_PR with its PR finished).
 */
export type RunPhase = "queued" | "active" | "waiting" | "done";

export function runPhase(run: { state: string; pr: { done?: boolean } | null }): RunPhase {
  if (TERMINAL.includes(run.state) || (run.state === "OPEN_PR" && run.pr?.done)) return "done";
  if (WAIT_STATES.includes(run.state)) return "waiting";
  if (run.state === "RECEIVED") return "queued";
  return AGENT_STATES.includes(run.state) || run.state === "OPEN_PR" ? "active" : "waiting";
}
export const TICK_INTERVAL_MS = 5000;
/**
 * A gap between two ticks longer than this means the engine was not running (host suspended
 * or off, factory stopped). Ticks normally run every TICK_INTERVAL_MS; the margin covers slow
 * GitHub polls. State timeouts do not count the gap.
 */
export const DOWNTIME_GAP_S = 120;
/** How often a tick looks for orphaned sandboxes (sweepSandboxes). A sandbox nobody deletes costs money until it times out. */
export const SANDBOX_SWEEP_INTERVAL_S = 60;

/** Python's s[:n]: the first n code points. */
/** Was the ticket assigned to the factory again after this run ended? */
function reassignedAfter(t: Ticket, run: Run): boolean {
  return !!t.assigned_at && new Date(t.assigned_at).getTime() > run.state_entered_at.getTime();
}

function cut(s: string, n: number): string {
  const cps = Array.from(s);
  return cps.length <= n ? s : cps.slice(0, n).join("");
}

/** Python's str() of a value that may be None. */
function py(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  return String(v);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A move was refused because another move came first: the engine acted on a run it had read before. */
export class RunChangedError extends Error {
  constructor(run: Pick<Run, "id" | "state">) {
    super(`run ${run.id} changed since it was read in ${run.state}`);
    this.name = "RunChangedError";
  }
}

function formatThreadPrompt(prompt: RunThreadPrompt | null): string | null {
  if (!prompt) return null;
  if (prompt.kind === "needs_info") return prompt.questions.map((q) => `- ${q}`).join("\n");
  if (prompt.kind === "plan_approval") {
    return `${prompt.plan.summary}\n\nRisk: ${prompt.plan.risk}${prompt.plan.riskReason ? ` (${prompt.plan.riskReason})` : ""}`;
  }
  return prompt.reason;
}

export class Engine<C extends Ctx = Ctx> {
  lastIntake = 0;
  /**
   * When the last orphaned-sandbox sweep ran, in seconds (see SANDBOX_SWEEP_INTERVAL_S). Starts at construction: recover()
   * has just reaped what a restart left, so the first periodic sweep waits one interval.
   */
  lastSandboxSweep = Date.now() / 1000;
  readonly validateTicket: ValidateFunction;
  /** Step executions started by this engine and not yet finished. */
  readonly inflight = new Set<Promise<void>>();
  private readonly actions: RunActions;

  constructor(readonly ctx: EngineCtx<C>) {
    const schema = JSON.parse(readFileSync(ctx.cfg.schemaPath("ticket.schema.json"), "utf8"));
    // Like jsonschema.validate: strict off, and "format" is an annotation, not an assertion.
    this.validateTicket = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
    this.actions = createRunActions({
      ctx,
      move: (run, state, reason, attempt, fields) => this.move(run, state, reason, attempt, fields),
      announce: (run, state, reason) => this.announce(run, state, reason),
      startRun: (t, automation, afterRunId) => this.startRun(t, automation, afterRunId),
      assertTicket: (t) => this.assertTicket(t),
      newRunId: () => this.newRunId(),
      killCurrentSandbox: (run) => this.killCurrentSandbox(run),
      comment: (run, key, body) => this.comment(run, key, body),
      syncOperatorAction: (run, action, text) => this.syncOperatorAction(run, action, text),
    });
  }

  private get db() {
    return this.ctx.db;
  }

  // ---- lifecycle ----

  /**
   * After a restart: steps that were running died with the old process, and every sandbox this factory left
   * belongs to a dead step. Nothing is running in this process yet, so all of them go.
   */
  async recover(): Promise<void> {
    for (const s of await this.db.runningSteps(this.ctx.cfg.name)) {
      if (await this.db.interruptStep(s.id, "orchestrator restarted")) log.info(`step ${s.id} interrupted by restart; it will run again`);
    }
    try {
      for (const sb of await this.ownSandboxes()) {
        await this.ctx.sandboxes.delete(sb.id);
        log.info(`deleted leftover sandbox ${sb.id}`);
      }
    } catch (error) {
      log.warning(`could not list leftover sandboxes: ${errText(error)}`);
    }
  }

  /** The sandboxes this factory created. Another factory on the same Docker host may list the same sandboxes, so only its own. */
  private async ownSandboxes(): Promise<Array<SandboxInfo>> {
    return (await this.ctx.sandboxes.list()).filter((sb) => (sb.metadata || {}).factory === this.ctx.cfg.name);
  }

  /**
   * Delete this factory's orphaned sandboxes: those that no running step holds. A delete that failed (OpenSandbox's
   * delete does not raise), or a run that moved on while its step kept running, leaves one. It runs while steps run,
   * so it deletes only what sandboxIsLive says no step needs. A failure is logged per sandbox; the sweep never throws.
   */
  async sweepSandboxes(): Promise<void> {
    let sandboxes: Array<SandboxInfo>;
    try {
      sandboxes = await this.ownSandboxes();
    } catch (error) {
      log.warning(`could not list sandboxes to sweep: ${errText(error)}`);
      return;
    }
    for (const sb of sandboxes) {
      try {
        if (await this.sandboxIsLive(sb)) continue;
        await this.ctx.sandboxes.delete(sb.id);
        log.info(`reaped orphaned sandbox ${sb.id}`);
        // The step ended with this sandbox, or never recorded one, so it is interrupted. A step that holds a different sandbox keeps running.
        const stepId = sb.metadata?.["factory-step"];
        const step = stepId ? await this.db.getStep(stepId) : null;
        if (step && ["running", "pending"].includes(step.status) && (step.sandbox_id === null || step.sandbox_id === sb.id)) {
          await this.db.interruptStep(step.id, "orphaned sandbox reaped");
        }
      } catch (error) {
        log.warning(`could not sweep sandbox ${sb.id}: ${errText(error)}`);
      }
    }
  }

  /**
   * Whether a step that still runs needs this sandbox: its run is at the step's state and state_seq, not reverting, in a
   * state that runs steps, and the step is running and holds the sandbox. A running step with no sandbox id yet is in
   * AgentSandbox.enter()'s creation window (the sandbox exists, the step has not recorded it), so that sandbox counts as
   * live and the sweep must not delete it mid-creation. If the run moved on in that window, enter() deletes the sandbox
   * itself; if the step ends without recording it, the next sweep finds the step no longer running and deletes it.
   */
  private async sandboxIsLive(sb: SandboxInfo): Promise<boolean> {
    const runId = sb.metadata?.["factory-run"];
    const stepId = sb.metadata?.["factory-step"];
    if (!runId || !stepId) return false;
    const run = await this.db.getRun(runId);
    if (!run || run.revert_pending || !STEP_STATES.includes(run.state)) return false;
    const step = await this.db.getStep(stepId);
    if (!step || step.run_id !== run.id || step.state !== run.state || step.state_seq !== run.state_seq || step.status !== "running") return false;
    return step.sandbox_id === null || step.sandbox_id === sb.id;
  }

  /** Run a claimed step in the background (engine.py start_step_thread). */
  startStep(stepId: string): void {
    const p = this.ctx
      .execute(this.ctx, stepId)
      .catch((error: unknown) => log.exception(`step ${stepId} failed outside its handler`, error))
      .finally(() => this.inflight.delete(p));
    this.inflight.add(p);
  }

  async loop(signal?: AbortSignal): Promise<void> {
    while (!signal?.aborted) {
      try {
        await this.tick();
      } catch (error) {
        log.exception("scheduler tick failed", error);
      }
      try {
        await sleep(TICK_INTERVAL_MS, undefined, { signal });
      } catch {
        return; // aborted
      }
    }
  }

  async tick(): Promise<void> {
    await this.db.heartbeat(now(), DOWNTIME_GAP_S);
    try {
      if (Date.now() / 1000 - this.lastIntake >= this.ctx.cfg.pollIntervalS) {
        this.lastIntake = Date.now() / 1000;
        await this.intake();
      }
    } finally {
      await this.repairThreads(); // logs its own failure: a failed intake must not leave runs without a thread
    }
    // A Revert a crash left pending finishes first: its branch push is the one the run's state waits on.
    for (const run of await this.db.pendingReverts(this.ctx.cfg.name)) {
      const pending = run.revert_pending;
      if (!pending) continue;
      try {
        if (await this.ctx.pushBroker.recover(run, () => this.killCurrentSandbox(run))) await this.announce(run, pending.move.state, pending.move.reason);
      } catch (error) {
        log.exception(`finishing the revert of run ${run.id} failed; the run stays paused and the next tick retries`, error);
      }
    }
    if (Date.now() / 1000 - this.lastSandboxSweep >= SANDBOX_SWEEP_INTERVAL_S) {
      this.lastSandboxSweep = Date.now() / 1000;
      await this.sweepSandboxes();
    }
    for (const run of await this.db.openRuns(this.ctx.cfg.name)) {
      try {
        await this.advance(run);
      } catch (error) {
        if (error instanceof RunChangedError) log.info(error.message);
        else log.exception(`advancing run ${run.id} failed`, error);
      }
    }
  }

  // ---- intake ----

  async intake(): Promise<void> {
    const matches = await this.ctx.intake.poll();
    const openRefs = new Set(matches.map(([, t]) => t.ref));
    for (const [automation, t] of matches) {
      const last = await this.db.runForIssue(t.ref);
      if (last && !(TERMINAL.includes(last.state) && reassignedAfter(t, last))) continue;
      await this.startRun(t, automation, last?.id ?? null);
    }
    for (const run of await this.db.openRuns(this.ctx.cfg.name)) {
      if (run.state === "OPEN_PR" || run.state === "STOPPED") continue;
      try {
        if (!openRefs.has(run.issue_ref)) {
          const t = await this.ctx.intake.get(run.issue_ref);
          if (t.state === "closed") {
            await this.finish(run, "REJECTED", "issue closed by a person", false);
            continue;
          }
        }
        if (WAIT_STATES.includes(run.state)) await this.checkWaiting(run);
      } catch (error) {
        if (!(error instanceof RunChangedError)) throw error;
        log.info(error.message); // an operator action moved the run meanwhile; the next tick reads it again
      }
    }
  }

  /**
   * A RECEIVED run of this factory for the ticket. `after` is the issue's latest run as the caller
   * saw it (or undefined to insert unconditionally); null when another run for the issue came first.
   */
  private async startRun(t: Ticket, automation: string, after?: string | null): Promise<Run | null> {
    this.assertTicket(t);
    const runId = this.newRunId();
    const run = await this.db.createRun(runId, this.ctx.cfg.name, t, this.ctx.cfg.version, automation, after);
    if (run) log.info(`new run ${runId} for ${t.ref}`);
    return run;
  }

  /** Throws when the ticket does not match ticket.schema.json, so no run can start from it. */
  private assertTicket(t: Ticket): void {
    // Typed as boolean so the ajv type predicate does not narrow `t` to never in the throw branch.
    const valid: boolean = this.validateTicket(t);
    if (!valid) {
      throw new Error(`ticket ${t.ref} does not match ticket.schema.json: ${JSON.stringify(this.validateTicket.errors)}`);
    }
  }

  /** A new run id: `run-` then the UTC start date (YYYYMMDD) then six random hex digits. */
  private newRunId(): string {
    const d = now().toISOString();
    return `run-${d.slice(0, 4)}${d.slice(5, 7)}${d.slice(8, 10)}-${randomBytes(3).toString("hex")}`;
  }

  async checkWaiting(run: Run): Promise<void> {
    const t: Ticket = await this.ctx.intake.get(run.issue_ref);
    const since = run.waiting_since ? run.waiting_since.toISOString() : "";
    const human = t.comments.filter((c) => !c.from_factory && c.created_at > since.slice(0, 19));
    if (run.state === "NEEDS_INFO" && human.length > 0) {
      await this.resumeTriage(run, t, "the author answered");
      return;
    }
    if (run.state === "AWAIT_PLAN_APPROVAL" && run.waiting_since && human.some((c) => c.body.includes("/factory approve") && Date.parse(c.created_at) > run.waiting_since!.getTime())) {
      // Strictly after this gate opened: GitHub stamps whole seconds, so a comment of the gate's own
      // second may belong to an earlier plan.
      await this.move(run, "IMPLEMENT", "plan approved", 1);
      return;
    }
    if (!this.ctx.threadSync) return;
    const synced = await this.ctx.threadSync.pollReplies(run);
    if (run.state === "NEEDS_INFO" && synced.length > 0) {
      const extra = synced.map((s) => operatorComment(`sync:${run.id}:${s.id}`, this.ctx.redactor.text(s.body), new Date(s.created_at)));
      await this.resumeTriage(run, { ...t, comments: [...t.comments, ...extra] }, "answered via synced thread");
    } else if (
      run.state === "AWAIT_PLAN_APPROVAL" &&
      run.waiting_since &&
      synced.some((s) => s.body.includes("/factory approve") && Date.parse(s.created_at) > run.waiting_since!.getTime())
    ) {
      await this.move(run, "IMPLEMENT", "plan approved via synced thread", 1);
    }
  }

  /** NEEDS_INFO -> TRIAGE: the ticket now holds the answer (and the operator's earlier comments). */
  private async resumeTriage(run: Run, ticket: Ticket, reason: string): Promise<void> {
    // The ticket moves with the run: a run that changed since it was read keeps what it has (the operator's answer).
    await this.move(run, "TRIAGE", reason, null, { ticket: withOperatorComments(ticket, run.ticket) as unknown as Dict });
  }

  // ---- operator actions (delegated to engine-actions.ts) ----

  answerRun(runId: string, answer: string): Promise<RunActionOutcome> {
    return this.actions.answerRun(runId, answer);
  }

  retryRun(runId: string, note?: string): Promise<RunActionOutcome> {
    return this.actions.retryRun(runId, note);
  }

  approveRun(runId: string, stateSeq: number): Promise<RunActionOutcome> {
    return this.actions.approveRun(runId, stateSeq);
  }

  requestChangesRun(runId: string, stateSeq: number, feedback: string): Promise<RunActionOutcome> {
    return this.actions.requestChangesRun(runId, stateSeq, feedback);
  }

  stopRun(runId: string, stateSeq?: number): Promise<RunActionOutcome> {
    return this.actions.stopRun(runId, stateSeq);
  }

  continueRun(runId: string, stateSeq?: number): Promise<RunActionOutcome> {
    return this.actions.continueRun(runId, stateSeq);
  }

  cancelRun(runId: string, stateSeq?: number): Promise<RunActionOutcome> {
    return this.actions.cancelRun(runId, stateSeq);
  }

  restartRun(runId: string, stateSeq?: number): Promise<RunActionOutcome> {
    return this.actions.restartRun(runId, stateSeq);
  }

  rewindRun(runId: string, step: string, stateSeq?: number, revert = false): Promise<RunActionOutcome> {
    return this.actions.rewindRun(runId, step, stateSeq, revert);
  }

  rerunRun(runId: string, step: string, stateSeq?: number, revert = false): Promise<RunActionOutcome> {
    return this.actions.rerunRun(runId, step, stateSeq, revert);
  }

  // ---- transitions ----

  /**
   * The only way a run changes state: one transaction that also writes run_states. It applies only
   * if the run is still as `run` was read; otherwise it throws RunChangedError and changes nothing.
   */
  async move(run: Run, state: string, reason: string, attempt: number | null = null, fields: RunFields = {}): Promise<void> {
    if (!(await this.db.transition(run.id, state, reason, attempt, fields, run.state_seq))) throw new RunChangedError(run);
    await this.announce(run, state, reason);
  }

  /** What a committed move leaves behind: its log line, and a Run Thread when the state needs a person. */
  private async announce(run: Run, state: string, reason: string | null): Promise<void> {
    log.info(`run ${run.id}: ${run.state} -> ${state} (${reason})`);
    if (ATTENTION_STATES.includes(state)) await this.openThread(run.id);
  }

  /**
   * Give every run that needs a person a thread, whatever went wrong when it entered its state (a
   * failed create, a restart between the move and the create). It looks at the states themselves,
   * not at open runs: ESCALATED is terminal, so no other sweep revisits it. A run that a newer run
   * of its issue replaced gets none.
   */
  async repairThreads(): Promise<void> {
    try {
      for (const runId of await this.db.runsWithoutThread(this.ctx.cfg.name, ATTENTION_STATES)) await this.openThread(runId);
    } catch (error) {
      log.warning(`could not look for runs without a thread: ${errText(error)}`);
    }
  }

  /**
   * The run's Run Thread, created when it has none. It runs after the move has committed and never
   * fails it: a failure is logged, and the tick's repairThreads tries again until the thread exists.
   */
  private async openThread(runId: string): Promise<void> {
    try {
      await this.db.getOrCreateRunThread(this.ctx.cfg.name, runId, randomUUID());
    } catch (error) {
      log.warning(`could not create the thread of run ${runId}: ${errText(error)}`);
    }
    await this.syncThreadState(runId);
  }

  private async syncThreadState(runId: string): Promise<void> {
    if (!this.ctx.threadSync) return;
    const sync = this.ctx.threadSync;
    try {
      const run = await this.db.getRun(runId);
      if (!run) return;
      const [states, steps] = await Promise.all([this.db.states(runId), this.db.stepsForRun(runId)]);
      const prompt = formatThreadPrompt(runPrompt(run, states, steps, (text) => this.ctx.redactor.text(text)));
      await sync.onStateChange(run, run.state, prompt);
    } catch (error) {
      log.warning(`could not sync thread state for run ${runId}: ${errText(error)}`);
    }
  }

  private async syncOperatorAction(run: Run, action: string, text?: string): Promise<void> {
    if (!this.ctx.threadSync) return;
    try {
      await this.ctx.threadSync.onOperatorAction(run, action, text);
    } catch (error) {
      log.warning(`could not sync operator action ${action} for run ${run.id}: ${errText(error)}`);
    }
  }

  /** Seconds the factory has been running since the run entered its state: wall time minus downtime. */
  async runningAgeS(run: Run): Promise<number> {
    const at = now();
    const wallS = (at.getTime() - run.state_entered_at.getTime()) / 1000;
    if (wallS <= this.ctx.cfg.timeoutS(run.state)) return wallS; // within the limit either way: skip the query
    return wallS - (await this.db.downtimeS(run.state_entered_at, at));
  }

  async activeRuns(): Promise<number> {
    return (await this.db.openRuns(this.ctx.cfg.name)).filter((r) => AGENT_STATES.includes(r.state)).length;
  }

  async advance(run: Run): Promise<void> {
    // A pending Revert holds the run until tick's recovery pushes its branch and makes its move.
    if (run.revert_pending) return;
    const state = run.state;
    if (state === "STOPPED") return;
    const limit = this.ctx.cfg.timeoutS(state);
    if (state !== "RECEIVED" && (await this.runningAgeS(run)) > limit) {
      await this.escalate(run, `${state} timed out after ${Math.floor(limit / 60)} minutes`);
      return;
    }
    if (state === "RECEIVED") {
      if ((await this.activeRuns()) < this.ctx.cfg.limit("max_concurrent_runs")) {
        await this.move(run, "TRIAGE", "picked from the queue");
      }
    } else if (STEP_STATES.includes(state)) {
      await this.driveStep(run);
    }
  }

  async driveStep(run: Run): Promise<void> {
    let step = await this.db.currentStep(run);
    if (step === null) {
      const agent = STATE_AGENT[run.state];
      if (agent) {
        const { model, provider } = this.ctx.cfg.agentForState(run.state);
        step = await this.db.createStep(run, agent[1], model, 1, provider);
      } else {
        step = await this.db.createStep(run, null, null, 1, "claude");
      }
      if (step === null) {
        // The run moved on after it was read (a Stop, a move): the next tick reads it again and acts on its new state.
        log.info(`run ${run.id}: ${run.state} moved before its step was created; the next tick reads it again`);
        return;
      }
    }
    const st = step.status;
    if (st === "pending") {
      await this.start(step);
    } else if (st === "interrupted") {
      await this.retry(run, step, false);
    } else if (st === "failed") {
      const tries = (await this.db.stepsForRun(run.id)).filter((s) => s.state_seq === run.state_seq && s.status === "failed");
      if (tries.length <= this.ctx.cfg.limit("max_step_retries")) {
        await this.retry(run, step, true);
      } else {
        await this.escalate(run, `${run.state} step failed: ${py(step.error)}`);
      }
    } else if (st === "succeeded") {
      await this.onSuccess(run, step);
    }
  }

  async retry(run: Run, step: Step, count: boolean): Promise<void> {
    const fresh = await this.db.createStep(run, step.role, step.model, step.try + 1, step.provider);
    if (fresh === null) return; // the run moved on since it was read: as driveStep, the next tick decides
    log.info(`run ${run.id}: ${run.state} step retry ${fresh.id} (${count ? "counted" : "after interruption"})`);
    await this.start(fresh);
  }

  /** Claim a pending step and run it in the background; the next tick reads its result. */
  async start(step: Pick<Step, "id">): Promise<void> {
    if (await this.db.claimStep(step.id)) this.startStep(step.id);
  }

  // ---- outcomes ----

  async onSuccess(run: Run, step: Step): Promise<void> {
    const out = step.outcome as Dict;
    const s = run.state;
    if (s === "TRIAGE") {
      if (out.decision === "accept") {
        // The foreman's restatement goes on the issue before any coding starts.
        await this.comment(
          run,
          `${run.id}:deliverable:${run.state_seq}`,
          this.ctx.cfg.emit("deliverable", run, { deliverable: out.deliverable, verification: out.verification }),
        );
        await this.move(run, "PLAN", out.summary);
      } else if (out.decision === "needs_info") {
        const body = this.ctx.cfg.emit("needs-info", run, { questions: out.questions as Array<string> });
        await this.comment(run, `${run.id}:needs_info:${run.state_seq}`, body);
        await this.notify(run, "NEEDS_INFO", `needs information: ${out.questions[0]}`, String(run.state_seq));
        await this.move(run, "NEEDS_INFO", out.summary, null, { waiting_since: now() });
      } else {
        await this.finish(run, "REJECTED", out.reason, true);
      }
    } else if (s === "PLAN") {
      await this.db.updateRun(run.id, { plan: out });
      if (this.ctx.cfg.planApprovalRisks.includes(out.risk)) {
        await this.comment(
          run,
          `${run.id}:approval:${run.state_seq}`,
          this.markdown("plan-approval", run, { plan: out }, {}),
        );
        await this.move(run, "AWAIT_PLAN_APPROVAL", `${out.risk} risk plan`, null, { waiting_since: now() });
      } else {
        await this.move(run, "IMPLEMENT", "plan ready", 1, { fix_attempts: 0, feedback: null });
      }
    } else if (s === "IMPLEMENT") {
      if (out.ok) {
        await this.move(run, "VERIFY", `candidate commit ${cut(out.head_sha, 12)}`);
      } else {
        await this.fixOrEscalate(
          run,
          { source: "implement", reason: out.reason ?? null, implement: out.implement ?? null },
          `implement: ${py(out.reason)}`,
        );
      }
    } else if (s === "VERIFY") {
      const hist = [...(run.verdict_history || []), out];
      await this.db.updateRun(run.id, { verdict: out, verdict_history: hist });
      if (out.verdict === "pass") {
        const recall = (await this.db.attachmentsForRun(run.id)).some((a) => a.kind === "unaided");
        await this.move(run, recall ? "GRADE" : "OPEN_PR", `verifier passed ${cut(out.commit_sha, 12)}`);
      } else {
        await this.fixOrEscalate(
          run,
          { source: "verifier", verdict: out },
          `verifier failed (tamper_check ${py(out.tamper_check)}): ${py(out.summary)}`,
        );
      }
    } else if (s === "GRADE") {
      await this.move(run, "OPEN_PR", `graded ${out.grades.length} unaided attachment(s)`);
    } else if (s === "OPEN_PR") {
      if (out.invalidated) {
        await this.reverifyOrEscalate(run, out);
      } else if (out.ci === "failure") {
        await this.fixOrEscalate(run, { source: "ci", checks: out.ci_detail }, "CI failed on the PR");
      } else {
        const pr: Dict = { ...(run.pr || {}), ci: out.ci, done: true };
        await this.db.updateRun(run.id, { pr });
        log.info(`run ${run.id} finished: PR ${py(pr.url)}, CI ${py(out.ci)}`);
      }
    }
  }

  /**
   * A new commit on the run branch invalidated the verdict. Verify that commit; each
   * re-verification counts as a fix attempt, so the loop is bounded by max_fix_attempts.
   * A deleted branch goes back to IMPLEMENT through the normal fix loop.
   */
  async reverifyOrEscalate(run: Run, out: Dict): Promise<void> {
    const remote = out.remote_sha;
    const reason = `verdict invalidated: ${py(out.reason)}`;
    if (!remote) {
      await this.fixOrEscalate(run, { source: "open_pr", reason: out.reason }, reason);
    } else if (run.fix_attempts < this.ctx.cfg.limit("max_fix_attempts")) {
      await this.move(run, "VERIFY", cut(reason, 500), null, { head_sha: remote, fix_attempts: run.fix_attempts + 1 });
    } else {
      await this.escalate(run, `${reason} (after ${run.fix_attempts} fix attempts)`);
    }
  }

  async fixOrEscalate(run: Run, feedback: Dict, reason: string): Promise<void> {
    if (run.fix_attempts < this.ctx.cfg.limit("max_fix_attempts")) {
      const n = run.fix_attempts + 1;
      await this.move(run, "IMPLEMENT", cut(`fix attempt ${n}: ${reason}`, 500), n + 1, { fix_attempts: n, feedback });
    } else {
      await this.escalate(run, `${reason} (after ${run.fix_attempts} fix attempts)`);
    }
  }

  async escalate(run: Run, reason: string): Promise<void> {
    await this.comment(run, `${run.id}:escalated`, this.ctx.cfg.emit("escalated", run, { reason }));
    await this.notify(run, "ESCALATED", reason);
    await this.killCurrentSandbox(run);
    await this.move(run, "ESCALATED", cut(reason, 1000), null, { resume_state: run.state });
  }

  /** End the run. With `explain`, post the reason on the issue; the issue stays open for the maintainer. */
  async finish(run: Run, state: string, reason: string, explain: boolean): Promise<void> {
    if (explain) await this.comment(run, `${run.id}:rejected`, this.ctx.cfg.emit("rejected", run, { reason }));
    await this.killCurrentSandbox(run);
    await this.move(run, state, cut(reason, 1000));
  }

  async killCurrentSandbox(run: Run): Promise<void> {
    const step = await this.db.currentStep(run);
    if (step && ["running", "pending"].includes(step.status)) {
      if (step.sandbox_id) await this.ctx.sandboxes.delete(step.sandbox_id);
      // Guarded: a step that finished meanwhile keeps its outcome.
      await this.db.interruptStep(step.id, "run left the state");
    }
  }

  // ---- side channels (idempotent) ----

  async notify(run: Run, event: string, message: string, key = ""): Promise<void> {
    if (!this.ctx.cfg.notifyEvents.includes(event)) return;
    const k = `${run.id}:notify:${event}:${key}`;
    if (await this.db.effect(k)) return;
    message = this.ctx.redactor.text(message);
    try {
      await this.ctx.notifier.notify(event, run.id, run.issue_ref, run.ticket.url, message);
      await this.db.recordEffect(k, run.id, "notification", { event, message, at: now().toISOString() });
    } catch (error) {
      // A failed notice must not block the run.
      log.warning(`notification ${event} for ${run.id} failed: ${errText(error)}`);
    }
  }

  /** Post on the issue once per key. Agent text is redacted before it leaves the factory. */
  async comment(run: Pick<Run, "issue_ref">, key: string, body: string): Promise<void> {
    await this.ctx.intake.comment(run.issue_ref, key, this.ctx.redactor.text(body));
  }

  /** Emit `event` for this run, with the fields the step just produced (they are not on `run` yet). */
  markdown<N extends RunEvent>(event: N, run: Run, fields: Partial<Run>, data: EventData[N]): string {
    return this.ctx.cfg.emit(event, { ...run, ...fields }, data);
  }
}
