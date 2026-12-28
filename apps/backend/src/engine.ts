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

export function isStepState(cfg: Pick<Config, "blueprint">, state: string): boolean {
  return CORE_PHASES.includes(state) || (cfg.blueprint?.stages.has(state) ?? false);
}

export function isAgentState(cfg: Pick<Config, "blueprint">, state: string): boolean {
  return state !== "OPEN_PR" && isStepState(cfg, state);
}

export function isStoppable(cfg: Pick<Config, "blueprint">, state: string): boolean {
  return state === QUEUED_STATE || isStepState(cfg, state) || isWaitState(state);
}

export function isRewindable(cfg: Pick<Config, "blueprint">, state: string): boolean {
  return isStoppable(cfg, state) || isResumableState(state);
}

export function stateTimeoutS(cfg: Pick<Config, "timeoutS">, state: string): number | null {
  const desc = describeRunState(state);
  if (desc.lifecycle === "Queued" || desc.lifecycle === "Resumable" || desc.lifecycle === "PermanentTerminal")
    return null;
  return cfg.timeoutS(state);
}

export type RunPhase = "queued" | "active" | "waiting" | "done";

export function runPhase(run: { state: string }): RunPhase {
  const desc = describeRunState(run.state);
  if (desc.terminal) return "done";
  if (desc.lifecycle === "Queued") return "queued";
  if (desc.lifecycle === "Active") return "active";
  return "waiting";
}
export const TICK_INTERVAL_MS = 5000;
export const DOWNTIME_GAP_S = 120;
export const SANDBOX_SWEEP_INTERVAL_S = 60;
export const INCIDENT_CHECK_INTERVAL_S = 300;
export const RECOVER_LIST_S = 60;
const UNREADABLE_RUN_REASON = "the run was stored before the definition format was recorded";

export function isUnreadableOpenRun(run: Pick<Run, "definition_format" | "state">): boolean {
  return run.definition_format === null && !isTerminalState(run.state);
}

export type NoticePart = string | { url: string; label: string };

function slackText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function reassignedAfter(t: Ticket, run: Run): boolean {
  return !!t.assigned_at && new Date(t.assigned_at).getTime() > run.state_entered_at.getTime();
}

function cut(text: string, limit: number): string {
  const codePoints = Array.from(text);
  return codePoints.length <= limit ? text : codePoints.slice(0, limit).join("");
}

