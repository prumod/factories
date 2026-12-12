/**
 * The blueprint interpreter: the run state machine of a factory.
 *
 * A run starts in RECEIVED, moves to its entry stage and from there along the routes its Workers choose, each stage a
 * state named by its dot-path ID (`implement`, `work.verify`). A route to `done` ends the blueprint; the core then runs
 * its own phases, GRADE (when the run holds unaided Stake attachments) and OPEN_PR, which no route can skip. A run can
 * also wait (NEEDS_INFO, AWAIT_PLAN_APPROVAL, and a Worker's Question in AWAIT_ANSWER, whose sandbox is snapshotted and
 * released until the answer: waits.ts), stop (STOPPED) or end (REJECTED, ESCALATED, CANCELLED). Hard guardrails
 * hold whatever route a Worker chooses: the fix loop is capped at max_fix_attempts, a PR opens only for a change whose
 * verdict names its head commit, and the factory never merges. One scheduler loop owns every move; step
 * executions only write their own step row. All state is in Postgres, so a restarted orchestrator resumes each run
 * from its last completed state.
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
  isFixedWait,
  isResumableState,
  isTerminalState,
  isWaitState,
  looksLikeStepState,
  QUEUED_STATE,
  RESUMABLE_STATES,
  TERMINAL_STATES,
} from "@factory/api/run-states";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";

import { CommentRejectedError, operatorComment, withOperatorComments } from "./adapters/intake.js";
import type { Ticket } from "./adapters/intake.js";
import { redactTicket } from "./redact.js";
import {
  approvedRoute,
  assignGrader,
  assignStage,
  chosenRoute,
  declinedRoute,
  GRADE_STATE,
  gateOfWait,
  gateView,
  gateWaitStates,
  nextOf,
  isTransitionRole,
  scopeForStep,
  SCOPE_START_ROLE,
  RECORD_ROLE,
  selectRoute,
  stageOf,
  stateOfTarget,
} from "./blueprint.js";
import { assignmentFor } from "./blueprint.js";
import type { Next } from "./blueprint.js";
import type { BlueprintRoute, Config, FlatStage, Harness } from "./config.js";
import type { Ctx, EngineCtx, SandboxInfo } from "./ctx.js";
import { MAX_FOLLOW_UP_ATTEMPTS, now, runningSinceS } from "./db.js";
import type { Run, RunFields, Step } from "./db.js";
import { createEngineBus } from "./event-subscribers.js";
import { dispatchPending, notificationEvent } from "./events.js";
import type { EventBus, NewEvent } from "./events.js";
import { createRunActions, routeRunActions, RunActionError } from "./engine-actions.js";
import type { OperatorRunActions, RunActionOutcome, RunActions } from "./engine-actions.js";
import { fixAttemptsRemain, headBindingViolations, reworkRemains } from "./guardrails.js";
import { ForemanThread, MAX_FOLLOW_UP_LENGTH } from "./foreman-thread.js";
import { getLogger } from "./log.js";
import { runPrompt } from "./run-views.js";
import { decideReattach } from "./reattach.js";
import type { SandboxPresence } from "./reattach.js";
import { clock, sandboxStart } from "./sandbox-runner.js";
import {
  approvalOf,
  askingStep,
  gateVerdicts,
  NO_APPROVAL_REQUESTS,
  requestText,
  spentSnapshot,
  waitStateOf,
} from "./waits.js";
import type { WaitReply } from "./waits.js";
import type { EventData, EventName } from "./templates.js";
import { completedStageStep, namedOutput, readStageOutputs } from "./worker-session.js";

export { routeRunActions, RunActionError, type RunActionOutcome, type RunActions };

const log = getLogger("factory.engine");

type Dict = Record<string, any>;

/** Re-exported from the shared run-state descriptor (@factory/api/run-states). */
export { ATTENTION_STATES, CORE_PHASES, looksLikeStepState, RESUMABLE_STATES };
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
 * Queued, resumable, and permanent terminal states never time out; blueprint gates use
 * gate_timeouts_minutes (unlimited when unlisted); active steps and fixed waits use timeouts_minutes.
 */
