/**
 * The run state machine (orchestrator/engine.py).
 *
 * RECEIVED -> TRIAGE -> PLAN -> IMPLEMENT -> VERIFY -> OPEN_PR, plus NEEDS_INFO,
 * REJECTED, AWAIT_PLAN_APPROVAL and ESCALATED. One scheduler loop owns every
 * transition; step executions only write their own step row. All state is in Postgres,
 * so a restarted orchestrator resumes each run from its last completed state.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";

import { operatorComment, withOperatorComments, type Ticket } from "./adapters/intake.js";
import { STATE_AGENT } from "./config.js";
import type { Ctx, EngineCtx } from "./ctx.js";
import { now, type Run, type RunFields, type Step } from "./db.js";
import { getLogger } from "./log.js";
import type { EventData, RunEvent } from "./templates.js";

const log = getLogger("factory.engine");

type Dict = Record<string, any>;

export const STEP_STATES: readonly string[] = ["TRIAGE", "PLAN", "IMPLEMENT", "VERIFY", "OPEN_PR"];
export const AGENT_STATES: readonly string[] = ["TRIAGE", "PLAN", "IMPLEMENT", "VERIFY"];
export const WAIT_STATES: readonly string[] = ["NEEDS_INFO", "AWAIT_PLAN_APPROVAL"];
export const TERMINAL: readonly string[] = ["REJECTED", "ESCALATED"];
/** The states each operator action (the dashboard chat) accepts a run in. */
export const ACTION_STATES = {
  answer: ["NEEDS_INFO"],
  approve: ["AWAIT_PLAN_APPROVAL"],
  retry: TERMINAL,
} as const satisfies Record<string, readonly string[]>;
/** An operator action: the names of ACTION_STATES. */
export type RunAction = keyof typeof ACTION_STATES;
/** Every non-terminal state in the order a run goes through them. */
export const PIPELINE: readonly string[] = ["RECEIVED", "TRIAGE", "NEEDS_INFO", "PLAN", "AWAIT_PLAN_APPROVAL", "IMPLEMENT", "VERIFY", "OPEN_PR"];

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
export const DISPATCH_GRACE_MS = 4 * 60 * 1000;
export const MAX_DISPATCHES = 3;
export const TICK_INTERVAL_MS = 5000;
/**
 * A gap between two ticks longer than this means the engine was not running (host suspended
 * or off, factory stopped). Ticks normally run every TICK_INTERVAL_MS; the margin covers slow
 * GitHub polls. State timeouts do not count the gap.
 */
export const DOWNTIME_GAP_S = 120;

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

/**
 * What an operator action did: the run as it is now (the resumed run, or the new run a retry started),
 * and, when the action had words to record, whether they were posted on the issue (false: the action
 * took effect, the post failed). Approve records nothing on the issue.
 */
export interface RunActionOutcome {
  run: Run;
  recorded?: boolean;
}

/** An operator action the engine refuses: why, so a caller can tell a missing run from a wrong state or bad input. */
export class RunActionError extends Error {
  constructor(
    readonly kind: "not_found" | "wrong_state" | "invalid",
    message: string,
  ) {
    super(message);
    this.name = "RunActionError";
  }
}

/** A move was refused because another move came first: the engine acted on a run it had read before. */
export class RunChangedError extends Error {
  constructor(run: Pick<Run, "id" | "state">) {
    super(`run ${run.id} changed since it was read in ${run.state}`);
    this.name = "RunChangedError";
  }
}