function pythonStr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  return String(v);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface Picked {
  route: BlueprintRoute;
  next: Next;
}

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
  lastSandboxSweep = Date.now() / 1000;
  readonly validateTicket: ValidateFunction;
  readonly inflight = new Set<Promise<void>>();
  private readonly actions: EngineRunActions;
  private readonly foreman: ForemanThread;
  private readonly bus: EventBus;

  constructor(readonly ctx: EngineCtx<C>) {
    this.bus = createEngineBus(ctx);
    const schema = JSON.parse(readFileSync(ctx.cfg.schemaPath("ticket.schema.json"), "utf8"));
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
      enterStage: (run, id, reason) => this.enterStage(run, id, reason),
      resumeWait: (run, reply, reason) => this.resumeWait(run, reply, reason),
      discardSnapshot: (snapshot) => this.discardSnapshot(snapshot),
    });
    this.foreman = new ForemanThread(ctx, this.actions);
  }

  private get db() {
    return this.ctx.db;
  }

  async recover(): Promise<void> {
    await this.db.recoverFollowUpDecisions(this.ctx.cfg.name);
    await this.db.heartbeat(now(), DOWNTIME_GAP_S);
    const running = await this.db.runningSteps(this.ctx.cfg.name);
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
        stageHarness: this.stageHarness(step),
        sandbox: listed && this.presenceOf(step, listed),
      });
      if (plan.kind === "reattach") {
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

  private stageHarness(step: Step): Harness | null {
    const blueprint = this.ctx.cfg.blueprint;
    if (step.follow_up_id) {
      return blueprint ? assignmentFor(this.ctx.cfg, step.state, step.role).provider : null;
    }
    if (
      !blueprint ||
      (!blueprint.stages.has(step.state) &&
        !(step.state === QUEUED_STATE && step.role === RECORD_ROLE.transition && blueprint.startTransitions))
    )
      return null;
    return assignmentFor(this.ctx.cfg, step.state, step.role).provider;
  }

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

  private presenceOf(step: Step, listed: Array<SandboxInfo>): SandboxPresence {
    const info = listed.find((sb) => sb.id === step.sandbox_id);
    if (info === undefined) return "missing";
    return this.isOwn(info) && info.metadata?.["factory-step"] === step.id ? "present" : "foreign";
  }

  private isOwn(sb: SandboxInfo): boolean {
    const env = this.ctx.cfg.environment ?? null;
    return (sb.metadata || {}).factory === this.ctx.cfg.name && ((sb.metadata || {})["factory-env"] || null) === env;
  }

  private async ownSandboxes(): Promise<Array<SandboxInfo>> {
    return (await this.ctx.sandboxes.list()).filter((sb) => this.isOwn(sb));
  }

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
    return (
      isStepState(this.ctx.cfg, run.state) ||
      Boolean(step.follow_up_id) ||
      (run.state === QUEUED_STATE &&
        step.role === RECORD_ROLE.transition &&
        this.ctx.cfg.startTransitions(run.automation) !== undefined)
    );
  }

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
        return;
      }
    }
  }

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
      await this.repairThreads();
    }
    if (this.ctx.intake.repository && !this.targetFollowed) return;
    for (const run of (await this.db.pendingReverts(this.ctx.cfg.name)).filter(
      (run) => run.definition_format !== null,
    )) {
      const pending = run.revert_pending;
      if (!pending) continue;
      try {
        const beforePush = async () => {
          await this.killCurrentSandbox(run);
        };
        if (await this.ctx.pushBroker.recover(run, beforePush)) {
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
    await this.continueFixedRuns();
  }

  private readonly incidentChecks = new Map<string, number>();
  private readonly undeployedFixes = new Set<string>();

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
        if (error instanceof RunActionError) log.info(`run ${incident.run_id}: not continued: ${error.message}`);
        else log.exception(`reading incident ${incident.url} of run ${incident.run_id} failed`, error);
      }
    }
  }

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
        log.info(error.message);
      }
    }
  }

  private targetFollowed = false;

  private claimedNames = new Set<string>();

  private async claimLegacyRuns(): Promise<void> {
    for (const name of await this.db.unclaimedRepoNames()) {
      const key = name.toLowerCase();
      if (this.claimedNames.has(key)) continue;
      this.claimedNames.add(key);
      try {
        const found = await this.ctx.intake.identify?.(name);
        if (found) await this.db.claimRuns(name, found.id);
      } catch (error) {
        this.claimedNames.delete(key);
        log.warning(`could not ask GitHub which repository ${name} is: ${errText(error)}`);
      }
    }
  }

  private targetName: string | null = null;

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
        { runId, factory: cfg.name, ticket, version: cfg.version, automation: null },
        { id: randomUUID(), author: ticket.author, text: question },
      ),
    };
  }

  private storedTicket(t: Ticket): Ticket {
    return redactTicket(t, (text) => this.ctx.redactor.text(text));
  }

  private assertTicket(t: Ticket): void {
    const valid: boolean = this.validateTicket(t);
    if (!valid) {
      throw new Error(
        `ticket ${t.ref} does not match ticket.schema.json: ${JSON.stringify(this.validateTicket.errors)}`,
      );
    }
  }

  private newRunId(): string {
    const d = now().toISOString();
    return `run-${d.slice(0, 4)}${d.slice(5, 7)}${d.slice(8, 10)}-${randomBytes(3).toString("hex")}`;
  }

  private get blueprint() {
    const bp = this.ctx.cfg.blueprint;
    if (bp === null) throw new Error("the definition declares no blueprint stages");
    return bp;
  }

  private stage(id: string): FlatStage {
    return stageOf(this.blueprint, id);
  }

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

  async move(
    run: Run,
    state: string,
    reason: string,
    attempt: number | null = null,
    fields: RunFields = {},
    events: Array<NewEvent> = [],
    rework: string | null = null,
  ): Promise<void> {
    const stored = this.ctx.redactor.text(reason);
    const spent = spentSnapshot(run, state, fields);
    const scope = run.scope_handoff?.stage;
    const clearHandoff = scope !== undefined && !isResumableState(state) && (run.state === scope || state !== scope);
    const clearScopeFeedback =
      run.feedback?.scopeEntry === true &&
      !isResumableState(state) &&
      !(isResumableState(run.state) && state === run.resume_state) &&
      this.ctx.cfg.blueprint?.stages.get(state)?.parent !== run.state;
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

  private losesFixCredit(run: Run, state: string): boolean {
    const scope = run.fix_credit_scope;
    if (scope === undefined || scope === null) return false;
    if (isResumableState(state) || isWaitState(state)) return false;
    const stage = this.ctx.cfg.blueprint?.stages.get(state);
    return (
      stage === undefined ||
      assignStage(this.ctx.cfg, stage).kind === "implement" ||
      !this.lineage(stage).includes(scope)
    );
  }

  private async announce(run: Run, state: string, reason: string | null): Promise<void> {
    log.info(`run ${run.id}: ${run.state} -> ${state} (${reason})`);
    if (isAttentionState(state)) await this.openThread(run.id);
  }

  async repairThreads(): Promise<void> {
    try {
      for (const runId of await this.db.runsWithoutThread(this.ctx.cfg.name, ATTENTION_STATES))
        await this.openThread(runId);
    } catch (error) {
      log.warning(`could not look for runs without a thread: ${errText(error)}`);
    }
  }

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

  async runningAgeS(run: Run, limitS: number = this.ctx.cfg.timeoutS(run.state)): Promise<number> {
    return this.runningAgeSince(run.state_entered_at, limitS);
  }

  private async runningAgeSince(enteredAt: Date, limitS: number, at?: Date): Promise<number> {
    at ??= now();
    const wallS = (at.getTime() - enteredAt.getTime()) / 1000;
    if (wallS <= limitS) return wallS;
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
    const active = new Set(runs.filter((run) => isAgentState(this.ctx.cfg, run.state)).map((run) => run.id));
    const starting = await Promise.all(
      runs
        .filter((run) => run.state === QUEUED_STATE && this.ctx.cfg.startTransitions(run.automation))
        .map((run) => this.db.workflowStep(run.id, run.state_seq)),
    );
    for (const step of starting) if (step) active.add(step.run_id);
    const running = await this.db.runningSteps(this.ctx.cfg.name);
    for (const step of running) if (step.follow_up_id) active.add(step.run_id);
    return active.size;
  }

  async advance(run: Run): Promise<void> {
    if (run.definition_format === null || run.revert_pending) return;
    const state = run.state;
    const desc = describeRunState(state);
    const blueprint = this.ctx.cfg.blueprint;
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
          (step) => this.start(step),
          async () => (await this.activeRuns()) < this.ctx.cfg.limit("max_concurrent_runs"),
        );
      }
      return;
    }
    if (run.ticket.source === "question" && (state === "STOPPED" || state === "CANCELLED" || state === "ESCALATED"))
      return;
    if (desc.lifecycle !== "Queued") {
      const canStart = async () =>
        isAgentState(this.ctx.cfg, state) || (await this.activeRuns()) < this.ctx.cfg.limit("max_concurrent_runs");
      if (await this.foreman.advance(run, latest ?? null, workflow ?? null, (step) => this.start(step), canStart))
        return;
    }
    if (desc.lifecycle === "Resumable" || desc.lifecycle === "PermanentTerminal") return;
    const choosingStart = desc.lifecycle === "Queued" && this.ctx.cfg.startTransitions(run.automation) !== undefined;
    const step = choosingStart || isStepState(this.ctx.cfg, state) ? workflow : undefined;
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
    if (step?.follow_up_id) step = await this.db.workflowStep(run.id, run.state_seq);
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
      if (tries.length <= this.ctx.cfg.limit("max_step_retries")) {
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
    if (fresh === null) return;
    log.info(`run ${run.id}: ${run.state} step retry ${fresh.id} (${count ? "counted" : "after interruption"})`);
    await this.start(fresh);
  }

  async start(step: Pick<Step, "id">): Promise<void> {
    if (await this.db.claimStep(step.id)) this.startStep(step.id);
  }

  async onSuccess(run: Run, step: Step): Promise<void> {
    if (isTransitionRole(step.role)) {
      await this.onTransition(run, step);
      return;
    }
    const outcome = step.outcome as Dict;
    if (run.wait_snapshot_id || run.feedback?.source === "wait") run = await this.spendWaitSnapshot(run);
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
      await this.completeOfsStage(run, this.stage(state), outcome, step);
    }
  }

  private async completeOfsStage(run: Run, stage: FlatStage, outcome: Dict, step: Step | null): Promise<void> {
    const kind = assignStage(this.ctx.cfg, stage).kind;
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
    if (kind === "plan") await this.db.updateRun(run.id, { plan: { ...outcome, route } });
    const feedback = kind === "verify" ? { source: "verifier", verdict: outcome } : undefined;
    await this.go(judged, stage, picked, reason, {
      feedback,
      outputs,
      fields: kind === "plan" ? { feedback: null } : {},
    });
  }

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
      if (step.comment_undelivered) await this.db.recordCommentDelivery(step, null);
    } catch (error) {
      if (!(error instanceof CommentRejectedError)) throw error;
      const reason = this.ctx.redactor.text(error.message);
      log.warning(`run ${run.id}: the comment on '${output}' of ${step.state} was refused for good: ${reason}`);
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
        const action = next.outcome === "merge" ? route.to : null;
        await this.deliver(
          run,
          reason,
          action || run.pr?.merge_action
            ? {
                pr: { merge_action: action, merge_version: this.ctx.cfg.mergeVersion },
              }
            : {},
        );
      }
      return;
    }
    const target = this.stage(next.id);
    const kind = assignStage(this.ctx.cfg, target).kind;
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

  private lineage(stage: FlatStage): Array<string> {
    return stage.parent === null ? [stage.id] : [stage.id, ...this.lineage(this.stage(stage.parent))];
  }

  private async takeSendBackOrEscalate(run: Run, stage: string, reason: string): Promise<boolean> {
    const limit = this.stage(stage).reworkLimit ?? this.ctx.cfg.limit("max_fix_attempts");
    if (reworkRemains(await this.db.reworkCount(run.id, stage), limit)) return true;
    await this.escalate(run, `${reason} (${stage} reached its rework limit of ${limit})`);
    return false;
  }

  private async enterStage(run: Run, id: string, reason: string): Promise<void> {
    const target = this.stage(id);
    if (assignStage(this.ctx.cfg, target).kind === "implement") {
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
      firstScopeEntry?: boolean;
    },
  ): Promise<void> {
    const hasChange = Boolean(run.head_sha && run.head_sha !== run.base_sha);
    const credit = run.fix_credit_scope ?? null;
    const credited = credit !== null && this.lineage(target).slice(1).includes(credit);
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

  private stagesOf(kind: "implement" | "verify"): Array<string> {
    return this.blueprint.order.filter((id) => assignStage(this.ctx.cfg, this.stage(id)).kind === kind);
  }

  private async stageForRun(run: Run, kind: "implement" | "verify"): Promise<string | null> {
    const candidates = this.stagesOf(kind);
    if (candidates.length <= 1) return candidates[0] ?? null;
    const role = RECORD_ROLE[kind];
    const last = (await this.db.stepsForRun(run.id))
      .filter((s) => s.role === role && s.status === "succeeded" && candidates.includes(s.state))
      .at(-1);
    return last?.state ?? candidates[0]!;
  }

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
    } else if (fixAttemptsRemain(run.fix_attempts, this.ctx.cfg.limit("max_fix_attempts"))) {
      await this.move(run, verify, cut(this.ctx.redactor.text(reason), 500), null, {
        head_sha: remote,
        fix_attempts: run.fix_attempts + 1,
      });
    } else {
      await this.escalate(run, `${reason} (after ${run.fix_attempts} fix attempts)`);
    }
  }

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
    const scope = this.ctx.cfg.blueprint?.stages.get(target)?.scopeStart === undefined ? null : this.stage(target);
    const held = run.fix_credit_scope ?? null;
    const credit = scope === null ? null : held !== null && this.lineage(scope).includes(held) ? held : target;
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

  private async enterWait(run: Run, step: Step, state: string): Promise<void> {
    const asked = step.outcome as Dict;
    const gate = state === "AWAIT_GATE";
    const comment = gate && run.ticket.source !== "question";
    const notify = gate && this.ctx.cfg.notifyEvents.includes(state);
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

  private async startRestored(run: Run, snapshot: string): Promise<void> {
    const record = this.stepRecord(run.state);
    const step = await this.db.createStep(run, record.role, record.model, 1, record.provider);
    if (!step || !(await this.db.claimStep(step.id))) return;
    try {
      const sid = await this.ctx.sandboxes.restore(snapshot, sandboxStart(this.ctx.cfg, run, step));
      if (!(await this.db.updateStep(step.id, { sandbox_id: sid }))) await this.ctx.sandboxes.delete(sid);
    } catch (error) {
      log.warning(
        `run ${run.id}: could not restore snapshot ${snapshot}; the step restores it itself: ${errText(error)}`,
      );
    }
    this.startStep(step.id);
  }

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

  async discardSnapshot(snapshot: string): Promise<void> {
    try {
      await this.ctx.sandboxes.deleteSnapshot(snapshot);
    } catch (error) {
      log.warning(`could not delete snapshot ${snapshot}: ${errText(error)}`);
    }
  }

  async escalate(run: Run, reason: string, fields: RunFields = {}, incident: Array<NewEvent> = []): Promise<void> {
    await this.commentOrNote(run, "escalated", `${run.id}:escalated`, this.ctx.cfg.emit("escalated", run, { reason }));
    await this.killCurrentSandbox(run);
    const resume_state = isWaitState(run.state) ? null : run.state;
    await this.move(run, "ESCALATED", cut(this.ctx.redactor.text(reason), 1000), null, { resume_state, ...fields }, [
      ...this.notice(run, "ESCALATED", reason),
      ...incident,
    ]);
  }

  private incident(run: Run, error: string, tries: number): Array<NewEvent> {
    const incidents = this.ctx.cfg.incidents;
    if (incidents === null) return [];
    const redacted = this.ctx.redactor.text(error);
    const firstLine = redacted.split("\n", 1)[0]!.trim();
    return [
      incidentEvent(`${run.id}:incident:${run.state_seq}`, {
        repository: incidents.repository,
        labels: isIncidentIssue(run.ticket.body) ? [] : incidents.labels,
        state_seq: run.state_seq + 1,
        title: cut(`${this.ctx.cfg.name}: ${run.state} step failed: ${firstLine}`, 200),
        body: this.ctx.redactor.text(this.ctx.cfg.emit("incident", run, { state: run.state, error: redacted, tries })),
        issue_ref: run.issue_ref,
      }),
    ];
  }

  async finish(run: Run, state: string, reason: string, explain: boolean): Promise<void> {
    if (explain)
      await this.commentOrNote(run, "rejected", `${run.id}:rejected`, this.ctx.cfg.emit("rejected", run, { reason }));
    await this.killCurrentSandbox(run);
    await this.move(run, state, cut(this.ctx.redactor.text(reason), 1000));
  }

  async killCurrentSandbox(run: Run): Promise<void> {
    const step = await this.db.currentStep(run);
    if (step && ["running", "pending"].includes(step.status)) {
      if (step.sandbox_id) await this.ctx.sandboxes.delete(step.sandbox_id);
      await this.db.interruptStep(step.id, "run left the state");
    }
  }

  notice(run: Run, event: string, message: string | Array<NoticePart>, key = ""): Array<NewEvent> {
    if (!this.ctx.cfg.notifyEvents.includes(event)) return [];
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

  async comment(run: Pick<Run, "issue_ref">, key: string, body: string): Promise<void> {
    await this.ctx.intake.comment(run.issue_ref, key, this.ctx.redactor.text(body));
  }

  markdown<N extends EventName>(event: N, run: Run, fields: Partial<Run>, data: EventData[N]): string {
    return this.ctx.cfg.emit(event, { ...run, ...fields }, data);
  }
}

function isIncidentIssue(body: string | null | undefined): boolean {
  return /:incident:\d+$/.test(footerKey(body) ?? "");
}
