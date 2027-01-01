/**
 * The blueprint interpreter: the run state machine of a factory.
 *
 * A run starts in RECEIVED and follows the Scope driver's Transitions. Gates and Questions pause a
 * Stage and release its sandbox until someone replies. The root Scope's end runs delivery guardrails,
 * then Grading when needed, and opens a pull request. The scheduler records each Move in Postgres
 * so a restarted Orchestrator can resume the run from its last completed state.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { NewRunRequest } from "@factory/api";
import type { RunThreadPrompt, RunWorkspace } from "@factory/api";
import {
  ATTENTION_STATES,
  CORE_PHASES,
  describeRunState,
  FIXED_WAIT_STATES,
  isAttentionState,
  isResumableState,
  isTerminalState,
  isWaitState,
  QUEUED_STATE,
  TERMINAL_STATES,
} from "@factory/api/run-states";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";

import { CommentRejectedError, footerKey } from "./adapters/intake.js";
import type { Ticket } from "./adapters/intake.js";
import { redactTicket } from "./redact.js";
import {
  assignGrader,
  assignStage,
  GRADE_STATE,
  nextOf,
  isTransitionRole,
  scopeForStep,
  SCOPE_START_ROLE,
  RECORD_ROLE,
  selectRoute,
  stageOf,
} from "./blueprint.js";
import { assignmentFor } from "./blueprint.js";
import type { Next } from "./blueprint.js";
import type { BlueprintRoute, Config, FlatStage, Harness } from "./config.js";
import type { Ctx, EngineCtx, SandboxInfo } from "./ctx.js";
import { MAX_FOLLOW_UP_ATTEMPTS, now, runningSinceS } from "./db.js";
import type { Run, RunFields, Step } from "./db.js";
import { createEngineBus } from "./event-subscribers.js";
import { dispatchPending, incidentEvent, notificationEvent } from "./events.js";
import type { EventBus, NewEvent } from "./events.js";
import { createRunActions, routeRunActions, RunActionError } from "./engine-actions.js";
import type { EngineRunActions, RunActionOutcome, RunActions } from "./engine-actions.js";
import { fixAttemptsRemain, headBindingViolations, reworkRemains } from "./guardrails.js";
import { ForemanThread, MAX_FOLLOW_UP_LENGTH } from "./foreman-thread.js";
import { getLogger } from "./log.js";
import { runPrompt } from "./run-views.js";
import { decideReattach } from "./reattach.js";
import type { SandboxPresence } from "./reattach.js";
import { clock, sandboxStart } from "./sandbox-runner.js";
import { askingStep, gateVerdicts, requestText, spentSnapshot, waitStateOf } from "./waits.js";
import type { WaitReply } from "./waits.js";
import type { EventData, EventName } from "./templates.js";
import { completedStageStep, namedOutput, readStageOutputs } from "./worker-session.js";

export { routeRunActions, RunActionError, type RunActionOutcome, type RunActions };

const log = getLogger("factory.engine");

type Dict = Record<string, any>;

export const WAIT_STATES: ReadonlyArray<string> = FIXED_WAIT_STATES;
export const TERMINAL: ReadonlyArray<string> = TERMINAL_STATES;

/** Whether a step runs in this state: a leaf stage of the blueprint, or a core phase. */
export function isStepState(cfg: Pick<Config, "blueprint">, state: string): boolean {
  return CORE_PHASES.includes(state) || (cfg.blueprint?.stages.has(state) ?? false);
}

/** Whether an agent runs in this state: a stage or the Grading phase (OPEN_PR runs no agent). */
export function isAgentState(cfg: Pick<Config, "blueprint">, state: string): boolean {
  return state !== "OPEN_PR" && isStepState(cfg, state);
}

/** States a run can be stopped from via Stop: queued, active steps, or waits. */
export function isStoppable(cfg: Pick<Config, "blueprint">, state: string): boolean {
  return state === QUEUED_STATE || isStepState(cfg, state) || isWaitState(state);
}

/** States a run can be rewound or rerun from: every state Stop or Continue acts on. */
export function isRewindable(cfg: Pick<Config, "blueprint">, state: string): boolean {
  return isStoppable(cfg, state) || isResumableState(state);
}

/**
 * Seconds a run may stay in `state` before escalating, or null when the state has no timeout.
 * Queued, resumable, and permanent terminal states never time out. Steps and human waits use timeouts_minutes.
 */
export function stateTimeoutS(cfg: Pick<Config, "timeoutS">, state: string): number | null {
  const desc = describeRunState(state);
  if (desc.lifecycle === "Queued" || desc.lifecycle === "Resumable" || desc.lifecycle === "PermanentTerminal")
    return null;
  return cfg.timeoutS(state);
}

/**
 * Where a run is in its life: not started (queued), being worked on (active), waiting on a human,
 * or over (done: DONE, REJECTED, ESCALATED, CANCELLED).
 */
export type RunPhase = "queued" | "active" | "waiting" | "done";