/** The first characters of the SHA-256 of `text`: a key part that differs for a different text. */
function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export class Engine<C extends Ctx = Ctx> {
  lastIntake = 0;
  readonly validateTicket: ValidateFunction;
  /** Step executions started by this engine and not yet finished. */
  readonly inflight = new Set<Promise<void>>();

  constructor(readonly ctx: EngineCtx<C>) {
    const schema = JSON.parse(readFileSync(ctx.cfg.schemaPath("ticket.schema.json"), "utf-8"));
    // Like jsonschema.validate: strict off, and "format" is an annotation, not an assertion.
    this.validateTicket = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
  }

  private get db() {
    return this.ctx.db;
  }

  // ---- lifecycle ----

  /** After a restart: steps that were running died with the old process. */
  async recover(): Promise<void> {
    for (const s of await this.db.runningSteps()) {
      await this.db.updateStep(s.id, { status: "interrupted", error: "orchestrator restarted", finished_at: now() });
      log.info(`step ${s.id} interrupted by restart; it will run again`);
    }
    try {
      for (const sb of await this.ctx.sandboxes.list()) {
        if ((sb.metadata || {}).factory === "1") {
          await this.ctx.sandboxes.delete(sb.id);
          log.info(`deleted leftover sandbox ${sb.id}`);
        }
      }
    } catch (e) {
      log.warning(`could not list leftover sandboxes: ${errText(e)}`);
    }
  }

  /** Run a claimed step in the background (engine.py start_step_thread). */
  startStep(stepId: string): void {
    const p = this.ctx
      .execute(this.ctx, stepId)
      .catch((e) => log.exception(`step ${stepId} failed outside its handler`, e))
      .finally(() => this.inflight.delete(p));
    this.inflight.add(p);
  }

  async loop(signal?: AbortSignal): Promise<void> {
    while (!signal?.aborted) {
      try {
        await this.tick();
      } catch (e) {
        log.exception("scheduler tick failed", e);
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
    if (Date.now() / 1000 - this.lastIntake >= this.ctx.cfg.pollIntervalS) {
      this.lastIntake = Date.now() / 1000;
      await this.intake();
    }
    for (const run of await this.db.openRuns()) {
      try {
        await this.advance(run);
      } catch (e) {
        if (e instanceof RunChangedError) log.info(e.message);
        else log.exception(`advancing run ${run.id} failed`, e);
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
    for (const run of await this.db.openRuns()) {
      if (run.state === "OPEN_PR") continue;
      try {
        if (!openRefs.has(run.issue_ref)) {
          const t = await this.ctx.intake.get(run.issue_ref);
          if (t.state === "closed") {
            await this.finish(run, "REJECTED", "issue closed by a person", false);
            continue;
          }
        }
        if (WAIT_STATES.includes(run.state)) await this.checkWaiting(run);
      } catch (e) {
        if (!(e instanceof RunChangedError)) throw e;
        log.info(e.message); // an operator action moved the run meanwhile; the next tick reads it again
      }
    }
  }

  /**
   * A RECEIVED run for the ticket, with its work order. `after` is the issue's latest run as the
   * caller saw it; null when another run for the issue came first.
   */
  private async startRun(t: Ticket, automation: string, after: string | null): Promise<Run | null> {
    if (!(this.validateTicket(t) as boolean)) {
      throw new Error(`ticket ${t.ref} does not match ticket.schema.json: ${JSON.stringify(this.validateTicket.errors)}`);
    }
    const d = now().toISOString();
    const runId = `run-${d.slice(0, 4)}${d.slice(5, 7)}${d.slice(8, 10)}-${randomBytes(3).toString("hex")}`;
    const run = await this.db.createRun(runId, t, this.ctx.cfg.version, automation, after);
    if (run) {
      log.info(`new run ${runId} for ${t.ref}`);
      await this.ensureWorkOrder(run);
    }
    return run;
  }

  async checkWaiting(run: Run): Promise<void> {
    const t: Ticket = await this.ctx.intake.get(run.issue_ref);
    const since = run.waiting_since ? run.waiting_since.toISOString() : "";
    const human = t.comments.filter((c) => !c.from_factory && c.created_at > since.slice(0, 19));
    if (run.state === "NEEDS_INFO" && human.length > 0) {
      await this.resumeTriage(run, t, "the author answered");
    } else if (run.state === "AWAIT_PLAN_APPROVAL" && human.some((c) => c.body.includes("/factory approve"))) {
      await this.move(run, "IMPLEMENT", "plan approved", 1);
    }
  }

  /** NEEDS_INFO -> TRIAGE: the ticket now holds the answer (and the operator's earlier comments). */
  private async resumeTriage(run: Run, ticket: Ticket, reason: string): Promise<void> {
    await this.db.updateRun(run.id, { ticket: withOperatorComments(ticket, run.ticket) as unknown as Dict });
    await this.move(run, "TRIAGE", reason);
  }

  // ---- operator actions (the dashboard chat) ----

  private async loadRun(runId: string): Promise<Run> {
    const run = await this.db.getRun(runId);
    if (!run) throw new RunActionError("not_found", `no run ${runId}`);
    return run;
  }

  /** The run, if it is in a state `action` accepts (ACTION_STATES); otherwise a RunActionError. */
  private async loadRunInState(runId: string, action: RunAction): Promise<Run> {
    const states: readonly string[] = ACTION_STATES[action];
    const run = await this.loadRun(runId);
    if (!states.includes(run.state)) {
      throw new RunActionError("wrong_state", `cannot ${action} run ${runId}: it is in ${run.state}, not ${states.join(" or ")}`);
    }
    return run;
  }

  /** `move` for an operator action: a run that another move changed first refuses the action. */
  private async moveForOperator(run: Run, action: RunAction, state: string, reason: string, attempt: number | null, fields: RunFields = {}): Promise<Run> {
    try {
      await this.move(run, state, reason, attempt, fields);
    } catch (e) {
      if (e instanceof RunChangedError) throw new RunActionError("wrong_state", `cannot ${action} run ${run.id}: it changed state while the action ran`);
      throw e;
    }
    return this.loadRun(run.id);
  }

  /**
   * The operator's text goes on the issue as the factory's own comment, the record GitHub keeps.
   * The run has already taken the text (in its ticket) and moved on, so a failed post is logged, not
   * raised: it is reported to the caller (false), who tells the operator.
   */
  private async postRecord<N extends "operator-answer" | "operator-retry">(run: Run, key: string, event: N, data: EventData[N]): Promise<boolean> {
    try {
      await this.comment(run, key, this.ctx.cfg.emit(event, run, data));
      return true;
    } catch (e) {
      log.warning(`could not post ${key} on ${run.issue_ref}: ${errText(e)}`);
      return false;
    }
  }

  /**
   * Answer the questions of a NEEDS_INFO run. The answer goes into the run's ticket as the operator's
   * comment, so the next triage step reads it as a person's words whatever GitHub lists. Then the
   * factory posts it on the issue as its own comment (the NEEDS_INFO check ignores those, so the
   * engine resumes the run itself).
   */
  async answerRun(runId: string, answer: string): Promise<RunActionOutcome> {
    const run = await this.loadRunInState(runId, "answer");
    if (answer.trim() === "") throw new RunActionError("invalid", "the answer is empty");
    // The operator may paste a secret: what the run stores, and the key an effects row keeps, are of the redacted text.
    const text = this.ctx.redactor.text(answer);
    const key = `${run.id}:answer:${run.state_seq}:${digest(text)}`;
    const comments = [...(run.ticket.comments ?? []), operatorComment(key, text, now())];
    const resumed = await this.moveForOperator(run, "answer", "TRIAGE", "the operator answered", null, { ticket: { ...run.ticket, comments } as Dict });
    return { run: resumed, recorded: await this.postRecord(run, key, "operator-answer", { answer: text }) };
  }

  /**
   * Retry an ESCALATED or REJECTED run, as unassigning and assigning the factory again does: the
   * issue must still match the automation trigger, and a new run starts for it. The old run stays
   * as it ended. A note goes into the new run's ticket as the operator's comment, and on the issue.
   */
  async retryRun(runId: string, note?: string): Promise<RunActionOutcome> {
    const run = await this.loadRunInState(runId, "retry");
    const match = (await this.ctx.intake.poll()).find(([, t]) => t.ref === run.issue_ref);
    if (!match) {
      throw new RunActionError(
        "wrong_state",
        `cannot retry run ${runId}: ${run.issue_ref} no longer matches the automation trigger (it must be open, carry the label and be assigned to the factory)`,
      );
    }
    const [automation, polled] = match;
    const text = note?.trim() ? this.ctx.redactor.text(note) : null;
    const key = `${run.id}:retry:${digest(text ?? "")}`;
    const ticket = text ? { ...polled, comments: [...polled.comments, operatorComment(key, text, now())] } : polled;
    const fresh = await this.startRun(ticket, automation, run.id);
    if (!fresh) throw new RunActionError("wrong_state", `cannot retry run ${runId}: a newer run exists for ${run.issue_ref}`);
    return { run: fresh, ...(text ? { recorded: await this.postRecord(run, key, "operator-retry", { note: text }) } : {}) };
  }

  /** Approve the plan of an AWAIT_PLAN_APPROVAL run: the same move as a `/factory approve` comment. */
  async approveRun(runId: string): Promise<RunActionOutcome> {
    const run = await this.loadRunInState(runId, "approve");
    return { run: await this.moveForOperator(run, "approve", "IMPLEMENT", "plan approved by the operator", 1) };
  }

  // ---- transitions ----

  /**
   * The only way a run changes state: one transaction that also writes run_states. It applies only
   * if the run is still as `run` was read; otherwise it throws RunChangedError and changes nothing.
   */
  async move(run: Run, state: string, reason: string, attempt: number | null = null, fields: RunFields = {}): Promise<void> {
    if (!(await this.db.transition(run.id, state, reason, attempt, fields, run.state_seq))) throw new RunChangedError(run);
    log.info(`run ${run.id}: ${run.state} -> ${state} (${reason})`);
    await this.mirrorComment(run, `${run.state} → ${state}: ${reason}`);
  }

  /** Seconds the factory has been running since the run entered its state: wall time minus downtime. */
  async runningAgeS(run: Run): Promise<number> {
    const at = now();
    const wallS = (at.getTime() - run.state_entered_at.getTime()) / 1000;
    if (wallS <= this.ctx.cfg.timeoutS(run.state)) return wallS; // within the limit either way: skip the query
    return wallS - (await this.db.downtimeS(run.state_entered_at, at));
  }

  async activeRuns(): Promise<number> {
    return (await this.db.openRuns()).filter((r) => AGENT_STATES.includes(r.state)).length;
  }

  async advance(run: Run): Promise<void> {
    const state = run.state;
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
        step = await this.db.createStep(run, agent[1], this.ctx.cfg.agentForState(run.state).model, 1);
      } else {
        step = await this.db.createStep(run, null, null, 1);
      }
    }
    const st = step.status;
    if (st === "pending") {
      await this.dispatch(run, step);
    } else if (st === "dispatched") {
      if (now().getTime() - step.dispatched_at!.getTime() > DISPATCH_GRACE_MS) {
        if (step.dispatches < MAX_DISPATCHES) {
          log.warning(`step ${step.id} not started by SuperPlane; dispatching again`);
          await this.dispatch(run, step);
        } else {
          await this.db.updateStep(step.id, {
            status: "failed",
            finished_at: now(),
            error: `SuperPlane did not start the step after ${MAX_DISPATCHES} dispatches`,
          });
        }
      }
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
    const fresh = await this.db.createStep(run, step.role, step.model, step.try + 1);
    log.info(`run ${run.id}: ${run.state} step retry ${fresh.id} (${count ? "counted" : "after interruption"})`);
    await this.dispatch(run, fresh);
  }

  /** Every step runs through SuperPlane: the state's line starts it by calling back (api). */
  async dispatch(run: Run, step: Pick<Step, "id">): Promise<void> {
    const wo = await this.ensureWorkOrder(run);
    if (!wo) return;
    try {
      await this.ctx.superplane.dispatch(wo, run.state);
    } catch (e) {
      log.warning(`dispatch of ${step.id} to SuperPlane failed: ${errText(e)}`);
      return;
    }
    await this.db.q(
      "UPDATE steps SET status = CASE WHEN status = 'pending' THEN 'dispatched' ELSE status END, " +
        "dispatched_at = now(), dispatches = dispatches + 1 WHERE id = $1",
      step.id,
    );
  }

  /** SuperPlane calls back here (api) when the line's app starts the step. */
  async startFromSuperplane(workOrderId: string, state: string): Promise<[number, Dict]> {
    const run = await this.db.runForWorkOrder(workOrderId);
    if (!run) return [404, { error: "unknown work order" }];
    const step = await this.db.currentStep(run);
    if (!step || run.state !== state) return [409, { error: `run is in ${run.state}, not ${state}` }];
    if (await this.db.claimStep(step.id)) {
      this.startStep(step.id);
      return [202, { step_id: step.id, status: "running" }];
    }
    return [202, { step_id: step.id, status: step.status }];
  }

  async stepStatus(workOrderId: string, state: string): Promise<[number, Dict]> {
    const run = await this.db.runForWorkOrder(workOrderId);
    if (!run) return [404, { error: "unknown work order" }];
    const steps = (await this.db.stepsForRun(run.id)).filter((s) => s.state === state);
    if (steps.length === 0) return [202, { status: "none" }];
    const s = steps[steps.length - 1]!;
    const done =
      ["succeeded", "failed", "interrupted"].includes(s.status) &&
      !(s.status === "interrupted" && run.state === state && s.state_seq === run.state_seq);
    const body = { step_id: s.id, status: s.status, run_state: run.state };
    return [done ? 200 : 202, body];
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
        const body = this.ctx.cfg.emit("needs-info", run, { questions: out.questions as string[] });
        await this.comment(run, `${run.id}:needs_info:${run.state_seq}`, body);
        await this.notify(run, "NEEDS_INFO", `needs information: ${out.questions[0]}`, String(run.state_seq));
        await this.move(run, "NEEDS_INFO", out.summary, null, { waiting_since: now() });
      } else {
        await this.finish(run, "REJECTED", out.reason, true);
      }
    } else if (s === "PLAN") {
      await this.db.updateRun(run.id, { plan: out });
      await this.mirrorArtifact(run, "Plan", this.markdown("plan", run, { plan: out }, {}));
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
      await this.mirrorArtifact(run, `Verdict (${out.verdict})`, this.markdown("verdict", run, { verdict: out }, {}));
      if (out.verdict === "pass") {
        await this.move(run, "OPEN_PR", `verifier passed ${cut(out.commit_sha, 12)}`);
      } else {
        await this.fixOrEscalate(
          run,
          { source: "verifier", verdict: out },
          `verifier failed (tamper_check ${py(out.tamper_check)}): ${py(out.summary)}`,
        );
      }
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
    await this.move(run, "ESCALATED", cut(reason, 1000));
    await this.closeWorkOrder(run, "failed");
  }

  /** End the run. With `explain`, post the reason on the issue; the issue stays open for the maintainer. */
  async finish(run: Run, state: string, reason: string, explain: boolean): Promise<void> {
    if (explain) await this.comment(run, `${run.id}:rejected`, this.ctx.cfg.emit("rejected", run, { reason }));
    await this.killCurrentSandbox(run);
    await this.move(run, state, cut(reason, 1000));
    await this.closeWorkOrder(run, "rejected");
  }

  async killCurrentSandbox(run: Run): Promise<void> {
    const step = await this.db.currentStep(run);
    if (step && ["running", "dispatched", "pending"].includes(step.status)) {
      if (step.sandbox_id) await this.ctx.sandboxes.delete(step.sandbox_id);
      await this.db.updateStep(step.id, { status: "interrupted", error: "run left the state", finished_at: now() });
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
    } catch (e) {
      // A failed notice must not block the run.
      log.warning(`notification ${event} for ${run.id} failed: ${errText(e)}`);
    }
  }

  async ensureWorkOrder(run: Run): Promise<string | null> {
    if (run.work_order_id) return run.work_order_id;
    let wo: string;
    try {
      const t = run.ticket;
      wo = await this.ctx.superplane.createWorkOrder(
        cut(`${t.ref}: ${t.title}`, 200),
        cut(this.markdown("work-order", run, {}, {}), 8000),
      );
    } catch (e) {
      log.warning(`could not create SuperPlane work order for ${run.id}: ${errText(e)}`);
      return null;
    }
    await this.db.updateRun(run.id, { work_order_id: wo });
    run.work_order_id = wo;
    return wo;
  }

  /** Post on the issue once per key. Agent text is redacted before it leaves the factory. */
  async comment(run: Pick<Run, "issue_ref">, key: string, body: string): Promise<void> {
    await this.ctx.intake.comment(run.issue_ref, key, this.ctx.redactor.text(body));
  }

  async mirrorComment(run: Run, body: string): Promise<void> {
    if (run.work_order_id) {
      try {
        await this.ctx.superplane.comment(run.work_order_id, this.ctx.redactor.text(body));
      } catch (e) {
        log.debug(`SuperPlane comment failed: ${errText(e)}`);
      }
    }
  }

  /** Emit `event` for this run, with the fields the step just produced (they are not on `run` yet). */
  markdown<N extends RunEvent>(event: N, run: Run, fields: Partial<Run>, data: EventData[N]): string {
    return this.ctx.cfg.emit(event, { ...run, ...fields }, data);
  }

  async mirrorArtifact(run: Run, title: string, body: string): Promise<void> {
    if (run.work_order_id) {
      try {
        await this.ctx.superplane.artifact(run.work_order_id, "markdown", { title, body: this.ctx.redactor.text(body) });
      } catch (e) {
        log.debug(`SuperPlane artifact failed: ${errText(e)}`);
      }
    }
  }

  async closeWorkOrder(run: Run, result: string): Promise<void> {
    if (run.work_order_id) {
      try {
        await this.ctx.superplane.close(run.work_order_id, result);
      } catch (e) {
        log.debug(`SuperPlane close failed: ${errText(e)}`);
      }
    }
  }
}