export function stateTimeoutS(cfg: Pick<Config, "timeoutS" | "gateTimeoutS">, state: string): number | null {
  const desc = describeRunState(state);
  if (desc.lifecycle === "Queued" || desc.lifecycle === "Resumable" || desc.lifecycle === "PermanentTerminal")
    return null;
  const gate = gateOfWait(state);
  if (gate !== null) return cfg.gateTimeoutS(gate);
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
/** How long recovery tries to list the sandboxes after an Orchestrator restart before it re-attaches nothing. */
export const RECOVER_LIST_S = 60;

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

/** A route a Worker chose and where it leads. */
interface Picked {
  route: BlueprintRoute;
  next: Next;
}

/** The Code host author associations whose comments may answer a gate: an Owner or Member of the repository. */
const GATE_REPLY_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER"]);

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
  if (prompt.kind === "question") return [prompt.prompt, ...prompt.choices.map((c) => `- ${c}`)].join("\n\n");
  if (prompt.kind === "approval_request")
    return prompt.approvalKind ? `[${prompt.approvalKind}] ${prompt.text}` : prompt.text;
  if (prompt.kind === "gate")
    return [prompt.text, ...prompt.routes.map((r) => `- ${r.label ?? r.to}: ${r.when}`)].join("\n\n");
  if (prompt.kind === "plan_approval") {
    return `${prompt.plan.summary}\n\nRisk: ${prompt.plan.risk}${prompt.plan.riskReason ? ` (${prompt.plan.riskReason})` : ""}`;
  }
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
  private readonly actions: OperatorRunActions;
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
      move: (run, state, reason, attempt, fields) => this.move(run, state, reason, attempt, fields),
      announce: (run, state, reason) => this.announce(run, state, reason),
      startRun: (t, automation, afterRunId, workspace, approvalId) =>
        this.startRun(t, automation, afterRunId, workspace, approvalId),
      assertTicket: (t) => this.assertTicket(t),
      newRunId: () => this.newRunId(),
      killCurrentSandbox: (run) => this.killCurrentSandbox(run),
      comment: (run, key, body) => this.comment(run, key, body),
      syncOperatorAction: (run, action, text) => this.syncOperatorAction(run, action, text),
      askingStage: (run) => this.askingStage(run),
      approvePlan: (run, reason) => this.approvePlan(run, reason),
      enterStage: (run, id, reason) => this.enterStage(run, id, reason),
      revisionStage: (run) => this.revisionStage(run),
      takeRoute: (run, route) => this.takeRoute(run, route),
      postGateOfWait: (run, state, reason) => this.postGateOfWait(run, state, reason),
      resumeWait: (run, reply, reason) => this.resumeWait(run, reply, reason),
      approveApproval: (run, reason) => this.approveApproval(run, reason),
      declineApproval: (run, note, reason) => this.declineApproval(run, note, reason),
      escalate: (run, reason, fields) => this.escalate(run, reason, fields),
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
    if (this.ctx.cfg.blueprint?.format === "0.1") await this.db.recoverFollowUpDecisions(this.ctx.cfg.name);
    // The outage that ends here is stored as downtime before a re-attached step counts its time.
    await this.db.heartbeat(now(), DOWNTIME_GAP_S);
    const running = await this.db.runningSteps(this.ctx.cfg.name);
    // Only a re-attach waits for OpenSandbox to answer the listing. Otherwise it is listed once, as before re-attach.
    const reattaching = (this.ctx.reattach ?? true) && running.length > 0;
    const listed = await this.listForRecovery(reattaching ? RECOVER_LIST_S : 0);
    const held = new Set<string>();
    for (const step of running) {
      const run = await this.db.getRun(step.run_id);
      const plan = decideReattach({
        enabled: this.ctx.reattach ?? true,
        step: {
          status: step.status,
          provider: step.provider,
          state: step.state,
          stateSeq: step.state_seq,
          sandboxId: step.sandbox_id,
          reattaches: step.reattaches.length,
          agentCommandUnknown: step.agent_commands.some((command) => command.id === null),
        },
        run: run && { state: run.state, stateSeq: run.state_seq, revertPending: Boolean(run.revert_pending) },
        stageHarness: this.stageHarness(step),
        sandbox: listed && this.presenceOf(step, listed),
      });
      if (plan.kind === "reattach") {
        // Held even when the fence fails: a step that is not started keeps its sandbox for the sweep to judge, not for recovery to delete.
        held.add(step.sandbox_id!);
        if (await this.db.recordReattach(step, now())) {
          log.info(`step ${step.id} re-attached to its sandbox ${step.sandbox_id} after an Orchestrator restart`);
          this.startStep(step.id);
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

  /** The Harness the loaded definition gives the Step, if it can still run. */
  private stageHarness(step: Step): Harness | null {
    const blueprint = this.ctx.cfg.blueprint;
    if (step.follow_up_id) {
      return blueprint?.format === "0.1" ? assignmentFor(this.ctx.cfg, step.state, step.role).provider : null;
    }
    if (
      !blueprint ||
      (!blueprint.stages.has(step.state) &&
        !(step.state === QUEUED_STATE && step.role === RECORD_ROLE.transition && blueprint.startTransitions)) ||
      (isTransitionRole(step.role) && blueprint.format !== "0.1")
    )
      return null;
    return assignmentFor(this.ctx.cfg, step.state, step.role).provider;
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
    if (!run || run.revert_pending || !isStepState(this.ctx.cfg, run.state)) return false;
    const step = await this.db.getStep(stepId);
    if (
      !step ||
      step.run_id !== run.id ||
      step.state !== run.state ||
      step.state_seq !== run.state_seq ||
      step.status !== "running"
    )
      return false;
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
    for (const run of await this.db.pendingReverts(this.ctx.cfg.name)) {
      const pending = run.revert_pending;
      if (!pending) continue;
      try {
        // Before the push, as operatorMove does for a Revert: a crash after the claim must not leave a gate without its prompt.
        const beforePush = async () => {
          await this.killCurrentSandbox(run);
          await this.postGateOfWait(run, pending.move.state, pending.move.reason ?? "");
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
    if (this.ctx.cfg.blueprint?.format === "0.1") {
      runs.push(...(await this.db.pendingFollowUpRuns(this.ctx.cfg.name)));
    }
    for (const run of runs) {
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
    await this.followTarget();
    const matches = await this.ctx.intake.poll();
    const openRefs = new Set(matches.map(([, t]) => t.ref));
    for (const [automation, t] of matches) {
      const last = await this.db.runForIssue(t.ref, this.ctx.cfg.name);
      if (last && !(isTerminalState(last.state) && reassignedAfter(t, last))) continue;
      await this.startRun(t, automation, last?.id ?? null);
    }
    for (const run of await this.db.openRuns(this.ctx.cfg.name)) {
      if (run.ticket.source === "question" || run.state === "OPEN_PR" || run.state === "STOPPED") continue;
      try {
        if (!openRefs.has(run.issue_ref)) {
          const t = await this.ctx.intake.get(run.issue_ref);
          if (t.state === "closed") {
            await this.finish(run, "REJECTED", "issue closed by a person", false);
            continue;
          }
        }
        if (isWaitState(run.state)) await this.checkWaiting(run);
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
    );
    if (run) log.info(`new run ${runId} for ${t.ref}`);
    return run;
  }

  async createOperatorRun(author: string, request: NewRunRequest): Promise<RunActionOutcome> {
    const { cfg, db, intake, redactor } = this.ctx;
    if (cfg.blueprint?.format !== "0.1") {
      throw new RunActionError("invalid", "New run requires an Open Factory Spec 0.1 factory.");
    }
    if (request.kind === "task") {
      await this.followTarget();
      const ticket = await intake.get(`${cfg.currentTargetRepo}#${request.issue}`);
      if (ticket.state !== "open") throw new RunActionError("invalid", "Choose an open issue.");
      const last = await db.runForIssue(ticket.ref, cfg.name);
      if (last && !isTerminalState(last.state))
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
        { runId, factory: cfg.name, ticket, version: cfg.version, automation: null },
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

  async checkWaiting(run: Run): Promise<void> {
    if (run.state === "AWAIT_GATE") return;
    const t: Ticket = await this.ctx.intake.get(run.issue_ref);
    const gate = gateOfWait(run.state);
    if (gate !== null) {
      await this.checkGate(run, gate, t);
      return;
    }
    const since = run.waiting_since?.getTime() ?? -Infinity;
    const human = t.comments.filter(
      (c) =>
        !c.from_factory &&
        !c.from_bot &&
        GATE_REPLY_ASSOCIATIONS.has(c.author_association ?? "") &&
        Date.parse(c.created_at) > since,
    );
    if (run.state === "NEEDS_INFO" && human.length > 0) {
      await this.resumeTriage(run, t, "the author answered");
      return;
    }
    if (
      run.state === "AWAIT_PLAN_APPROVAL" &&
      run.waiting_since &&
      human.some((c) => c.body.includes("/factory approve") && Date.parse(c.created_at) > run.waiting_since!.getTime())
    ) {
      // Strictly after this gate opened: GitHub stamps whole seconds, so a comment of the gate's own
      // second may belong to an earlier plan.
      await this.approvePlan(run, "plan approved");
      return;
    }
    if (!this.ctx.threadSync) return;
    const synced = await this.ctx.threadSync.pollReplies(run);
    if (run.state === "NEEDS_INFO" && synced.length > 0) {
      const extra = synced.map((s) =>
        operatorComment(`sync:${run.id}:${s.id}`, this.ctx.redactor.text(s.body), new Date(s.created_at)),
      );
      await this.resumeTriage(run, { ...t, comments: [...t.comments, ...extra] }, "answered via synced thread");
    } else if (
      run.state === "AWAIT_PLAN_APPROVAL" &&
      run.waiting_since &&
      synced.some((s) => s.body.includes("/factory approve") && Date.parse(s.created_at) > run.waiting_since!.getTime())
    ) {
      await this.approvePlan(run, "plan approved via synced thread");
    }
  }

  /**
   * A gate waits for a person's reply: a Code host comment made since the gate opened by an Owner or Member of the repository
   * (never a bot), or a reply synced to the Board, resumes it. Comments from before the gate opened are not replies to it.
   */
  private async checkGate(run: Run, gate: string, t: Ticket): Promise<void> {
    const since = run.waiting_since?.getTime() ?? -Infinity;
    const human = t.comments.filter(
      (c) =>
        !c.from_factory &&
        !c.from_bot &&
        GATE_REPLY_ASSOCIATIONS.has(c.author_association ?? "") &&
        Date.parse(c.created_at) > since,
    );
    if (human.length > 0) {
      await this.resumeGate(run, gate, human.map((c) => c.body).join("\n\n"), t);
      return;
    }
    if (!this.ctx.threadSync) return;
    const synced = await this.ctx.threadSync.pollReplies(run);
    if (synced.length > 0) await this.resumeGate(run, gate, synced.map((r) => r.body).join("\n\n"));
  }

  /**
   * The gate's Stage runs again with the person's reply, and its Worker picks the route the reply calls for. The reply is
   * redacted before the run keeps it; the ticket, when given, carries the Code host's comments with it, redacted too.
   */
  private async resumeGate(run: Run, gate: string, text: string, ticket?: Ticket): Promise<void> {
    const reply = this.ctx.redactor.text(text);
    const fields: RunFields = { feedback: { source: "gate", gate, reply } };
    if (ticket) fields.ticket = this.storedTicket(withOperatorComments(ticket, run.ticket)) as unknown as Dict;
    await this.move(run, gate, "the reply came in at the gate", null, fields);
  }

  /** NEEDS_INFO -> the stage that asked: the ticket now holds the answer (and the operator's earlier comments). */
  private async resumeTriage(run: Run, ticket: Ticket, reason: string): Promise<void> {
    // The ticket moves with the run: a run that changed since it was read keeps what it has (the operator's answer).
    await this.move(run, await this.askingStage(run), reason, null, {
      ticket: this.storedTicket(withOperatorComments(ticket, run.ticket)) as unknown as Dict,
    });
  }

  /** The step that put the run in its wait: the latest one that succeeded. A run waits only after a step, and no step runs while it waits. */
  private async waitingStep(run: Run): Promise<Step> {
    const step = (await this.db.stepsForRun(run.id)).findLast((s) => !s.follow_up_id && s.status === "succeeded");
    if (!step) throw new Error(`run ${run.id} waits in ${run.state} with no step that put it there`);
    return step;
  }

  /** The stage whose Worker asked the author a question: it runs again once the author answers. */
  async askingStage(run: Run): Promise<string> {
    return (await this.waitingStep(run)).state;
  }

  /** The stage whose plan waits for a person: the revision of an operator's change request goes back to it. */
  async revisionStage(run: Run): Promise<string> {
    if (this.blueprint.format === "0.1") {
      const state = (await this.db.states(run.id)).findLast(({ state }) => this.blueprint.stages.has(state));
      if (!state) throw new Error(`run ${run.id} waits in ${run.state} with no Stage that put it there`);
      return state.state;
    }
    return (await this.waitingStep(run)).state;
  }

  /**
   * An approved plan takes the route checked before the run waited. Approval opens a gate if the route enters one.
   * Returning to an implement Stage after the run has a change counts as a fix attempt.
   */
  async approvePlan(run: Run, reason: string): Promise<void> {
    const step = this.blueprint.format === "0.1" ? null : await this.waitingStep(run);
    const stage = this.stage(step?.state ?? (await this.revisionStage(run)));
    const choice = step === null ? run.plan : step.outcome;
    const route = selectRoute(stage, choice?.route);
    const next = nextOf(this.blueprint, route, stage.parent);
    if (next.kind !== "stage")
      throw new Error(`the plan of run ${run.id} routes to ${route.to}, which is no stage to approve into`);
    await this.go(run, stage, { route, next }, reason);
  }

  private get blueprint() {
    const bp = this.ctx.cfg.blueprint;
    if (bp === null) throw new Error("the definition declares no blueprint stages");
    return bp;
  }

  private stage(id: string): FlatStage {
    return stageOf(this.blueprint, id);
  }

  // ---- operator actions (delegated to engine-actions.ts) ----

  answerRun(runId: string, answer: string, stateSeq: number): Promise<RunActionOutcome> {
    return this.actions.answerRun(runId, answer, stateSeq);
  }

  retryRun(runId: string, note?: string): Promise<RunActionOutcome> {
    return this.actions.retryRun(runId, note);
  }

  approveRun(runId: string, stateSeq: number): Promise<RunActionOutcome> {
    return this.actions.approveRun(runId, stateSeq);
  }

  declineRun(runId: string, stateSeq: number, note: string): Promise<RunActionOutcome> {
    return this.actions.declineRun(runId, stateSeq, note);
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

  restartRun(runId: string, stateSeq?: number, workspace?: RunWorkspace): Promise<RunActionOutcome> {
    return this.actions.restartRun(runId, stateSeq, workspace);
  }

  rewindRun(runId: string, step: string, stateSeq?: number, revert = false): Promise<RunActionOutcome> {
    return this.actions.rewindRun(runId, step, stateSeq, revert);
  }

  rerunRun(runId: string, step: string, stateSeq?: number, revert = false): Promise<RunActionOutcome> {
    return this.actions.rerunRun(runId, step, stateSeq, revert);
  }

  routeRun(runId: string, stateSeq: number, route: string): Promise<RunActionOutcome> {
    return this.actions.routeRun(runId, stateSeq, route);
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
      this.ctx.cfg.blueprint?.stages.get(state)?.parent !== run.state;
    const applied: RunFields = {
      ...(clearScopeFeedback ? { feedback: null } : {}),
      ...(clearHandoff ? { scope_handoff: null } : {}),
      ...fields,
      ...(spent ? { wait_snapshot_id: null } : {}),
    };
    if (!(await this.db.move(run.id, state, stored, attempt, applied, run.state_seq, events, rework)))
      throw new RunChangedError(run);
    if (spent) await this.discardSnapshot(spent);
    await this.announce(run, state, stored);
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
      for (const runId of await this.db.runsWithoutThread(this.ctx.cfg.name, [
        ...ATTENTION_STATES,
        ...gateWaitStates(this.ctx.cfg.blueprint),
      ]))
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
      const prompt = formatThreadPrompt(
        runPrompt(
          run,
          states,
          steps,
          (text) => this.ctx.redactor.text(text),
          (id) => gateView(this.ctx.cfg, id),
        ),
      );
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
  async runningAgeS(run: Run, limitS: number = this.ctx.cfg.timeoutS(run.state)): Promise<number> {
    return this.runningAgeSince(run.state_entered_at, limitS);
  }

  private async runningAgeSince(enteredAt: Date, limitS: number, at?: Date): Promise<number> {
    at ??= now();
    const wallS = (at.getTime() - enteredAt.getTime()) / 1000;
    if (wallS <= limitS) return wallS; // within the limit either way: skip the query
    return runningSinceS((from, to) => this.db.downtimeS(from, to), enteredAt, at);
  }

  private async timeoutReason(run: Run, step: Step | null | undefined): Promise<string | null> {
    if (step && isTransitionRole(step.role)) {
      const limit = this.ctx.cfg.timeoutS(run.state);
      if (
        step.started_at === null ||
        (await this.runningAgeSince(step.started_at, limit, step.finished_at ?? undefined)) <= limit
      )
        return null;
      const minutes = Math.floor(limit / 60);
      const driver = scopeForStep(this.blueprint, step.state, step.role) === null ? "Foreman" : "Scope driver";
      return `The ${driver}'s choice timed out after ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
    }
    const limit = stateTimeoutS(this.ctx.cfg, run.state);
    if (limit === null) return null;
    const age =
      step?.status === "succeeded" && step.finished_at
        ? await this.runningAgeSince(run.state_entered_at, limit, step.finished_at)
        : await this.runningAgeS(run, limit);
    if (age <= limit) return null;
    const gate = gateOfWait(run.state);
    const label = gate !== null ? `gate ${gate}` : await this.waitLabel(run);
    return `${label} timed out after ${Math.floor(limit / 60)} minutes`;
  }

  private async waitLabel(run: Run): Promise<string> {
    if (run.state !== "AWAIT_GATE") return run.state;
    const asked = askingStep(await this.db.stepsForRun(run.id), run.state);
    return asked ? `Gate ${asked.outcome?.gate}` : "Gate";
  }

  async activeRuns(): Promise<number> {
    const runs = await this.db.openRuns(this.ctx.cfg.name);
    const active = new Set(runs.filter((run) => isAgentState(this.ctx.cfg, run.state)).map((run) => run.id));
    const starting = await Promise.all(
      runs
        .filter((run) => run.state === QUEUED_STATE && this.ctx.cfg.startTransitions(run.automation))
        .map((run) => this.db.workflowStep(run)),
    );
    for (const step of starting) if (step) active.add(step.run_id);
    if (this.ctx.cfg.blueprint?.format === "0.1") {
      const running = await this.db.runningSteps(this.ctx.cfg.name);
      for (const step of running) if (step.follow_up_id) active.add(step.run_id);
    }
    return active.size;
  }

  async advance(run: Run): Promise<void> {
    // A pending Revert holds the run until tick's recovery pushes its branch and makes its move.
    if (run.revert_pending) return;
    const state = run.state;
    const desc = describeRunState(state);
    const blueprint = this.ctx.cfg.blueprint;
    const ofs = blueprint?.format === "0.1";
    const latest = ofs ? await this.db.currentStep(run) : undefined;
    const workflow = latest?.follow_up_id ? await this.db.workflowStep(run) : latest;
    if (run.ticket.source === "question" && state === QUEUED_STATE) {
      if (!ofs) {
        await this.move(run, "ESCALATED", "question runs require an Open Factory Spec 0.1 factory");
        return;
      }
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
          (step) => this.start(step),
          async () => (await this.activeRuns()) < this.ctx.cfg.limit("max_concurrent_runs"),
        );
      }
      return;
    }
    if (run.ticket.source === "question" && (state === "STOPPED" || state === "CANCELLED" || state === "ESCALATED"))
      return;
    if (ofs && desc.lifecycle !== "Queued") {
      const canStart = async () =>
        isAgentState(this.ctx.cfg, state) || (await this.activeRuns()) < this.ctx.cfg.limit("max_concurrent_runs");
      if (await this.foreman.advance(run, latest ?? null, workflow ?? null, (step) => this.start(step), canStart))
        return;
    }
    if (desc.lifecycle === "Resumable" || desc.lifecycle === "PermanentTerminal") return;
    const choosingStart = desc.lifecycle === "Queued" && this.ctx.cfg.startTransitions(run.automation) !== undefined;
    const step = ofs && (choosingStart || isStepState(this.ctx.cfg, state)) ? workflow : undefined;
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
          entry = this.ctx.cfg.entryStage(run.automation);
        } catch (error) {
          await this.escalate(run, `the run cannot start: ${errText(error)}`);
          return;
        }
        await this.enterStage(run, entry, "picked from the queue");
      }
    } else if (isStepState(this.ctx.cfg, state)) {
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
    if (step?.follow_up_id) step = await this.db.workflowStep(run);
    if (step === null) {
      let created: { role: string | null; model: string | null; provider: Step["provider"] };
      try {
        created = this.stepRecord(run.state, run.state === QUEUED_STATE ? RECORD_ROLE.transition : role);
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
      await this.start(step);
    } else if (st === "interrupted") {
      await this.retry(run, step, false);
    } else if (st === "failed") {
      const routing = isTransitionRole(step.role);
      if (routing && step.outcome?.retryable === false) {
        await this.escalate(run, py(step.error));
        return;
      }
      const tries = (await this.db.stepsForRun(run.id)).filter(
        (s) =>
          s.state_seq === run.state_seq &&
          !s.follow_up_id &&
          s.status === "failed" &&
          isTransitionRole(s.role) === routing,
      );
      if (tries.length <= this.ctx.cfg.limit("max_step_retries")) {
        await this.retry(run, step, true);
      } else {
        await this.escalate(run, `${run.state} step failed: ${py(step.error)}`);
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
    state: string,
    role?: string,
  ): { role: string | null; model: string | null; provider: Step["provider"] } {
    if (state === "OPEN_PR") return { role: null, model: null, provider: "claude" };
    if (state === GRADE_STATE) {
      const a = assignGrader(this.ctx.cfg);
      return { role: RECORD_ROLE[a.kind], model: a.model, provider: a.provider };
    }
    const a = assignmentFor(this.ctx.cfg, state, role);
    return { role: role ?? RECORD_ROLE[a.kind], model: a.model, provider: a.provider };
  }

  private async nextTry(run: Run, last = 0): Promise<number> {
    if (this.ctx.cfg.blueprint?.format !== "0.1") return last + 1;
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
    await this.start(fresh);
  }

  /** Claim a pending step and run it in the background; the next tick reads its result. */
  async start(step: Pick<Step, "id">): Promise<void> {
    if (await this.db.claimStep(step.id)) this.startStep(step.id);
  }

  // ---- outcomes ----

  /** Handle a completed Step. In OFS 0.1, the enclosing Scope routes after a Stage completes. */
  async onSuccess(run: Run, step: Step): Promise<void> {
    if (isTransitionRole(step.role)) {
      await this.onTransition(run, step);
      return;
    }
    const out = step.outcome as Dict;
    // The step resumed from a wait has ended: the snapshot it resumed from is spent, whatever the step chose next.
    if (run.wait_snapshot_id) run = await this.spendWaitSnapshot(run);
    // A Worker's request in any Stage: the run waits for a person. The decline note stays until the Stage succeeds.
    const wait = waitStateOf(out);
    if (wait === "AWAIT_APPROVAL" && this.ctx.cfg.blueprint?.format === "0.1") return this.refuseApproval(run, step);
    if (wait !== null) return this.enterWait(run, step, wait);
    if (run.feedback?.source === "decline" && run.feedback.stage === run.state) run = await this.spendDeclineNote(run);
    const s = run.state;
    if (s === GRADE_STATE) {
      await this.move(run, "OPEN_PR", `graded ${out.grades.length} unaided attachment(s)`);
    } else if (s === "OPEN_PR") {
      if (out.invalidated) {
        await this.reverifyOrEscalate(run, out);
      } else if (out.ci === "failure") {
        await this.fixOrEscalate(run, { source: "ci", checks: out.ci_detail }, "CI failed on the PR");
      } else {
        const pr: Dict = { ...(run.pr || {}), ci: out.ci, done: true };
        await this.move(run, "DONE", `PR ready (CI ${py(out.ci)})`, null, { pr });
        log.info(`run ${run.id} finished: PR ${py(pr.url)}, CI ${py(out.ci)}`);
      }
    } else {
      const stage = this.stage(s);
      if (this.blueprint.format === "0.1") {
        await this.completeOfsStage(run, stage, out, step);
        return;
      }
      switch (assignStage(this.ctx.cfg, stage).kind) {
        case "triage":
          return this.onTriage(run, stage, out);
        case "plan":
          return this.onPlan(run, stage, out);
        case "implement":
          return this.onImplement(run, stage, out);
        case "verify":
          return this.onVerify(run, stage, out);
        default: {
          const picked = await this.pick(run, stage, out.route);
          // A gate's reply is consumed by the Worker that picks the route: the next Stage does not inherit it.
          if (picked)
            await this.go(run, stage, picked, out.summary, stage.kind === "gate" ? { fields: { feedback: null } } : {});
        }
      }
    }
  }

  /** `step` is the Stage's own Step; null for a Scope, which has none and posts no comment. */
  private async completeOfsStage(run: Run, stage: FlatStage, outcome: Dict, step: Step | null): Promise<void> {
    const kind = assignStage(this.ctx.cfg, stage).kind;
    if (kind === "implement" && !outcome.ok) return this.onImplement(run, stage, outcome);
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
    const driver = this.stepRecord(run.state, RECORD_ROLE.transition);
    const routing = await this.db.createStep(
      run,
      driver.role,
      driver.model,
      await this.nextTry(run, step?.try ?? 0),
      driver.provider,
    );
    if (routing) await this.start(routing);
  }

  private async onTransition(run: Run, step: Step): Promise<void> {
    const { route, reason, outputs } = step.outcome!;
    if (run.state === QUEUED_STATE || step.role === SCOPE_START_ROLE) {
      const parent = step.role === SCOPE_START_ROLE ? run.state : null;
      const routes =
        parent === null ? this.ctx.cfg.startTransitions(run.automation) : this.stage(parent).scopeStart?.routes;
      const start = await this.pick(run, { id: "start", parent, routes: [...(routes ?? [])] }, route);
      if (start?.next.kind === "stage") await this.enterStage(run, start.next.id, reason);
      return;
    }
    const stage = this.stage(run.state);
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
    const kind = assignStage(this.ctx.cfg, stage).kind;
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
    const body =
      output === "deliverable" && outcome.verification !== undefined
        ? this.ctx.cfg.emit("deliverable", run, { deliverable: text, verification: outcome.verification })
        : this.ctx.cfg.emit("output-comment", run, { stage: stage.id, output, text });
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

  private async postDeliverable(run: Run, outcome: Dict): Promise<void> {
    await this.comment(
      run,
      `${run.id}:deliverable:${run.state_seq}`,
      this.ctx.cfg.emit("deliverable", run, { deliverable: outcome.deliverable, verification: outcome.verification }),
    );
  }

  private async onTriage(run: Run, stage: FlatStage, out: Dict): Promise<void> {
    if (out.decision === "accept") {
      const picked = await this.pick(run, stage, out.route);
      if (!picked) return;
      await this.postDeliverable(run, out);
      await this.go(run, stage, picked, out.summary);
    } else if (out.decision === "needs_info") {
      const body = this.ctx.cfg.emit("needs-info", run, { questions: out.questions as Array<string> });
      await this.comment(run, `${run.id}:needs_info:${run.state_seq}`, body);
      await this.move(
        run,
        "NEEDS_INFO",
        out.summary,
        null,
        { waiting_since: now() },
        this.notice(run, "NEEDS_INFO", `needs information: ${out.questions[0]}`, String(run.state_seq)),
      );
    } else {
      await this.finish(run, "REJECTED", out.reason, true);
    }
  }

  private async onPlan(run: Run, stage: FlatStage, out: Dict): Promise<void> {
    // The route is checked before the run waits for a person, so an approval always has somewhere to go.
    const picked = await this.pick(run, stage, out.route);
    if (!picked) return;
    await this.db.updateRun(run.id, { plan: out });
    // A terminal route has no stage to approve into, so the run never waits for an approval it could not use.
    if (picked.next.kind === "terminal") {
      await this.go(run, stage, picked, "plan ready");
    } else if (this.ctx.cfg.planApprovalRisks.includes(out.risk)) {
      await this.comment(
        run,
        `${run.id}:approval:${run.state_seq}`,
        this.markdown("plan-approval", run, { plan: out }, {}),
      );
      await this.move(run, "AWAIT_PLAN_APPROVAL", `${out.risk} risk plan`, null, { waiting_since: now() });
    } else {
      await this.go(run, stage, picked, "plan ready", { fields: { feedback: null } });
    }
  }

  private async onImplement(run: Run, stage: FlatStage, out: Dict): Promise<void> {
    if (out.ok) {
      const picked = await this.pick(run, stage, (out.implement ?? {}).route);
      if (picked) await this.go(run, stage, picked, `candidate commit ${cut(out.head_sha, 12)}`);
    } else {
      await this.fixOrEscalate(
        run,
        { source: "implement", reason: out.reason ?? null, implement: out.implement ?? null },
        `implement: ${py(out.reason)}`,
        stage.id,
      );
    }
  }

  private async recordVerdict(run: Run, out: Dict): Promise<Run> {
    const previous = run.verdict_history ?? [];
    if (this.blueprint.format === "0.1" && previous.some((verdict) => verdict.step_id === out.step_id)) return run;
    const hist = [...previous, out];
    await this.db.updateRun(run.id, { verdict: out, verdict_history: hist });
    return { ...run, verdict: out, verdict_history: hist };
  }

  private async onVerify(run: Run, stage: FlatStage, out: Dict): Promise<void> {
    const judged = await this.recordVerdict(run, out);
    if (out.verdict === "pass") {
      const picked = await this.pick(judged, stage, out.route);
      if (picked)
        await this.go(judged, stage, picked, `verifier passed ${cut(out.commit_sha, 12)}`, {
          about: out.summary,
          feedback: { source: "verifier", verdict: out },
        });
      return;
    }
    // A terminal outcome the Worker declared (escalated, rejected) ends the run whatever the verdict: a failed verdict
    // must not turn it into another fix round.
    const terminal = await this.terminalPick(stage, out.route);
    if (terminal) {
      await this.go(
        judged,
        stage,
        terminal,
        `verifier failed (tamper_check ${py(out.tamper_check)}): ${py(out.summary)}`,
        { about: out.summary },
      );
      return;
    }
    // A verdict the verifier or the core failed sends the change back, whatever route the Worker chose.
    await this.fixOrEscalate(
      judged,
      { source: "verifier", verdict: out },
      `verifier failed (tamper_check ${py(out.tamper_check)}): ${py(out.summary)}`,
      await this.reworkStage(judged, stage, out.route),
      { rework: true },
    );
  }

  /** The route the Worker chose when it is a declared escalated or rejected outcome of the stage, else null. Never escalates. */
  private async terminalPick(stage: FlatStage, chosen: unknown): Promise<Picked | null> {
    const route = chosenRoute(stage, chosen);
    if (route === null) return null;
    const next = nextOf(this.blueprint, route, stage.parent);
    return next.kind === "terminal" && (next.outcome === "escalated" || next.outcome === "rejected")
      ? { route, next }
      : null;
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
      return { route, next: nextOf(this.blueprint, route, stage.parent) };
    } catch (error) {
      await this.escalate(run, errText(error));
      return null;
    }
  }

  /**
   * Take the run along a picked route. `reason` is the move's reason; `about` says what the stage found when the route ends
   * the run. Once the run has a change, routes into implement Stages and returns to previously entered Scopes count
   * against max_fix_attempts. A route to `done` goes through deliver. A route back to a Stage counts
   * against that Stage's rework_limit, whether a Worker or an operator at a gate chose it.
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
      else if (this.blueprint.format === "0.1" && stage.parent !== null) {
        await this.move(run, stage.parent, reason, null, {
          scope_handoff: { stage: stage.parent, outputs: over.outputs ?? null },
        });
      } else await this.deliver(run, reason);
      return;
    }
    const target = this.stage(next.id);
    if (target.kind === "gate") {
      await this.enterGate(run, next.id, reason, over.fields ?? {});
      return;
    }
    const kind = assignStage(this.ctx.cfg, target).kind;
    const { sendBack, previouslyEntered } = await this.routeHistory(run, stage.id, next.id);
    const fixesChange = kind === "implement" || (target.scopeStart && previouslyEntered);
    if (fixesChange && run.head_sha && run.head_sha !== run.base_sha) {
      const feedback = over.feedback ?? { source: "route", from: stage.id, route: route.to, reason: about };
      await this.fixOrEscalate(
        run,
        target.scopeStart ? { ...feedback, scopeEntry: true } : feedback,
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
      kind === "implement" ? 1 : null,
      target.scopeStart ? { ...over.fields, feedback: null } : (over.fields ?? {}),
      [],
      sendBack ? next.id : null,
    );
  }

  /** Fix attempts use the whole Scope history. OFS rework counts start over after Rewind or Rerun. */
  private async routeHistory(run: Run, from: string, to: string) {
    if (this.blueprint.format !== "0.1") {
      const order = this.blueprint.order;
      return { sendBack: order.indexOf(to) <= order.indexOf(from), previouslyEntered: false };
    }
    const states = await this.db.states(run.id);
    const lastEntry = states.findLastIndex(({ state }) => state === to) + 1;
    return {
      sendBack: from === to || lastEntry >= (run.rework_start_seq ?? 1),
      previouslyEntered: lastEntry > 0,
    };
  }

  /**
   * Allows one more send-back to `stage` and returns true. When its rework_limit is spent, escalates the run with `reason` and returns false.
   * In 0.1, a Stage with no rework_limit uses the factory's max_fix_attempts.
   */
  private async takeSendBackOrEscalate(run: Run, stage: string, reason: string): Promise<boolean> {
    const limit =
      this.stage(stage).reworkLimit ??
      (this.blueprint.format === "0.1" ? this.ctx.cfg.limit("max_fix_attempts") : null);
    if (limit === null) return true;
    if (reworkRemains(await this.db.reworkCount(run.id, stage), limit)) return true;
    await this.escalate(run, `${reason} (${stage} reached its rework limit of ${limit})`);
    return false;
  }

  /**
   * The run waits at the gate for a person: the gate's own Stage runs only once they answer. The prompt is posted before the
   * move, as escalate and finish post theirs: a failed post leaves the run where it was, and the next tick reads the step that
   * routed here again and retries it. Posted after, a failure would leave the gate with no prompt on the issue, and nothing
   * retries it.
   */
  private async enterGate(run: Run, gate: string, reason: string, fields: RunFields): Promise<void> {
    await this.postGate(run, gate, reason);
    await this.move(run, stateOfTarget(this.blueprint, gate), reason, null, { ...fields, waiting_since: now() });
  }

  /** A fresh run enters its entry Stage; a gate entry Stage waits for a person as any gate does. */
  async enterStage(run: Run, id: string, reason: string): Promise<void> {
    if (this.stage(id).kind === "gate") await this.enterGate(run, id, reason, {});
    else await this.move(run, id, reason);
  }

  /** The gate's prompt on the issue: what the person decides, and the routes they may choose. The key is per entry, so a gate entered again is posted again. */
  private async postGate(run: Run, gate: string, reason: string): Promise<void> {
    const view = gateView(this.ctx.cfg, gate);
    if (view === null) return;
    const text = view.instructions.trim() === "" ? reason : view.instructions;
    await this.comment(
      run,
      `${run.id}:gate:${gate}:${run.state_seq}`,
      this.ctx.cfg.emit("gate", run, { label: view.label, text, routes: view.routes }),
    );
  }

  /** A move into a gate's wait posts that gate's prompt first, as enterGate does. Any other state posts nothing. */
  async postGateOfWait(run: Run, state: string, reason: string): Promise<void> {
    const gate = gateOfWait(state);
    if (gate !== null) await this.postGate(run, gate, reason);
  }

  /**
   * An operator's route choice at the gate the run waits at: the run takes that route as the Worker's choice would be taken,
   * so a route into a work Stage, into another gate, or to a terminal outcome each go where the blueprint says.
   */
  async takeRoute(run: Run, route: BlueprintRoute): Promise<void> {
    const gate = gateOfWait(run.state);
    if (gate === null) throw new Error(`run ${run.id} is in ${run.state}, not at a gate`);
    await this.go(
      run,
      this.stage(gate),
      { route, next: nextOf(this.blueprint, route) },
      `the operator chose ${route.to} at the gate`,
      { about: route.when },
    );
  }

  /**
   * The route to `done`: the end of the blueprint, and the start of what the core does itself. The change is delivered only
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
        : [
            this.blueprint.format === "0.1"
              ? "no verify-role Stage passed on the head commit"
              : "no passing verification of the change",
          ];
    if (problems.length > 0) {
      await this.escalate(run, `the change cannot be delivered: ${problems.join("; ")}`);
      return;
    }
    const recall = (await this.db.attachmentsForRun(run.id)).some((a) => a.kind === "unaided");
    await this.move(run, recall ? GRADE_STATE : "OPEN_PR", reason, null, fields);
  }

  /** The implement stage a change goes back to: the one the Worker's route names when it names one, else the run's own. */
  private async reworkStage(run: Run, stage: FlatStage, chosen: unknown): Promise<string | undefined> {
    try {
      const next = nextOf(this.blueprint, selectRoute(stage, chosen), stage.parent);
      if (next.kind === "stage" && assignStage(this.ctx.cfg, this.stage(next.id)).kind === "implement") return next.id;
    } catch {
      // The Worker's route is no help; the core's own choice below does not depend on it.
    }
    return undefined;
  }

  /** The stages of a kind, in blueprint order. */
  private stagesOf(kind: "implement" | "verify"): Array<string> {
    return this.blueprint.order.filter((id) => assignStage(this.ctx.cfg, this.stage(id)).kind === kind);
  }

  /**
   * The stage that handles `kind` for the run: the blueprint's only one, or, when it has several, the one whose Worker last
   * handled it for this run (the first when none has).
   */
  private async stageForRun(run: Run, kind: "implement" | "verify"): Promise<string | null> {
    const candidates = this.stagesOf(kind);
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
  async reverifyOrEscalate(run: Run, out: Dict): Promise<void> {
    const remote = out.remote_sha;
    const reason = `verdict invalidated: ${py(out.reason)}`;
    if (!remote) {
      await this.fixOrEscalate(run, { source: "open_pr", reason: out.reason }, reason);
      return;
    }
    const verify = await this.stageForRun(run, "verify");
    if (verify === null) {
      await this.escalate(run, `${reason} (the blueprint has no verify stage to check the new commit)`);
    } else if (fixAttemptsRemain(run.fix_attempts, this.ctx.cfg.limit("max_fix_attempts"))) {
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
    if (!fixAttemptsRemain(run.fix_attempts, this.ctx.cfg.limit("max_fix_attempts"))) {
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
    await this.move(
      run,
      target,
      cut(this.ctx.redactor.text(`fix attempt ${n}: ${reason}`), 500),
      n + 1,
      { fix_attempts: n, feedback },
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
    const body = this.ctx.cfg.emit("gate-wait", run, {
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
    const out = step.outcome as Dict;
    const gate = state === "AWAIT_GATE" && this.ctx.cfg.blueprint?.format === "0.1";
    const comment = gate && run.ticket.source !== "question";
    const notify = gate && this.ctx.cfg.notifyEvents.includes(state);
    const threadUrl = comment || notify ? await this.gateWaitThreadUrl(run) : null;
    if (comment) await this.postGateWaitComment(run, step, out, threadUrl);

    let snapshot: string | null = typeof out.snapshot_id === "string" ? out.snapshot_id : null;
    if (snapshot === null && step.sandbox_id) {
      snapshot = await this.ctx.sandboxes.snapshot(step.sandbox_id);
      await this.ctx.sandboxes.delete(step.sandbox_id);
    }
    try {
      const reason =
        typeof out.reask_reason === "string" && out.skill === "gate"
          ? `Gate ${out.gate} reopened: ${out.reask_reason}`
          : `${step.state} asked: ${requestText(out)}`;
      const thread = threadUrl ? `<${threadUrl}|Run Thread>` : "Run Thread";
      const prompt = notify
        ? this.ctx.redactor
            .text(String(out.prompt))
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;")
        : "";
      await this.move(
        run,
        state,
        reason,
        null,
        { waiting_since: now(), wait_snapshot_id: snapshot },
        notify
          ? this.notice(
              run,
              state,
              `Gate ${out.gate} waits for a reply in its ${thread}.\nQuestion: ${prompt}`,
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
   * A 0.1 definition has no approval requests, and a run never enters AWAIT_APPROVAL from persisted state: a step that
   * succeeded with an approval outcome (saved before the cutover or before a restart) escalates the run, and the snapshot
   * its handler took is deleted once the move has committed. The parser refuses a fresh approval before it snapshots.
   */
  private async refuseApproval(run: Run, step: Step): Promise<void> {
    const snapshot = (step.outcome as Dict).snapshot_id;
    try {
      await this.escalate(run, `${step.state} asked for an approval, but ${NO_APPROVAL_REQUESTS}`);
    } finally {
      if (typeof snapshot === "string") await this.discardSnapshot(snapshot);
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
    if (resumed && run.wait_snapshot_id) await this.startRestored(resumed, run.wait_snapshot_id);
  }

  /**
   * An Owner or Member approved a mid-Stage Approval request (AWAIT_APPROVAL): follow the blueprint's per-kind `approve`
   * route (defaulting to the asking Stage), restore the sandbox from the wait's snapshot for a work Stage so the Worker
   * continues its session (`claude --continue`), or clear the snapshot in the move that ends the wait when routing to a gate or a terminal outcome.
   */
  async approveApproval(run: Run, reason: string): Promise<void> {
    const asking = askingStep(await this.db.stepsForRun(run.id), run.state);
    if (!asking) throw new Error(`run ${run.id} waits in ${run.state} with no step that asked`);
    const { kind } = approvalOf(asking.outcome);
    const next = approvedRoute(this.blueprint, this.blueprint.approvals, kind);
    if (next?.kind === "terminal") {
      if (next.outcome === "rejected") await this.finish(run, "REJECTED", reason, true);
      else if (next.outcome === "escalated") await this.escalate(run, reason);
      else await this.deliver(run, reason, { wait_snapshot_id: null });
      return;
    }
    const targetId = next ? next.id : asking.state;
    // A gate's move clears the snapshot, and move() deletes it.
    if (this.stage(targetId).kind === "gate") {
      await this.enterGate(run, targetId, reason, { wait_snapshot_id: null });
      return;
    }
    const request = this.ctx.redactor.text(requestText(asking.outcome));
    const feedback: WaitReply = { source: "wait", wait: run.state, stage: targetId, request, reply: "Approved" };
    await this.move(run, targetId, reason, null, { feedback: feedback as unknown as Dict });
    const resumed = await this.db.getRun(run.id);
    if (resumed && run.wait_snapshot_id) await this.startRestored(resumed, run.wait_snapshot_id);
  }

  /**
   * An Owner or Member declined a mid-Stage Approval request (AWAIT_APPROVAL) with a redacted note: follow the blueprint's
   * per-kind `decline` route (defaulting to the asking Stage), counting toward that Stage's Rework limit. At the limit the
   * run escalates and deletes the snapshot; otherwise it returns to the Stage fresh with the note and deletes the snapshot.
   */
  async declineApproval(run: Run, note: string, reason: string): Promise<void> {
    const asking = askingStep(await this.db.stepsForRun(run.id), run.state);
    if (!asking) throw new Error(`run ${run.id} waits in ${run.state} with no step that asked`);
    const { kind } = approvalOf(asking.outcome);
    const next = declinedRoute(this.blueprint, this.blueprint.approvals, kind);
    if (next?.kind === "terminal") {
      if (next.outcome === "rejected") await this.finish(run, "REJECTED", reason, true);
      else if (next.outcome === "escalated") await this.escalate(run, reason);
      else await this.deliver(run, reason, { wait_snapshot_id: null });
      return;
    }
    const targetId = next ? next.id : asking.state;
    // A gate's move, and the decline's own move below, clear the snapshot; move() deletes it, once.
    if (this.stage(targetId).kind === "gate") {
      await this.enterGate(run, targetId, reason, { wait_snapshot_id: null });
      return;
    }
    if (!(await this.takeSendBackOrEscalate(run, targetId, reason))) return;
    const request = this.ctx.redactor.text(requestText(asking.outcome));
    const redactedNote = this.ctx.redactor.text(note);
    await this.move(
      run,
      targetId,
      reason,
      null,
      { wait_snapshot_id: null, feedback: { source: "decline", stage: targetId, request, note: redactedNote } },
      [],
      targetId,
    );
  }

  /** Start the run's step in a sandbox restored from `snapshot`. A run that moved meanwhile gets no step: the next tick decides. */
  private async startRestored(run: Run, snapshot: string): Promise<void> {
    const record = this.stepRecord(run.state);
    const step = await this.db.createStep(run, record.role, record.model, 1, record.provider);
    if (!step || !(await this.db.claimStep(step.id))) return;
    try {
      const sid = await this.ctx.sandboxes.restore(snapshot, sandboxStart(this.ctx.cfg, run, step));
      // A step that Stop or Cancel interrupted meanwhile keeps no sandbox.
      if (!(await this.db.updateStep(step.id, { sandbox_id: sid }))) await this.ctx.sandboxes.delete(sid);
    } catch (error) {
      log.warning(
        `run ${run.id}: could not restore snapshot ${snapshot}; the step restores it itself: ${errText(error)}`,
      );
    }
    this.startStep(step.id);
  }

  /** The step resumed from the run's wait has ended: its snapshot goes, and so does the reply it carried as feedback. */
  private async spendWaitSnapshot(run: Run): Promise<Run> {
    const fields: RunFields = {
      wait_snapshot_id: null,
      ...(run.feedback?.source === "wait" ? { feedback: null } : {}),
    };
    await this.db.updateRun(run.id, fields);
    await this.discardSnapshot(run.wait_snapshot_id!);
    return { ...run, ...fields };
  }

  /** The Stage a declined approval request returned to has succeeded: its note is spent, so a later entry does not repeat it. */
  private async spendDeclineNote(run: Run): Promise<Run> {
    await this.db.updateRun(run.id, { feedback: null });
    return { ...run, feedback: null };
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
  async escalate(run: Run, reason: string, fields: RunFields = {}): Promise<void> {
    await this.comment(run, `${run.id}:escalated`, this.ctx.cfg.emit("escalated", run, { reason }));
    await this.killCurrentSandbox(run);
    // Escalating from a fixed wait clears resume_state so Continue cannot re-enter a wait with no request record; gates keep their target.
    const resume_state = isFixedWait(run.state) ? null : run.state;
    // Redacted before the cut: a cut through a secret would otherwise store the start of it.
    await this.move(
      run,
      "ESCALATED",
      cut(this.ctx.redactor.text(reason), 1000),
      null,
      { resume_state, ...fields },
      this.notice(run, "ESCALATED", reason),
    );
  }

  /** End the run. With `explain`, post the reason on the issue; the issue stays open for the maintainer. */
  async finish(run: Run, state: string, reason: string, explain: boolean): Promise<void> {
    if (explain) await this.comment(run, `${run.id}:rejected`, this.ctx.cfg.emit("rejected", run, { reason }));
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
   * The message is redacted before it is stored.
   */
  notice(run: Run, event: string, message: string, key = ""): Array<NewEvent> {
    if (!this.ctx.cfg.notifyEvents.includes(event)) return [];
    return [
      notificationEvent(event, key, {
        message: this.ctx.redactor.text(message),
        issue_ref: run.issue_ref,
        ticket_url: run.ticket.url,
        at: now().toISOString(),
      }),
    ];
  }

  /** Post on the issue once per key. Agent text is redacted before it leaves the factory. */
  async comment(run: Pick<Run, "issue_ref">, key: string, body: string): Promise<void> {
    await this.ctx.intake.comment(run.issue_ref, key, this.ctx.redactor.text(body));
  }

  /** Emit `event` for this run, with the fields the step just produced (they are not on `run` yet). */
  markdown<N extends EventName>(event: N, run: Run, fields: Partial<Run>, data: EventData[N]): string {
    return this.ctx.cfg.emit(event, { ...run, ...fields }, data);
  }
}