export function runPhase(run: { state: string }): RunPhase {
  const desc = describeRunState(run.state);
  if (desc.terminal) return "done";
  if (desc.lifecycle === "Queued") return "queued";
  if (desc.lifecycle === "Active") return "active";
  return "waiting";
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
/** How often the issue of an incident whose run waits for the fix is read again; a new process reads it at once. */
export const INCIDENT_CHECK_INTERVAL_S = 300;
/** How long recovery tries to list the sandboxes after an Orchestrator restart before it re-attaches nothing. */
export const RECOVER_LIST_S = 60;
const UNREADABLE_RUN_REASON = "the run was stored before the definition format was recorded";

/** Python's s[:n]: the first n code points. */
/**
 * An unfinished run stored before the definition format was recorded. The factory cannot advance it, so it holds no
 * concurrency slot, blocks no new run for its issue and is left alone by recovery; an operator can only cancel it.
 */
export function isUnreadableOpenRun(run: Pick<Run, "definition_format" | "state">): boolean {
  return run.definition_format === null && !isTerminalState(run.state);
}

/** A piece of a notice: text, which is escaped for Slack, or a link the factory builds, whose URL is not. */
export type NoticePart = string | { url: string; label: string };

/** Text in Slack's mrkdwn with no markup of its own: `&`, `<` and `>` are the only characters Slack reads as control. */
function slackText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Was the ticket assigned to the factory again after this run ended? */
function reassignedAfter(t: Ticket, run: Run): boolean {
  return !!t.assigned_at && new Date(t.assigned_at).getTime() > run.state_entered_at.getTime();
}

function cut(text: string, limit: number): string {
  const codePoints = Array.from(text);
  return codePoints.length <= limit ? text : codePoints.slice(0, limit).join("");
}

/** Python's str() of a value that may be None. */
function pythonStr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  return String(v);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A route a Worker chose and where it leads. */
interface Picked {
  route: BlueprintRoute;
  next: Next;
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
  if (prompt.kind === "gate") return prompt.text;
  if (prompt.kind === "question") return [prompt.prompt, ...prompt.choices.map((c) => `- ${c}`)].join("\n\n");
  return prompt.reason;
}

export class Engine<C extends Ctx = Ctx> {
  lastIntake = 0;
  /**
   * When the last orphaned-sandbox sweep ran, in seconds (see SANDBOX_SWEEP_INTERVAL_S). Starts at construction: recover()
   * has just reaped what an Orchestrator restart left, so the first periodic sweep waits one interval.
   */
  lastSandboxSweep = Date.now() / 1000;
  readonly validateTicket: ValidateFunction;
  /** Step executions started by this engine and not yet finished. */
  readonly inflight = new Set<Promise<void>>();
  /** Loaded definition Configs keyed by full commit SHA, for runs pinned to older commits. */
  private readonly pinnedConfigs = new Map<string, Config>();
  private readonly actions: EngineRunActions;
  private readonly foreman: ForemanThread;
  /** The subscribers of this factory's events, wired once at startup. */
  private readonly bus: EventBus;

  constructor(readonly ctx: EngineCtx<C>) {
    this.bus = createEngineBus(ctx);
    const schema = JSON.parse(readFileSync(ctx.cfg.schemaPath("ticket.schema.json"), "utf8"));
    // Like jsonschema.validate: strict off, and "format" is an annotation, not an assertion.
    this.validateTicket = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
    this.actions = createRunActions({
      ctx,
      configForRun: (run) => this.configForRun(run),
      move: (run, state, reason, attempt, fields) => this.move(run, state, reason, attempt, fields),
      announce: (run, state, reason) => this.announce(run, state, reason),
      startRun: (t, automation, afterRunId, workspace, approvalId) =>
        this.startRun(t, automation, afterRunId, workspace, approvalId),
      assertTicket: (t) => this.assertTicket(t),
      newRunId: () => this.newRunId(),
      killCurrentSandbox: (run) => this.killCurrentSandbox(run),
      comment: (run, key, body) => this.comment(run, key, body),
      syncOperatorAction: (run, action, text) => this.syncOperatorAction(run, action, text),
      enterStage: (run, id, reason) => this.enterStage(run, id, reason),
      resumeWait: (run, reply, reason) => this.resumeWait(run, reply, reason),
      discardSnapshot: (snapshot) => this.discardSnapshot(snapshot),
    });
    this.foreman = new ForemanThread(ctx, this.actions);
  }

  private get db() {
    return this.ctx.db;
  }

  // ---- lifecycle ----

  /**
   * After an Orchestrator restart: each step that was running is re-attached to its sandbox, where its agent kept
   * working, or interrupted with the reason, to run again uncounted (reattach.ts decides). Then every sandbox of this
   * factory that no re-attached step holds is deleted. Nothing else runs in this process yet.
   */
  async recover(): Promise<void> {
    await this.db.recoverFollowUpDecisions(this.ctx.cfg.name);
    // The outage that ends here is stored as downtime before a re-attached step counts its time.
    await this.db.heartbeat(now(), DOWNTIME_GAP_S);
    const running = await this.db.runningSteps(this.ctx.cfg.name);
    // Only a re-attach waits for OpenSandbox to answer the listing. Otherwise it is listed once, as before re-attach.
    const reattaching = (this.ctx.reattach ?? true) && running.length > 0;
    const listed = await this.listForRecovery(reattaching ? RECOVER_LIST_S : 0);
    const held = new Set<string>();
    for (const step of running) {
      const run = await this.db.getRun(step.run_id);
      if (run && run.definition_format === null) {
        if (await this.db.interruptStep(step.id, `orchestrator restarted; ${UNREADABLE_RUN_REASON}`))
          log.info(`step ${step.id} of run ${run.id} interrupted: ${UNREADABLE_RUN_REASON}`);
        continue;
      }
      const plan = decideReattach({
        enabled: this.ctx.reattach ?? true,
        step: {
          status: step.status,
          provider: step.provider,
          state: step.state,
          stateSeq: step.state_seq,
          isFollowUp: Boolean(step.follow_up_id),
          sandboxId: step.sandbox_id,
          reattaches: step.reattaches.length,
          agentCommandUnknown: step.agent_commands.some((command) => command.id === null),
        },
        run: run && { state: run.state, stateSeq: run.state_seq, revertPending: Boolean(run.revert_pending) },
        stageHarness: this.stageHarness(step, run),
        sandbox: listed && this.presenceOf(step, listed),
      });
      if (plan.kind === "reattach") {
        // Held even when the fence fails: a step that is not started keeps its sandbox for the sweep to judge, not for recovery to delete.
        held.add(step.sandbox_id!);
        if (await this.db.recordReattach(step, now())) {
          log.info(`step ${step.id} re-attached to its sandbox ${step.sandbox_id} after an Orchestrator restart`);
          this.startStep(step.id, run ?? undefined);
        } else log.info(`step ${step.id} changed before it could be re-attached; it is not started`);
        continue;
      }
      if (await this.db.interruptStep(step.id, `orchestrator restarted; ${plan.reason}`))
        log.info(`step ${step.id} interrupted by an Orchestrator restart (${plan.reason}); it will run again`);
    }
    if (listed === null) return;
    for (const sb of listed.filter((info) => this.isOwn(info) && !held.has(info.id))) {
      try {
        await this.ctx.sandboxes.delete(sb.id);
        log.info(`deleted leftover sandbox ${sb.id}`);
      } catch (error) {
        log.warning(`could not delete leftover sandbox ${sb.id}: ${errText(error)}`);
      }
    }
  }

  sendFollowUp(runId: string, author: string, text: string): Promise<RunActionOutcome> {
    return this.foreman.send(runId, author, text);
  }

  decideFollowUp(runId: string, id: string, approve: boolean): Promise<RunActionOutcome> {
    return this.foreman.decide(runId, id, approve);
  }

  /** The Harness the run's pinned definition gives the Step, if it can still run. */
  private stageHarness(step: Step, run: Pick<Run, "id" | "definition_sha"> | null): Harness | null {
    const cfg = run ? this.configForRun(run) : this.ctx.cfg;
    const blueprint = cfg.blueprint;
    if (step.follow_up_id) {
      return blueprint ? assignmentFor(cfg, step.state, step.role).provider : null;
    }
    if (
      !blueprint ||
      (!blueprint.stages.has(step.state) &&
        !(step.state === QUEUED_STATE && step.role === RECORD_ROLE.transition && blueprint.startTransitions))
    )
      return null;
    return assignmentFor(cfg, step.state, step.role).provider;
  }

  /**
   * Every sandbox the server lists, for recovery. With a budget, OpenSandbox may still be starting: the listing is tried
   * again, waiting longer each time, until the budget is spent. Null when it never answered; recovery then re-attaches nothing.
   */
  private async listForRecovery(budgetS: number): Promise<Array<SandboxInfo> | null> {
    const timer = clock(this.ctx.clock);
    const startMs = timer.now();
    for (let waitMs = 1000; ; waitMs = Math.min(waitMs * 2, 15_000)) {
      try {
        return await this.ctx.sandboxes.list();
      } catch (error) {
        const leftMs = budgetS * 1000 - (timer.now() - startMs);
        if (leftMs <= 0) {
          log.warning(`could not list the sandboxes; no step is re-attached: ${errText(error)}`);
          return null;
        }
        log.warning(`could not list the sandboxes; trying again: ${errText(error)}`);
        await timer.sleep(Math.min(waitMs, leftMs));
      }
    }
  }

  /** Whether the listing holds the step's sandbox as this factory's own sandbox of that step. */
  private presenceOf(step: Step, listed: Array<SandboxInfo>): SandboxPresence {
    const info = listed.find((sb) => sb.id === step.sandbox_id);
    if (info === undefined) return "missing";
    return this.isOwn(info) && info.metadata?.["factory-step"] === step.id ? "present" : "foreign";
  }

  private isOwn(sb: SandboxInfo): boolean {
    const env = this.ctx.cfg.environment ?? null;
    return (sb.metadata || {}).factory === this.ctx.cfg.name && ((sb.metadata || {})["factory-env"] || null) === env;
  }

  /** The sandboxes this factory created. Another factory on the same Docker host may list the same sandboxes, so only its own. */
  private async ownSandboxes(): Promise<Array<SandboxInfo>> {
    return (await this.ctx.sandboxes.list()).filter((sb) => this.isOwn(sb));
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
        if (
          step &&
          ["running", "pending"].includes(step.status) &&
          (step.sandbox_id === null || step.sandbox_id === sb.id)
        ) {
          await this.db.interruptStep(step.id, "orphaned sandbox reaped");
        }
      } catch (error) {
        log.warning(`could not sweep sandbox ${sb.id}: ${errText(error)}`);
      }
    }
  }

  /**
   * Whether a running step still holds this sandbox at the same run state and state_seq, with no pending Revert.
   * Follow-ups and conditional start Transitions can run outside Stage states. A running step with no sandbox id is in
   * AgentSandbox.enter()'s creation window (the sandbox exists, the step has not recorded it), so that sandbox counts as
   * live and the sweep must not delete it mid-creation. If the run moved on in that window, enter() deletes the sandbox
   * itself; if the step ends without recording it, the next sweep finds the step no longer running and deletes it.
   */
  private async sandboxIsLive(sb: SandboxInfo): Promise<boolean> {
    const runId = sb.metadata?.["factory-run"];
    const stepId = sb.metadata?.["factory-step"];
    if (!runId || !stepId) return false;
    const run = await this.db.getRun(runId);
    if (!run || run.revert_pending) return false;
    const step = await this.db.getStep(stepId);
    if (
      !step ||
      step.run_id !== run.id ||
      step.state !== run.state ||
      step.state_seq !== run.state_seq ||
      step.status !== "running"
    )
      return false;
    if (step.sandbox_id !== null && step.sandbox_id !== sb.id) return false;
    const cfg = this.configForRun(run);
    return (
      isStepState(cfg, run.state) ||
      Boolean(step.follow_up_id) ||
      (run.state === QUEUED_STATE &&
        step.role === RECORD_ROLE.transition &&
        cfg.startTransitions(run.automation) !== undefined)
    );
  }

  /** Run a claimed step in the background (engine.py start_step_thread), scoped to its run's pinned Config. */
  startStep(stepId: string, run?: Pick<Run, "id" | "definition_sha">): void {
    const executeStep = async (): Promise<void> => {
      const owner =
        run ??
        (this.ctx.loadDefinition
          ? await this.db.getStep(stepId).then((step) => (step ? this.db.getRun(step.run_id) : null))
          : null);
      const stepCtx = owner ? this.ctxForRun(owner) : this.ctx;
      await stepCtx.execute(stepCtx, stepId);
    };
    const p = executeStep()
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

  /** Deliver this factory's pending events. A failure is logged: a later tick tries again, and the run does not wait for it. */
  async dispatchEvents(): Promise<void> {
    try {
      await dispatchPending(this.db, this.bus, this.ctx.cfg.name, (text) => this.ctx.redactor.text(text));
    } catch (error) {
      log.warning(`could not dispatch events: ${errText(error)}`);
    }
  }

  async releaseSessionSnapshots(): Promise<void> {
    try {
      for (const snapshot of await this.db.pendingSessionSnapshotReleases(this.ctx.cfg.name)) {
        try {
          await this.ctx.sandboxes.deleteSnapshot(snapshot, true);
          await this.db.recordSessionSnapshotRelease(snapshot);
        } catch (error) {
          log.warning(`could not release Worker session snapshot ${snapshot}: ${errText(error)}`);
        }
      }
    } catch (error) {
      log.warning(`could not list Worker session snapshots for release: ${errText(error)}`);
    }
  }

  async tick(): Promise<void> {
    await this.db.heartbeat(now(), DOWNTIME_GAP_S);
    await this.dispatchEvents();
    await this.releaseSessionSnapshots();
    try {
      if (Date.now() / 1000 - this.lastIntake >= this.ctx.cfg.pollIntervalS) {
        this.lastIntake = Date.now() / 1000;
        await this.intake();
      }
    } finally {
      await this.repairThreads(); // logs its own failure: a failed intake must not leave runs without a thread
    }
    // No step reads or pushes under a name that may now belong to another repository.
    if (this.ctx.intake.repository && !this.targetFollowed) return;
    // A Revert a crash left pending finishes first: its branch push is the one the run's state waits on.
    for (const run of (await this.db.pendingReverts(this.ctx.cfg.name)).filter(
      (run) => run.definition_format !== null,
    )) {
      const pending = run.revert_pending;
      if (!pending) continue;
      try {
        // Before the push, as operatorMove does for a Revert: stop the superseded sandbox before restoring the branch.
        const beforePush = async () => {
          await this.killCurrentSandbox(run);
        };
        if (await this.ctx.pushBroker.recover(run, beforePush)) {
          // The Revert's move makes the state change in its own transaction: the snapshot it spends is deleted here, as move() does.
          const spent = spentSnapshot(run, pending.move.state, pending.move.fields);
          if (spent) await this.discardSnapshot(spent);
          await this.announce(run, pending.move.state, pending.move.reason);
        }
      } catch (error) {
        log.exception(
          `finishing the revert of run ${run.id} failed; a pinned sha the factory refuses or cannot find, or a branch that moved on GitHub, drops the revert; any other failure is retried next tick`,
          error,
        );
      }
    }
    if (Date.now() / 1000 - this.lastSandboxSweep >= SANDBOX_SWEEP_INTERVAL_S) {
      this.lastSandboxSweep = Date.now() / 1000;
      await this.sweepSandboxes();
    }
    const runs = await this.db.openRuns(this.ctx.cfg.name);
    runs.push(...(await this.db.pendingFollowUpRuns(this.ctx.cfg.name)));
    for (const run of runs) {
      try {
        await this.advance(run);
      } catch (error) {
        if (error instanceof RunChangedError) log.info(error.message);
        else log.exception(`advancing run ${run.id} failed`, error);
      }
    }
    // After the open runs, so a slow GitHub delays no active run.
    await this.continueFixedRuns();
  }

  /** When each waiting incident's issue was last read in this process, in seconds, by key. */
  private readonly incidentChecks = new Map<string, number>();
  /** Fix commits the core this process runs does not contain, as `repository@commit`: its revision cannot change. */
  private readonly undeployedFixes = new Set<string>();

  /**
   * Continue each run that escalated with an incident once the incident's fix is deployed: its issue was closed as
   * completed by a merged pull request or a commit, and the core this process runs (`ctx.revision`) contains that
   * commit. A deploy starts a new process, which reads every waiting incident on its first tick. A run that moved since
   * its escalation waits no more; an issue closed any other way leaves the run to a person.
   */
  private async continueFixedRuns(): Promise<void> {
    const { incidents: tracker, revision } = this.ctx;
    if (!tracker || !revision) return;
    const at = Date.now() / 1000;
    const due = (await this.db.awaitingIncidents(this.ctx.cfg.name)).filter(
      (incident) =>
        at - (this.incidentChecks.get(incident.key) ?? Number.NEGATIVE_INFINITY) >= INCIDENT_CHECK_INTERVAL_S,
    );
    for (const incident of due) {
      this.incidentChecks.set(incident.key, at);
      try {
        const resolution = await tracker.resolution(incident.repository, incident.number);
        if (resolution.state !== "fixed") continue;
        const fix = `${incident.repository}@${resolution.commit}`;
        if (this.undeployedFixes.has(fix)) continue;
        if (!(await tracker.contains(incident.repository, resolution.commit, revision))) {
          this.undeployedFixes.add(fix);
          continue;
        }
        const reason = `resumed: the fix of ${incident.url} (${resolution.commit.slice(0, 12)}) is deployed`;
        await this.actions.continueFixed(incident.run_id, incident.state_seq, reason);
        log.info(`run ${incident.run_id}: ${reason}`);
      } catch (error) {
        // A run an operator moved meanwhile is no longer waiting; anything else is read again after the interval.
        if (error instanceof RunActionError) log.info(`run ${incident.run_id}: not continued: ${error.message}`);
        else log.exception(`reading incident ${incident.url} of run ${incident.run_id} failed`, error);
      }
    }
  }

  // ---- intake ----

  async intake(): Promise<void> {
    await this.followTarget();
    const matches = await this.ctx.intake.poll();
    const openRefs = new Set(matches.map(([, t]) => t.ref));
    for (const [automation, t] of matches) {
      const last = await this.db.runForIssue(t.ref, this.ctx.cfg.name);
      if (last && !isUnreadableOpenRun(last) && !(isTerminalState(last.state) && reassignedAfter(t, last))) continue;
      await this.startRun(t, automation, last?.id ?? null);
    }
    for (const run of (await this.db.openRuns(this.ctx.cfg.name)).filter((run) => !isUnreadableOpenRun(run))) {
      if (run.ticket.source === "question" || run.state === "OPEN_PR" || run.state === "STOPPED") continue;
      try {
        if (!openRefs.has(run.issue_ref)) {
          const t = await this.ctx.intake.get(run.issue_ref);
          if (t.state === "closed") {
            await this.finish(run, "REJECTED", "issue closed by a person", false);
            continue;
          }
        }
      } catch (error) {
        if (!(error instanceof RunChangedError)) throw error;
        log.info(error.message); // an operator action moved the run meanwhile; the next tick reads it again
      }
    }
  }

  /** Whether this process has found the target repository by its id yet: until then the name in factory.yaml may be another repository's. */
  private targetFollowed = false;

  /** The repository names whose runs GitHub has already been asked about in this process. */
  private claimedNames = new Set<string>();

  /**
   * Runs stored before tickets carried a repository id know their repository only by the name in their ref. Ask GitHub
   * what repository each such name is (a renamed repository answers to its old name until another takes it) and record
   * its id on those runs, so the rename that follows brings them up to the new name.
   */
  private async claimLegacyRuns(): Promise<void> {
    for (const name of await this.db.unclaimedRepoNames()) {
      const key = name.toLowerCase();
      if (this.claimedNames.has(key)) continue;
      this.claimedNames.add(key);
      try {
        const found = await this.ctx.intake.identify?.(name);
        if (found) await this.db.claimRuns(name, found.id);
      } catch (error) {
        this.claimedNames.delete(key); // the next tick asks again
        log.warning(`could not ask GitHub which repository ${name} is: ${errText(error)}`);
      }
    }
  }

  /** The target repository's name as GitHub gave it last tick, to log a change once. */
  private targetName: string | null = null;

  /**
   * Find the target repository by the id it had when this factory first read it, not by the name in factory.yaml:
   * GitHub may have renamed it, and another repository may have taken the old name. The intake, the clone and the
   * push use its current name from here on, and the runs it started are brought up to that name, so an issue that
   * has a run is never started twice.
   */
  private async followTarget(): Promise<void> {
    const { cfg, intake } = this.ctx;
    if (!intake.repository) return;
    const named = cfg.targetRepo;
    const pinned = await this.db.targetRepoId(cfg.name, named);
    const repo = await intake.repository(pinned);
    this.targetFollowed = true;
    if (!repo) return;
    if (pinned === null) await this.db.pinTargetRepo(cfg.name, named, repo.id);
    cfg.setCurrentTargetRepo(repo.name);
    await this.claimLegacyRuns();
    await this.db.followRepoRename(repo);
    if (this.targetName !== repo.name && repo.name.toLowerCase() !== named.toLowerCase())
      log.warning(
        `${named} in factory.yaml is now ${repo.name} on GitHub; the factory works on ${repo.name}. Update factory.yaml and its automations to the new name`,
      );
    this.targetName = repo.name;
  }

  /**
   * A RECEIVED run of this factory for the ticket. `after` is the issue's latest run as the caller
   * saw it (or undefined to insert unconditionally); null when another run for the issue came first.
   * `workspace` (default: the factory's `runs.new.workspace`) says where the run starts: on a branch of its own, or, with
   * `current-checkout`, on the branch of the run `after` when that run has one.
   */
  private async startRun(
    t: Ticket,
    automation: string | null,
    after?: string | null,
    workspace: RunWorkspace = this.ctx.cfg.newRunWorkspace,
    approvalId?: string,
  ): Promise<Run | null> {
    this.assertTicket(t);
    const runId = this.newRunId();
    const branch = workspace === "current-checkout" && after ? ((await this.db.getRun(after))?.branch ?? null) : null;
    const run = await this.db.createRun(
      runId,
      this.ctx.cfg.name,
      this.storedTicket(t),
      this.ctx.cfg.version,
      automation,
      after,
      branch,
      approvalId,
      this.ctx.cfg.githubFolder?.sha ?? null,
    );
    if (run) log.info(`new run ${runId} for ${t.ref}`);
    return run;
  }

  async createOperatorRun(author: string, request: NewRunRequest): Promise<RunActionOutcome> {
    const { cfg, db, intake, redactor } = this.ctx;
    if (request.kind === "task") {
      await this.followTarget();
      const ticket = await intake.get(`${cfg.currentTargetRepo}#${request.issue}`);
      if (ticket.state !== "open") throw new RunActionError("invalid", "Choose an open issue.");
      const last = await db.runForIssue(ticket.ref, cfg.name);
      if (last && !isTerminalState(last.state) && !isUnreadableOpenRun(last))
        throw new RunActionError("wrong_state", "This issue already has an open run.");
      const run = await this.startRun(ticket, null, last?.id ?? null);
      if (!run) throw new RunActionError("wrong_state", "A new run for this issue already started.");
      return { run };
    }

    const text = request.text.trim();
    if (!text || text.length > MAX_FOLLOW_UP_LENGTH) throw new RunActionError("invalid", "Enter a question.");
    const runId = this.newRunId();
    const question = redactor.text(text);
    const ticket: Ticket = {
      source: "question",
      ref: `question:${runId}`,
      repo: "",
      number: 1,
      title: cut(question.split("\n", 1)[0]!, 120),
      body: question,
      url: `urn:factory:question:${runId}`,
      author: redactor.text(author),
      labels: [],
      state: "open",
      created_at: now().toISOString(),
      comments: [],
    };
    this.assertTicket(ticket);
    return {
      run: await db.createQuestionRun(
        {
          runId,
          factory: cfg.name,
          ticket,
          version: cfg.version,
          automation: null,
          definitionSha: cfg.githubFolder?.sha ?? null,
        },
        { id: randomUUID(), author: ticket.author, text: question },
      ),
    };
  }

  /** The ticket as a run stores it: its title, body and comments redacted, like every other stored text. */
  private storedTicket(t: Ticket): Ticket {
    return redactTicket(t, (text) => this.ctx.redactor.text(text));
  }

  /** Throws when the ticket does not match ticket.schema.json, so no run can start from it. */
  private assertTicket(t: Ticket): void {
    // Typed as boolean so the ajv type predicate does not narrow `t` to never in the throw branch.
    const valid: boolean = this.validateTicket(t);
    if (!valid) {
      throw new Error(
        `ticket ${t.ref} does not match ticket.schema.json: ${JSON.stringify(this.validateTicket.errors)}`,
      );
    }
  }

  /** A new run id: `run-` then the UTC start date (YYYYMMDD) then six random hex digits. */
  private newRunId(): string {
    const d = now().toISOString();
    return `run-${d.slice(0, 4)}${d.slice(5, 7)}${d.slice(8, 10)}-${randomBytes(3).toString("hex")}`;
  }

  /** The Config this run is pinned to: its recorded definition_sha when available, else the factory's current Config. */
  configForRun(run: Pick<Run, "id" | "definition_sha">): Config {
    const sha = run.definition_sha ?? null;
    if (sha === null || sha === this.ctx.cfg.githubFolder?.sha) return this.ctx.cfg;
    const cached = this.pinnedConfigs.get(sha);
    if (cached) {
      cached.setCurrentTargetRepo(this.ctx.cfg.currentTargetRepo);
      return cached;
    }
    const loaded = this.ctx.loadDefinition?.(sha) ?? null;
    if (loaded === null) {
      log.warning(
        `run ${run.id} is pinned to definition ${sha}, which is unavailable; using current ${this.ctx.cfg.githubFolder?.sha ?? this.ctx.cfg.version}`,
      );
      return this.ctx.cfg;
    }
    loaded.setCurrentTargetRepo(this.ctx.cfg.currentTargetRepo);
    this.pinnedConfigs.set(sha, loaded);
    return loaded;
  }

  /** A context view scoped to the run's pinned Config. */
  private ctxForRun(run: Pick<Run, "id" | "definition_sha">): EngineCtx<C> {
    const cfg = this.configForRun(run);
    return cfg === this.ctx.cfg ? this.ctx : { ...this.ctx, cfg };
  }

  private blueprintFor(run: Pick<Run, "id" | "definition_sha">) {
    const bp = this.configForRun(run).blueprint;
    if (bp === null) throw new Error("the definition declares no blueprint stages");
    return bp;
  }

  private stageFor(run: Pick<Run, "id" | "definition_sha">, id: string): FlatStage {
    return stageOf(this.blueprintFor(run), id);
  }

  // ---- operator actions (delegated to engine-actions.ts) ----

  answerRun(runId: string, answer: string, stateSeq: number): Promise<RunActionOutcome> {
    return this.actions.answerRun(runId, answer, stateSeq);
  }

  retryRun(runId: string, note?: string): Promise<RunActionOutcome> {
    return this.actions.retryRun(runId, note);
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

  restartRun(runId: string, stateSeq?: number, workspace?: RunWorkspace): Promise<RunActionOutcome> {
    return this.actions.restartRun(runId, stateSeq, workspace);
  }

  rewindRun(runId: string, step: string, stateSeq?: number, revert = false): Promise<RunActionOutcome> {
    return this.actions.rewindRun(runId, step, stateSeq, revert);
  }

  rerunRun(runId: string, step: string, stateSeq?: number, revert = false): Promise<RunActionOutcome> {
    return this.actions.rerunRun(runId, step, stateSeq, revert);
  }

  replyRun(runId: string, stateSeq: number, reply: string): Promise<RunActionOutcome> {
    return this.actions.replyRun(runId, stateSeq, reply);
  }

  // ---- moves ----

  /**
   * The only way a run changes state: one transaction that also writes run_states. It applies only
   * if the run is still as `run` was read; otherwise it throws RunChangedError and changes nothing.
   */
  /** `rework` names the Stage this move sends the work back to, when it counts as a send-back: its rework count rises with the move. */
  async move(
    run: Run,
    state: string,
    reason: string,
    attempt: number | null = null,
    fields: RunFields = {},
    events: Array<NewEvent> = [],
    rework: string | null = null,
  ): Promise<void> {
    // The one write to run_states: its reason is redacted here, whatever text the caller built it from.
    const stored = this.ctx.redactor.text(reason);
    const spent = spentSnapshot(run, state, fields);
    const scope = run.scope_handoff?.stage;
    const clearHandoff = scope !== undefined && !isResumableState(state) && (run.state === scope || state !== scope);
    const clearScopeFeedback =
      run.feedback?.scopeEntry === true &&
      !isResumableState(state) &&
      !(isResumableState(run.state) && state === run.resume_state) &&
      this.configForRun(run).blueprint?.stages.get(state)?.parent !== run.state;
    const clearWaitFeedback =
      run.feedback?.source === "wait" && (isTerminalState(state) || fields.wait_snapshot_id === null);
    const applied: RunFields = {
      ...(clearScopeFeedback || clearWaitFeedback ? { feedback: null } : {}),
      ...(clearHandoff ? { scope_handoff: null } : {}),
      ...(this.losesFixCredit(run, state) ? { fix_credit_scope: null } : {}),
      ...fields,
      ...(spent ? { wait_snapshot_id: null } : {}),
    };
    if (!(await this.db.move(run.id, state, stored, attempt, applied, run.state_seq, events, rework)))
      throw new RunChangedError(run);
    if (spent) await this.discardSnapshot(spent);
    await this.announce(run, state, stored);
  }

  /**
   * Whether a move to `state` ends the fix credit the run holds. It ends on any implement entry (that entry spends it), and on
   * any move out of the credit Scope's subtree, delivery phases included. A Stop, an Escalate, a wait and a Continue keep it.
   */
  private losesFixCredit(run: Run, state: string): boolean {
    const scope = run.fix_credit_scope;
    if (scope === undefined || scope === null) return false;
    if (isResumableState(state) || isWaitState(state)) return false;
    const cfg = this.configForRun(run);
    const stage = cfg.blueprint?.stages.get(state);
    return (
      stage === undefined || assignStage(cfg, stage).kind === "implement" || !this.lineage(run, stage).includes(scope)
    );
  }

  /** What a committed move leaves behind: its log line, and a Run Thread when the state needs a person. */
  private async announce(run: Run, state: string, reason: string | null): Promise<void> {
    log.info(`run ${run.id}: ${run.state} -> ${state} (${reason})`);
    if (isAttentionState(state)) await this.openThread(run.id);
  }

  /**
   * Give every run that needs a person a thread, whatever went wrong when it entered its state (a
   * failed create, a restart between the move and the create). It looks at the states themselves,
   * not at open runs: ESCALATED is terminal, so no other sweep revisits it. A run that a newer run
   * of its issue replaced gets none.
   */
  async repairThreads(): Promise<void> {
    try {
      for (const runId of await this.db.runsWithoutThread(this.ctx.cfg.name, ATTENTION_STATES))
        await this.openThread(runId);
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

  /** Seconds the factory has been running since the run entered its state: wall time minus downtime. `limitS` is the limit the caller checks the age against: a step's timeout, or a gate's own limit. */
  async runningAgeS(run: Run, limitS: number = this.configForRun(run).timeoutS(run.state)): Promise<number> {
    return this.runningAgeSince(run.state_entered_at, limitS);
  }

  private async runningAgeSince(enteredAt: Date, limitS: number, at?: Date): Promise<number> {
    at ??= now();
    const wallS = (at.getTime() - enteredAt.getTime()) / 1000;
    if (wallS <= limitS) return wallS; // within the limit either way: skip the query
    return runningSinceS((from, to) => this.db.downtimeS(from, to), enteredAt, at);
  }

  private async timeoutReason(run: Run, step: Step | null | undefined): Promise<string | null> {
    const cfg = this.configForRun(run);
    if (step && isTransitionRole(step.role)) {
      const limit = cfg.timeoutS(run.state);
      if (
        step.started_at === null ||
        (await this.runningAgeSince(step.started_at, limit, step.finished_at ?? undefined)) <= limit
      )
        return null;
      const minutes = Math.floor(limit / 60);
      const driver = scopeForStep(this.blueprintFor(run), step.state, step.role) === null ? "Foreman" : "Scope driver";
      return `The ${driver}'s choice timed out after ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
    }
    const limit = stateTimeoutS(cfg, run.state);
    if (limit === null) return null;
    const age =
      step?.status === "succeeded" && step.finished_at
        ? await this.runningAgeSince(run.state_entered_at, limit, step.finished_at)
        : await this.runningAgeS(run, limit);
    if (age <= limit) return null;
    const label = await this.waitLabel(run);
    return `${label} timed out after ${Math.floor(limit / 60)} minutes`;
  }

  private async waitLabel(run: Run): Promise<string> {
    if (run.state !== "AWAIT_GATE") return run.state;
    const asked = askingStep(await this.db.stepsForRun(run.id), run.state);
    return asked ? `Gate ${asked.outcome?.gate}` : "Gate";
  }

  async activeRuns(): Promise<number> {
    const runs = (await this.db.openRuns(this.ctx.cfg.name)).filter((run) => !isUnreadableOpenRun(run));
    const active = new Set(runs.filter((run) => isAgentState(this.configForRun(run), run.state)).map((run) => run.id));
    const starting = await Promise.all(
      runs
        .filter((run) => run.state === QUEUED_STATE && this.configForRun(run).startTransitions(run.automation))
        .map((run) => this.db.workflowStep(run.id, run.state_seq)),
    );
    for (const step of starting) if (step) active.add(step.run_id);
    const running = await this.db.runningSteps(this.ctx.cfg.name);
    for (const step of running) if (step.follow_up_id) active.add(step.run_id);
    return active.size;
  }

  async advance(run: Run): Promise<void> {
    // A pending Revert holds the run until tick's recovery pushes its branch and makes its move.
    if (run.definition_format === null || run.revert_pending) return;
    const cfg = this.configForRun(run);
    const state = run.state;
    const desc = describeRunState(state);
    const blueprint = cfg.blueprint;
    const latest = await this.db.currentStep(run);
    const workflow = latest?.follow_up_id ? await this.db.workflowStep(run.id, run.state_seq) : latest;
    if (run.ticket.source === "question" && state === QUEUED_STATE) {
      const turn = (await this.db.followUps(run.id))[0];
      if (turn?.step?.status === "succeeded") {
        await this.move(run, "DONE", "answered by the Foreman");
      } else if (!turn || turn.failure_count >= MAX_FOLLOW_UP_ATTEMPTS) {
        await this.move(run, "ESCALATED", "the Foreman could not answer the question");
      } else {
        await this.foreman.advance(
          run,
          latest ?? null,
          null,
          (step) => this.start(step, run),
          async () => (await this.activeRuns()) < this.ctx.cfg.limit("max_concurrent_runs"),
        );
      }
      return;
    }
    if (run.ticket.source === "question" && (state === "STOPPED" || state === "CANCELLED" || state === "ESCALATED"))
      return;
    if (desc.lifecycle !== "Queued") {
      const canStart = async () =>
        isAgentState(cfg, state) || (await this.activeRuns()) < this.ctx.cfg.limit("max_concurrent_runs");
      if (await this.foreman.advance(run, latest ?? null, workflow ?? null, (step) => this.start(step, run), canStart))
        return;
    }
    if (desc.lifecycle === "Resumable" || desc.lifecycle === "PermanentTerminal") return;
    const choosingStart = desc.lifecycle === "Queued" && cfg.startTransitions(run.automation) !== undefined;
    const step = choosingStart || isStepState(cfg, state) ? workflow : undefined;
    const timeout = await this.timeoutReason(run, step);
    if (timeout !== null) {
      await this.escalate(run, timeout);
      return;
    }
    if (desc.lifecycle === "Queued") {
      if (choosingStart) {
        if (step || (await this.activeRuns()) < this.ctx.cfg.limit("max_concurrent_runs")) {
          await this.driveStep(run, step);
        }
        return;
      }
      if ((await this.activeRuns()) < this.ctx.cfg.limit("max_concurrent_runs")) {
        let entry: string;
        try {
          entry = cfg.entryStage(run.automation);
        } catch (error) {
          await this.escalate(run, `the run cannot start: ${errText(error)}`);
          return;
        }
        await this.enterStage(run, entry, "picked from the queue");
      }
    } else if (isStepState(cfg, state)) {
      const stage = blueprint?.stages.get(state);
      if (stage?.scopeStart && step === null) await this.driveScope(run, stage, stage.scopeStart);
      else await this.driveStep(run, step);
    }
  }

  private async driveScope(run: Run, stage: FlatStage, start: NonNullable<FlatStage["scopeStart"]>): Promise<void> {
    if (run.scope_handoff?.stage === stage.id) {
      return this.completeOfsStage(run, stage, { outputs: run.scope_handoff.outputs }, null);
    }
    if (start.unconditional) return this.enterStage(run, start.routes[0]!.to, `start of Scope '${stage.id}'`);
    return this.driveStep(run, null, SCOPE_START_ROLE);
  }

  async driveStep(run: Run, current?: Step | null, role?: string): Promise<void> {
    let step = current === undefined ? await this.db.currentStep(run) : current;
    if (step?.follow_up_id) step = await this.db.workflowStep(run.id, run.state_seq);
    if (step === null) {
      let created: { role: string | null; model: string | null; provider: Step["provider"] };
      try {
        created = this.stepRecord(run, run.state, run.state === QUEUED_STATE ? RECORD_ROLE.transition : role);
      } catch (error) {
        await this.escalate(run, `${run.state} cannot run: ${errText(error)}`);
        return;
      }
      step = await this.db.createStep(run, created.role, created.model, await this.nextTry(run), created.provider);
      if (step === null) {
        // The run moved on after it was read (a Stop, a move): the next tick reads it again and acts on its new state.
        log.info(`run ${run.id}: ${run.state} moved before its step was created; the next tick reads it again`);
        return;
      }
    }
    const st = step.status;
    if (st === "pending") {
      await this.start(step, run);
    } else if (st === "interrupted") {
      await this.retry(run, step, false);
    } else if (st === "failed") {
      const routing = isTransitionRole(step.role);
      if (routing && step.outcome?.retryable === false) {
        await this.escalate(run, pythonStr(step.error), {}, this.incident(run, pythonStr(step.error), 1));
        return;
      }
      const tries = (await this.db.stepsForRun(run.id)).filter(
        (earlier) =>
          earlier.state_seq === run.state_seq &&
          !earlier.follow_up_id &&
          earlier.status === "failed" &&
          isTransitionRole(earlier.role) === routing,
      );
      if (tries.length <= this.configForRun(run).limit("max_step_retries")) {
        await this.retry(run, step, true);
      } else {
        await this.escalate(
          run,
          `${run.state} step failed: ${pythonStr(step.error)}`,
          {},
          this.incident(run, pythonStr(step.error), tries.length),
        );
      }
    } else if (st === "succeeded") {
      await this.onSuccess(run, step);
    }
  }

  /**
   * What a new step of the state records: the run-record role, model and Harness of the Worker its stage resolves
   * to. OPEN_PR runs no agent. A state that is no stage throws.
   */
  private stepRecord(
    run: Pick<Run, "id" | "definition_sha">,
    state: string,
    role?: string,
  ): { role: string | null; model: string | null; provider: Step["provider"] } {
    const cfg = this.configForRun(run);
    if (state === "OPEN_PR") return { role: null, model: null, provider: "claude" };
    if (state === GRADE_STATE) {
      const a = assignGrader(cfg);
      return { role: RECORD_ROLE[a.kind], model: a.model, provider: a.provider };
    }
    const a = assignmentFor(cfg, state, role);
    return { role: role ?? RECORD_ROLE[a.kind], model: a.model, provider: a.provider };
  }

  private async nextTry(run: Run, last = 0): Promise<number> {
    return Math.max(last, (await this.db.currentStep(run))?.try ?? 0) + 1;
  }

  async retry(run: Run, step: Step, count: boolean): Promise<void> {
    const fresh = await this.db.createStep(
      run,
      step.role,
      step.model,
      await this.nextTry(run, step.try),
      step.provider,
    );
    if (fresh === null) return; // the run moved on since it was read: as driveStep, the next tick decides
    log.info(`run ${run.id}: ${run.state} step retry ${fresh.id} (${count ? "counted" : "after interruption"})`);
    await this.start(fresh, run);
  }

  /** Claim a pending step and run it in the background; the next tick reads its result. */
  async start(step: Pick<Step, "id">, run?: Pick<Run, "id" | "definition_sha">): Promise<void> {
    if (await this.db.claimStep(step.id)) this.startStep(step.id, run);
  }

  // ---- outcomes ----

  /** Handle a completed Step. In OFS 0.1, the enclosing Scope routes after a Stage completes. */
  async onSuccess(run: Run, step: Step): Promise<void> {
    if (isTransitionRole(step.role)) {
      await this.onTransition(run, step);
      return;
    }
    const outcome = step.outcome as Dict;
    // The step resumed from a wait has ended: the snapshot it resumed from is spent, whatever the step chose next.
    if (run.wait_snapshot_id || run.feedback?.source === "wait") run = await this.spendWaitSnapshot(run);
    // A Worker's request in any Stage: the run waits for a person.
    const wait = waitStateOf(outcome);
    if (wait !== null) return this.enterWait(run, step, wait);
    const state = run.state;
    if (state === GRADE_STATE) {
      await this.move(run, "OPEN_PR", `graded ${outcome.grades.length} unaided attachment(s)`);
    } else if (state === "OPEN_PR") {
      if (outcome.invalidated) {
        await this.reverifyOrEscalate(run, outcome);
      } else if (outcome.changes_requested) {
        await this.fixOrEscalate(
          run,
          { source: "review", pr: run.pr?.url, requests: outcome.changes_requested },
          "Changes requested on the PR",
        );
      } else if (outcome.merge_pending) {
        if (clock(this.ctx.clock).now() >= outcome.recheck_at) await this.retry(run, step, false);
      } else if (outcome.merge_error) {
        await this.escalate(run, outcome.merge_error);
      } else if (outcome.merged_at && outcome.merge_commit_sha) {
        const pr = { ...run.pr, ...outcome, done: true };
        await this.move(run, "DONE", `Merged PR at ${outcome.merge_commit_sha}`, null, { pr });
      } else if (outcome.ci === "failure") {
        await this.fixOrEscalate(run, { source: "ci", checks: outcome.ci_detail }, "CI failed on the PR");
      } else {
        const pr: Dict = { ...(run.pr || {}), ci: outcome.ci, done: true };
        await this.move(run, "DONE", `PR ready (CI ${pythonStr(outcome.ci)})`, null, { pr });
        log.info(`run ${run.id} finished: PR ${pythonStr(pr.url)}, CI ${pythonStr(outcome.ci)}`);
      }
    } else {
      await this.completeOfsStage(run, this.stageFor(run, state), outcome, step);
    }
  }

  /** `step` is the Stage's own Step; null for a Scope, which has none and posts no comment. */
  private async completeOfsStage(run: Run, stage: FlatStage, outcome: Dict, step: Step | null): Promise<void> {
    const kind = assignStage(this.configForRun(run), stage).kind;
    if (kind === "implement" && !outcome.ok)
      return this.fixOrEscalate(
        run,
        { source: "implement", reason: outcome.reason ?? null, implement: outcome.implement ?? null },
        `implement: ${pythonStr(outcome.reason)}`,
        stage.id,
      );
    if (step) await this.postStageComment(run, stage, step);
    if (stage.unconditionalTransition) {
      return this.takeTransition(
        run,
        stage,
        outcome,
        stage.routes[0]!.to,
        outcome.summary ?? outcome.reason ?? outcome.implement?.summary ?? `${stage.id} finished`,
      );
    }
    // Both Steps share the Stage's state sequence, so recovering a routing turn keeps the completed Stage.
    const driver = this.stepRecord(run, run.state, RECORD_ROLE.transition);
    const routing = await this.db.createStep(
      run,
      driver.role,
      driver.model,
      await this.nextTry(run, step?.try ?? 0),
      driver.provider,
    );
    if (routing) await this.start(routing, run);
  }

  private async onTransition(run: Run, step: Step): Promise<void> {
    const { route, reason, outputs } = step.outcome!;
    if (run.state === QUEUED_STATE || step.role === SCOPE_START_ROLE) {
      const parent = step.role === SCOPE_START_ROLE ? run.state : null;
      const routes =
        parent === null
          ? this.configForRun(run).startTransitions(run.automation)
          : this.stageFor(run, parent).scopeStart?.routes;
      const start = await this.pick(run, { id: "start", parent, routes: [...(routes ?? [])] }, route);
      if (start?.next.kind === "stage") await this.enterStage(run, start.next.id, reason);
      return;
    }
    const stage = this.stageFor(run, run.state);
    const outcome =
      run.scope_handoff?.stage === stage.id
        ? { outputs: run.scope_handoff.outputs }
        : (await completedStageStep(this.db, step)).outcome!;
    const scopeResult = route === "end" && stage.parent !== null ? outputs : undefined;
    await this.takeTransition(run, stage, outcome, route, reason, scopeResult);
  }

  private async takeTransition(
    run: Run,
    stage: FlatStage,
    outcome: Dict,
    route: string,
    reason: string,
    outputs = readStageOutputs(outcome),
  ): Promise<void> {
    const kind = assignStage(this.configForRun(run), stage).kind;
    const judged = kind === "verify" ? await this.recordVerdict(run, outcome) : run;
    const picked = await this.pick(judged, stage, route);
    if (!picked) return;
    // The plan is kept with the Transition the Foreman took, so a later Stage reads where the plan led.
    if (kind === "plan") await this.db.updateRun(run.id, { plan: { ...outcome, route } });
    const feedback = kind === "verify" ? { source: "verifier", verdict: outcome } : undefined;
    await this.go(judged, stage, picked, reason, {
      feedback,
      outputs,
      fields: kind === "plan" ? { feedback: null } : {},
    });
  }

  /**
   * A 0.1 Stage's `comment` names one output of its result, which the core posts on the issue when the Stage's visit ends.
   * The key holds the visit's state sequence, so a visit posts once however often the completion is read again, and a Stage
   * entered again posts again. A result without that output posts nothing. The deliverable keeps the core's own template.
   * A failure that may pass throws, so the next tick posts again; a refusal for good is recorded beside the Stage's Step
   * (not in its result), where the run's milestones read it, and routing goes on.
   */
  private async postStageComment(run: Run, stage: FlatStage, step: Step): Promise<void> {
    const outcome = step.outcome as Dict;
    const output = stage.comment;
    const value = output === undefined ? undefined : namedOutput(outcome, output);
    if (output === undefined || value === undefined || value === null) return;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    const cfg = this.configForRun(run);
    const body =
      output === "deliverable" && outcome.verification !== undefined
        ? cfg.emit("deliverable", run, { deliverable: text, verification: outcome.verification })
        : cfg.emit("output-comment", run, { stage: stage.id, output, text });
    await this.postStepComment(run, step, output, `${run.id}:comment:${stage.id}:${run.state_seq}`, body);
  }

  private async postStepComment(run: Run, step: Step, output: string, key: string, body: string): Promise<void> {
    try {
      await this.comment(run, key, body);
      // A replay that delivers what an earlier pass was refused supersedes the refusal.
      if (step.comment_undelivered) await this.db.recordCommentDelivery(step, null);
    } catch (error) {
      if (!(error instanceof CommentRejectedError)) throw error;
      const reason = this.ctx.redactor.text(error.message);
      log.warning(`run ${run.id}: the comment on '${output}' of ${step.state} was refused for good: ${reason}`);
      // Kept apart from the Worker's result: routing, the Foreman's input and the saved plan do not depend on delivery.
      await this.db.recordCommentDelivery(step, { output, reason });
    }
  }

  private async recordVerdict(run: Run, verdict: Dict): Promise<Run> {
    const previous = run.verdict_history ?? [];
    if (previous.some((earlier) => earlier.step_id === verdict.step_id)) return run;
    const hist = [...previous, verdict];
    await this.db.updateRun(run.id, { verdict, verdict_history: hist });
    return { ...run, verdict, verdict_history: hist };
  }

  /**
   * The route a Worker chose and where it leads, or null after escalating the run: a route the stage does not declare and a
   * target that is no stage fail closed. Nothing has changed yet when this returns.
   */
  private async pick(
    run: Run,
    stage: Pick<FlatStage, "id" | "routes" | "parent">,
    chosen: unknown,
  ): Promise<Picked | null> {
    try {
      const route = selectRoute(stage, chosen);
      return { route, next: nextOf(this.blueprintFor(run), route, stage.parent) };
    } catch (error) {
      await this.escalate(run, errText(error));
      return null;
    }
  }

  /**
   * Take the run along a picked route. `reason` is the move's reason; `about` says what the stage found when the route ends
   * the run. A root Transition to `end` goes through delivery. A Transition back to a Stage in the current Scope visit counts
   * against that Stage's rework limit.
   *
   * The fix-attempt rule, the same at every depth: once the run has a change, a route into an implement Stage, or back to a
   * Scope already entered in the current visit of its parent Scope, costs one fix attempt and carries route feedback. A
   * Scope's start entering an implement Stage with no credit costs nothing: entering a Scope is forward progress (#334).
   * Both paths go through `enterImplement`. The one exception is the fix credit (`runs.fix_credit_scope`): a fix attempt that sends the run into a Scope sets the credit to
   * that Scope, and the first implement entry inside its subtree costs nothing, keeps any feedback the run already holds on
   * that Scope's start (or carries route feedback when there is none), and spends the credit. The credit also ends when the
   * run leaves the Scope's subtree, enters a delivery phase, or an operator Rerun or Rewind resets the fix attempts; a Stop,
   * an Escalate, a wait and a Continue keep it. A fix attempt into a Scope outside the credit Scope's subtree replaces the
   * credit; one into a Scope inside it keeps it.
   */
  private async go(
    run: Run,
    stage: FlatStage,
    picked: Picked,
    reason: string,
    over: { fields?: RunFields; feedback?: Dict | undefined; about?: string; outputs?: unknown } = {},
  ): Promise<void> {
    const { route, next } = picked;
    const about = over.about ?? reason;
    if (next.kind === "terminal") {
      if (next.outcome === "rejected") await this.finish(run, "REJECTED", about || route.when, true);
      else if (next.outcome === "escalated") await this.escalate(run, about || route.when);
      else if (stage.parent !== null) {
        await this.move(run, stage.parent, reason, null, {
          scope_handoff: { stage: stage.parent, outputs: over.outputs ?? null },
        });
      } else {
        const cfg = this.configForRun(run);
        const action = next.outcome === "merge" ? route.to : null;
        await this.deliver(
          run,
          reason,
          action || run.pr?.merge_action
            ? {
                pr: { merge_action: action, merge_version: cfg.mergeVersion },
              }
            : {},
        );
      }
      return;
    }
    const cfg = this.configForRun(run);
    const target = this.stageFor(run, next.id);
    const kind = assignStage(cfg, target).kind;
    const { sendBack, previouslyEntered } = await this.routeHistory(run, stage.id, target);
    const feedback = over.feedback ?? { source: "route", from: stage.id, route: route.to, reason: about };
    if (kind === "implement") {
      await this.enterImplement(run, target, {
        reason,
        fixReason: `${stage.id} sent the change back to ${next.id}: ${about}`,
        feedback,
        fields: over.fields,
        sendBack,
        sendBackReason: `${stage.id} sent the work back to ${next.id}: ${about}`,
      });
      return;
    }
    if (previouslyEntered && target.scopeStart && run.head_sha && run.head_sha !== run.base_sha) {
      await this.fixOrEscalate(
        run,
        { ...feedback, scopeEntry: true },
        `${stage.id} sent the change back to ${next.id}: ${about}`,
        next.id,
        { rework: sendBack },
      );
      return;
    }
    if (
      sendBack &&
      !(await this.takeSendBackOrEscalate(run, next.id, `${stage.id} sent the work back to ${next.id}: ${about}`))
    )
      return;
    await this.move(
      run,
      next.id,
      reason,
      null,
      target.scopeStart ? { ...over.fields, feedback: null } : { ...over.fields },
      [],
      sendBack ? next.id : null,
    );
  }

  /** A Stage's earlier entries belong to this visit only if they follow entry into its parent Scope. */
  private async routeHistory(run: Run, from: string, target: FlatStage) {
    const states = await this.db.states(run.id);
    const scopeAt = target.parent === null ? -1 : states.findLastIndex(({ state }) => state === target.parent);
    const lastEntry = states.findLastIndex(({ state }) => state === target.id) + 1;
    const previouslyEntered = lastEntry > scopeAt + 1;
    return {
      sendBack: from === target.id || (previouslyEntered && lastEntry >= (run.rework_start_seq ?? 1)),
      previouslyEntered,
    };
  }

  /** The Stage and its parents, innermost first. */
  private lineage(run: Pick<Run, "id" | "definition_sha">, stage: FlatStage): Array<string> {
    return stage.parent === null ? [stage.id] : [stage.id, ...this.lineage(run, this.stageFor(run, stage.parent))];
  }

  /**
   * Allows one more send-back to `stage` and returns true. When its rework_limit is spent, escalates the run with `reason` and returns false.
   * In 0.1, a Stage with no rework_limit uses the factory's max_fix_attempts.
   */
  private async takeSendBackOrEscalate(run: Run, stage: string, reason: string): Promise<boolean> {
    const limit = this.stageFor(run, stage).reworkLimit ?? this.configForRun(run).limit("max_fix_attempts");
    if (reworkRemains(await this.db.reworkCount(run.id, stage), limit)) return true;
    await this.escalate(run, `${reason} (${stage} reached its rework limit of ${limit})`);
    return false;
  }

  private async enterStage(run: Run, id: string, reason: string): Promise<void> {
    const target = this.stageFor(run, id);
    if (assignStage(this.configForRun(run), target).kind === "implement") {
      await this.enterImplement(run, target, {
        reason,
        fixReason: `${run.state} sent the change back to ${id}: ${reason}`,
        feedback: { source: "route", from: run.state, route: id, reason },
        firstScopeEntry: true,
      });
      return;
    }
    await this.move(run, id, reason);
  }

  /**
   * The one implement-entry path shared by `go()` and `enterStage()`. With a change present, an entry without a fix credit
   * covering `target`'s lineage charges a fix attempt through `fixOrEscalate`; an entry with a credit costs nothing, spends
   * the credit via `losesFixCredit`, and keeps the Scope's held feedback or carries route feedback when there is none.
   */
  private async enterImplement(
    run: Run,
    target: FlatStage,
    entry: {
      reason: string;
      fixReason: string;
      feedback: Dict;
      fields?: RunFields;
      sendBack?: boolean;
      sendBackReason?: string;
      /** Entered by its Scope's start: with no credit, a first entry into a Scope is forward progress and costs nothing (#334). */
      firstScopeEntry?: boolean;
    },
  ): Promise<void> {
    const hasChange = Boolean(run.head_sha && run.head_sha !== run.base_sha);
    const credit = run.fix_credit_scope ?? null;
    const credited = credit !== null && this.lineage(run, target).slice(1).includes(credit);
    if (hasChange && !credited && !entry.firstScopeEntry) {
      await this.fixOrEscalate(run, entry.feedback, entry.fixReason, target.id, { rework: entry.sendBack === true });
      return;
    }
    if (entry.sendBack && !(await this.takeSendBackOrEscalate(run, target.id, entry.sendBackReason ?? entry.fixReason)))
      return;
    const heldScopeFeedback = target.parent === run.state && run.feedback !== null;
    const carryFeedback = hasChange && credited && !heldScopeFeedback;
    await this.move(
      run,
      target.id,
      entry.reason,
      1,
      { ...entry.fields, ...(carryFeedback ? { feedback: entry.feedback } : {}) },
      [],
      entry.sendBack ? target.id : null,
    );
  }

  /**
   * The Transition to `end`: the end of the blueprint, and the start of what the core does itself. The change is delivered only
   * with passing verification evidence bound to its head commit; anything else escalates. Then Grading runs when the run
   * holds unaided attachments, and OPEN_PR opens the PR. No route skips either.
   */
  private async deliver(run: Run, reason: string, fields: RunFields = {}): Promise<void> {
    const head = run.head_sha;
    if (head === null || head === run.base_sha) {
      await this.escalate(run, "the run reached done with no change to deliver");
      return;
    }
    const verdict = run.verdict;
    const problems =
      verdict?.verdict === "pass"
        ? headBindingViolations(verdict.commit_sha, head)
        : ["no verify-role Stage passed on the head commit"];
    if (problems.length > 0) {
      await this.escalate(run, `the change cannot be delivered: ${problems.join("; ")}`);
      return;
    }
    const recall = (await this.db.attachmentsForRun(run.id)).some((a) => a.kind === "unaided");
    await this.move(run, recall ? GRADE_STATE : "OPEN_PR", reason, null, fields);
  }

  /** The stages of a kind, in blueprint order. */
  private stagesOf(run: Pick<Run, "id" | "definition_sha">, kind: "implement" | "verify"): Array<string> {
    const cfg = this.configForRun(run);
    return this.blueprintFor(run).order.filter((id) => assignStage(cfg, this.stageFor(run, id)).kind === kind);
  }

  /**
   * The stage that handles `kind` for the run: the blueprint's only one, or, when it has several, the one whose Worker last
   * handled it for this run (the first when none has).
   */
  private async stageForRun(run: Run, kind: "implement" | "verify"): Promise<string | null> {
    const candidates = this.stagesOf(run, kind);
    if (candidates.length <= 1) return candidates[0] ?? null;
    const role = RECORD_ROLE[kind];
    const last = (await this.db.stepsForRun(run.id))
      .filter((s) => s.role === role && s.status === "succeeded" && candidates.includes(s.state))
      .at(-1);
    return last?.state ?? candidates[0]!;
  }

  /**
   * A new commit on the run branch invalidated the verdict. Verify that commit; each
   * re-verification counts as a fix attempt, so the loop is bounded by max_fix_attempts.
   * A deleted branch goes back to the implement stage through the normal fix loop.
   */
  async reverifyOrEscalate(run: Run, invalidation: Dict): Promise<void> {
    const remote = invalidation.remote_sha;
    const reason = `verdict invalidated: ${pythonStr(invalidation.reason)}`;
    if (!remote) {
      await this.fixOrEscalate(run, { source: "open_pr", reason: invalidation.reason }, reason);
      return;
    }
    const verify = await this.stageForRun(run, "verify");
    if (verify === null) {
      await this.escalate(run, `${reason} (the blueprint has no verify stage to check the new commit)`);
    } else if (fixAttemptsRemain(run.fix_attempts, this.configForRun(run).limit("max_fix_attempts"))) {
      await this.move(run, verify, cut(this.ctx.redactor.text(reason), 500), null, {
        head_sha: remote,
        fix_attempts: run.fix_attempts + 1,
      });
    } else {
      await this.escalate(run, `${reason} (after ${run.fix_attempts} fix attempts)`);
    }
  }

  /**
   * Send the change back to an implement Stage or nested Scope, or escalate when max_fix_attempts is spent. `to` defaults to
   * the run's own implement stage. With `rework`, the send-back also counts against that Stage's rework_limit, checked first.
   */
  async fixOrEscalate(
    run: Run,
    feedback: Dict,
    reason: string,
    to?: string,
    options: { rework?: boolean } = {},
  ): Promise<void> {
    const cfg = this.configForRun(run);
    if (!fixAttemptsRemain(run.fix_attempts, cfg.limit("max_fix_attempts"))) {
      await this.escalate(run, `${reason} (after ${run.fix_attempts} fix attempts)`);
      return;
    }
    const target = to ?? (await this.stageForRun(run, "implement"));
    if (target === null) {
      await this.escalate(run, `${reason} (the blueprint has no implement stage to fix it in)`);
      return;
    }
    const rework = options.rework === true ? target : null;
    if (rework !== null && !(await this.takeSendBackOrEscalate(run, rework, reason))) return;
    const n = run.fix_attempts + 1;
    const scope = cfg.blueprint?.stages.get(target)?.scopeStart === undefined ? null : this.stageFor(run, target);
    const held = run.fix_credit_scope ?? null;
    const credit = scope === null ? null : held !== null && this.lineage(run, scope).includes(held) ? held : target;
    await this.move(
      run,
      target,
      cut(this.ctx.redactor.text(`fix attempt ${n}: ${reason}`), 500),
      n + 1,
      { fix_attempts: n, feedback, ...(credit === null ? {} : { fix_credit_scope: credit }) },
      [],
      rework,
    );
  }

  // ---- mid-Stage waits (ADR 0002; waits.ts) ----

  private async gateWaitThreadUrl(run: Run): Promise<string | null> {
    const publicUrl = URL.parse(this.ctx.publicUrl ?? "");
    if (publicUrl?.protocol !== "https:" && publicUrl?.protocol !== "http:") return null;
    const thread = await this.db.getOrCreateRunThread(run.factory, run.id, randomUUID());
    return thread
      ? `${publicUrl.origin}/factories/${encodeURIComponent(run.factory)}/threads/${encodeURIComponent(thread.id)}`
      : null;
  }

  private async postGateWaitComment(run: Run, step: Step, outcome: Dict, threadUrl: string | null): Promise<void> {
    const name = String(outcome.gate);
    const verdicts = gateVerdicts.safeParse(outcome.gate_verdicts);
    const reason =
      typeof outcome.reask_reason === "string"
        ? outcome.reask_reason
        : verdicts.data?.find((verdict) => verdict.name === name && verdict.opened)?.reason;
    const body = this.configForRun(run).emit("gate-wait", run, {
      name,
      prompt: String(outcome.prompt),
      reason: reason === undefined ? undefined : this.ctx.redactor.text(reason),
      threadUrl,
    });
    await this.postStepComment(run, step, `Gate ${name}`, `${run.id}:gate-wait:${run.state_seq}`, body);
  }

  /**
   * A Worker's request moves the run into its wait with no sandbox running: the sandbox's snapshot is the run's wait record
   * (wait_snapshot_id), written in the move. The step's handler snapshots and releases its sandbox (sandbox-runner.ts claude)
   * and names the snapshot in its outcome; a step that names none still holds its sandbox, so it is snapshotted and deleted
   * here. A run that moved meanwhile keeps no snapshot.
   */
  private async enterWait(run: Run, step: Step, state: string): Promise<void> {
    const asked = step.outcome as Dict;
    const gate = state === "AWAIT_GATE";
    const comment = gate && run.ticket.source !== "question";
    const notify = gate && this.configForRun(run).notifyEvents.includes(state);
    const threadUrl = comment || notify ? await this.gateWaitThreadUrl(run) : null;
    if (comment) await this.postGateWaitComment(run, step, asked, threadUrl);

    let snapshot: string | null = typeof asked.snapshot_id === "string" ? asked.snapshot_id : null;
    if (snapshot === null && step.sandbox_id) {
      snapshot = await this.ctx.sandboxes.snapshot(step.sandbox_id);
      await this.ctx.sandboxes.delete(step.sandbox_id);
    }
    try {
      const reason =
        typeof asked.reask_reason === "string" && asked.skill === "gate"
          ? `Gate ${asked.gate} reopened: ${asked.reask_reason}`
          : `${step.state} asked: ${requestText(asked)}`;
      await this.move(
        run,
        state,
        reason,
        null,
        { wait_snapshot_id: snapshot },
        notify
          ? this.notice(
              run,
              state,
              [
                `Gate ${asked.gate} waits for a reply in its `,
                threadUrl ? { url: threadUrl, label: "Run Thread" } : "Run Thread",
                `.\nQuestion: ${this.ctx.redactor.text(String(asked.prompt))}`,
              ],
              String(run.state_seq),
            )
          : [],
      );
    } catch (error) {
      if (snapshot !== null && error instanceof RunChangedError) await this.discardSnapshot(snapshot);
      throw error;
    }
  }

  /**
   * A person's reply ends the run's wait: the asking Stage runs again, with the reply as its feedback (waits.ts WaitReply).
   * With a snapshot, its step starts here in a sandbox restored from it, so the Worker continues its session
   * (`claude --continue`) with the reply; the snapshot is spent once that Stage's step ends (onSuccess). A restore that
   * fails is logged: the step restores from the snapshot itself (steps.ts sandboxEntry). The run keeps the request and the
   * reply redacted.
   */
  async resumeWait(run: Run, reply: string, reason: string): Promise<void> {
    const asking = askingStep(await this.db.stepsForRun(run.id), run.state);
    if (!asking) throw new Error(`run ${run.id} waits in ${run.state} with no step that asked`);
    const request = this.ctx.redactor.text(requestText(asking.outcome));
    const text = this.ctx.redactor.text(reply);
    const prior = asking.outcome?.gates;
    const gate =
      run.state === "AWAIT_GATE" ? { name: asking.outcome!.gate, outputs: asking.outcome!.outputs } : undefined;
    const gates = gate ? { ...prior, [gate.name]: { outputs: gate.outputs, reply: text } } : prior;
    const feedback: WaitReply = {
      source: "wait",
      wait: run.state,
      stage: asking.state,
      request,
      reply: text,
      ...(gate ? { gate } : {}),
      ...(gates ? { gates } : {}),
    };
    await this.move(run, asking.state, reason, null, { feedback: feedback as unknown as Dict });
    const resumed = await this.db.getRun(run.id);
    if (resumed?.state_seq === run.state_seq + 1 && resumed.wait_snapshot_id)
      await this.startRestored(resumed, resumed.wait_snapshot_id);
  }

  /** Start the run's step in a sandbox restored from `snapshot`. A run that moved meanwhile gets no step: the next tick decides. */
  private async startRestored(run: Run, snapshot: string): Promise<void> {
    const cfg = this.configForRun(run);
    const record = this.stepRecord(run, run.state);
    const step = await this.db.createStep(run, record.role, record.model, 1, record.provider);
    if (!step || !(await this.db.claimStep(step.id))) return;
    try {
      const sid = await this.ctx.sandboxes.restore(snapshot, sandboxStart(cfg, run, step));
      // A step that Stop or Cancel interrupted meanwhile keeps no sandbox.
      if (!(await this.db.updateStep(step.id, { sandbox_id: sid }))) await this.ctx.sandboxes.delete(sid);
    } catch (error) {
      log.warning(
        `run ${run.id}: could not restore snapshot ${snapshot}; the step restores it itself: ${errText(error)}`,
      );
    }
    this.startStep(step.id, run);
  }

  /** The step resumed from the run's wait has ended: its snapshot goes, and so does the reply it carried as feedback. */
  private async spendWaitSnapshot(run: Run): Promise<Run> {
    const snapshot = run.wait_snapshot_id ?? null;
    if (!(await this.db.clearWait(run.id, run.state_seq, snapshot))) throw new RunChangedError(run);
    if (snapshot) await this.discardSnapshot(snapshot);
    return {
      ...run,
      wait_snapshot_id: null,
      ...(run.feedback?.source === "wait" ? { feedback: null } : {}),
    };
  }

  /** Delete a snapshot nothing resumes from. A failure is logged: a leaked snapshot costs disk, not the run. */
  async discardSnapshot(snapshot: string): Promise<void> {
    try {
      await this.ctx.sandboxes.deleteSnapshot(snapshot);
    } catch (error) {
      log.warning(`could not delete snapshot ${snapshot}: ${errText(error)}`);
    }
  }

  /** `fields` override what the move sets: Continue's escalation of a stopped run clears `resume_state`, which would name STOPPED. */
  /** `incident` is recorded with the move: the events of `incident()` when a step kept failing, none otherwise. */
  async escalate(run: Run, reason: string, fields: RunFields = {}, incident: Array<NewEvent> = []): Promise<void> {
    await this.commentOrNote(
      run,
      "escalated",
      `${run.id}:escalated`,
      this.configForRun(run).emit("escalated", run, { reason }),
    );
    await this.killCurrentSandbox(run);
    // Escalating from a fixed wait clears resume_state so Continue cannot re-enter a wait with no request record; gates keep their target.
    const resume_state = isWaitState(run.state) ? null : run.state;
    // Redacted before the cut: a cut through a secret would otherwise store the start of it.
    await this.move(run, "ESCALATED", cut(this.ctx.redactor.text(reason), 1000), null, { resume_state, ...fields }, [
      ...this.notice(run, "ESCALATED", reason),
      ...incident,
    ]);
  }

  /**
   * The incident of a run whose step in its current state failed `tries` times in a row with `error` as the last
   * error: a factory failure, not an outcome of the task. None when the definition names no `incidents.repository`.
   * The issue's text is rendered and redacted now, so the event holds what is filed. A run working on an incident
   * issue files its own without `incidents.labels`, for a person: a failure that also breaks the run fixing it would
   * otherwise open incident after incident, each starting the next run.
   */
  private incident(run: Run, error: string, tries: number): Array<NewEvent> {
    const cfg = this.configForRun(run);
    const incidents = cfg.incidents;
    if (incidents === null) return [];
    const redacted = this.ctx.redactor.text(error);
    const firstLine = redacted.split("\n", 1)[0]!.trim();
    return [
      incidentEvent(`${run.id}:incident:${run.state_seq}`, {
        repository: incidents.repository,
        labels: isIncidentIssue(run.ticket.body) ? [] : incidents.labels,
        // The escalation's move adds one to state_seq (Db.move): the run waits for the fix at that sequence.
        state_seq: run.state_seq + 1,
        title: cut(`${cfg.name}: ${run.state} step failed: ${firstLine}`, 200),
        body: this.ctx.redactor.text(cfg.emit("incident", run, { state: run.state, error: redacted, tries })),
        issue_ref: run.issue_ref,
      }),
    ];
  }

  /** End the run. With `explain`, post the reason on the issue; the issue stays open for the maintainer. */
  async finish(run: Run, state: string, reason: string, explain: boolean): Promise<void> {
    if (explain)
      await this.commentOrNote(
        run,
        "rejected",
        `${run.id}:rejected`,
        this.configForRun(run).emit("rejected", run, { reason }),
      );
    await this.killCurrentSandbox(run);
    await this.move(run, state, cut(this.ctx.redactor.text(reason), 1000));
  }

  async killCurrentSandbox(run: Run): Promise<void> {
    const step = await this.db.currentStep(run);
    if (step && ["running", "pending"].includes(step.status)) {
      if (step.sandbox_id) await this.ctx.sandboxes.delete(step.sandbox_id);
      // Guarded: a step that finished meanwhile keeps its outcome.
      await this.db.interruptStep(step.id, "run left the state");
    }
  }

  // ---- side channels (the events outbox; comments by marker) ----

  /**
   * The notice of `event` as a `notification` event, to record in the move that causes it (`move`'s `events`); none
   * when the factory does not notify that event. The notifier gets it on a later tick (the dispatcher), once per key.
   * The message is redacted and escaped for Slack before it is stored: a string is text, and a link is built from its parts.
   */
  notice(run: Run, event: string, message: string | Array<NoticePart>, key = ""): Array<NewEvent> {
    if (!this.configForRun(run).notifyEvents.includes(event)) return [];
    return [
      notificationEvent(event, key, {
        message: [message]
          .flat()
          .map((part) =>
            typeof part === "string"
              ? slackText(this.ctx.redactor.text(part))
              : `<${part.url}|${slackText(this.ctx.redactor.text(part.label))}>`,
          )
          .join(""),
        issue_ref: run.issue_ref,
        ticket_url: run.ticket.url,
        at: now().toISOString(),
      }),
    ];
  }

  /**
   * Post a comment that must not hold up the move after it. A refusal for good is logged and recorded beside the Stage's
   * Step, unless that holds one already; any other failure throws, so the next tick posts again.
   */
  private async commentOrNote(run: Run, output: string, key: string, body: string): Promise<void> {
    try {
      await this.comment(run, key, body);
    } catch (error) {
      if (!(error instanceof CommentRejectedError)) throw error;
      const reason = this.ctx.redactor.text(error.message);
      log.warning(`run ${run.id}: the ${output} comment was refused for good: ${reason}`);
      const step = (await this.db.workflowStep(run.id, run.state_seq)) ?? (await this.db.currentStep(run));
      if (step && !step.comment_undelivered) await this.db.recordCommentDelivery(step, { output, reason });
    }
  }

  /** Post on the issue once per key. Agent text is redacted before it leaves the factory. */
  async comment(run: Pick<Run, "issue_ref">, key: string, body: string): Promise<void> {
    await this.ctx.intake.comment(run.issue_ref, key, this.ctx.redactor.text(body));
  }

  /** Emit `event` for this run, with the fields the step just produced (they are not on `run` yet). */
  markdown<N extends EventName>(event: N, run: Run, fields: Partial<Run>, data: EventData[N]): string {
    return this.configForRun(run).emit(event, { ...run, ...fields }, data);
  }
}

/** The issue is an incident the factory filed: its body ends with an incident key's footer (`<run>:incident:<seq>`). */
function isIncidentIssue(body: string | null | undefined): boolean {
  return /:incident:\d+$/.test(footerKey(body) ?? "");
}
