/**
 * Operator actions on runs: the dashboard UI and Foreman proposals call these through RunActions.
 * Each action validates the run's state (and optional stateSeq), applies the state move through
 * the owning Engine, and tears down any active sandbox or posts an idempotent record when required.
 */
import { createHash } from "node:crypto";
import type { NewRunRequest, RunWorkspace } from "@factory/api";
import {
  ACTION_STATES,
  isPermanentTerminalState,
  isResumableState,
  isWaitState,
  QUEUED_STATE,
  RESUMABLE_STATES,
} from "@factory/api/run-states";
import type { RunAction } from "@factory/api/run-states";

import { operatorComment } from "./adapters/intake.js";
import type { Ticket } from "./adapters/intake.js";
import { GRADE_STATE } from "./blueprint.js";
import type { Ctx, EngineCtx } from "./ctx.js";
import { now } from "./db.js";
import type { Run, RunFields, RunState } from "./db.js";
import { GitError, PolicyError } from "./gitops.js";
import { getLogger } from "./log.js";
import type { EventData } from "./templates.js";
import { isRewindable, isStepState, isStoppable, isUnreadableOpenRun, RunChangedError } from "./engine.js";
import type { Engine } from "./engine.js";
import { spentSnapshot, waitReplyReason } from "./waits.js";

const log = getLogger("factory.engine");

/**
 * What an operator action did: the run as it is now (the resumed run, or the new run a retry started),
 * and, when the action had words to record, whether they were posted on the issue (false: the action
 * took effect, the post failed).
 */
export interface RunActionOutcome {
  run: Run;
  recorded?: boolean;
}

/** An operator action the engine refuses: why, so a caller can tell a missing run from a wrong state or bad input. */
export class RunActionError extends Error {
  constructor(
    readonly kind: "not_found" | "wrong_state" | "invalid" | "revert_failed" | "waiting",
    message: string,
  ) {
    super(message);
    this.name = "RunActionError";
  }
}

function assertRunCanStartAgain(source: unknown): void {
  if (source === "question") throw new RunActionError("invalid", "Submit a new question to start another run.");
}

/** The operator actions an engine offers (the dashboard and Foreman proposals call them). */
export interface OperatorRunActions {
  answerRun(runId: string, answer: string, stateSeq: number): Promise<RunActionOutcome>;
  /** A free-text reply that resumes the Stage waiting at a Gate. */
  replyRun(runId: string, stateSeq: number, reply: string): Promise<RunActionOutcome>;
  retryRun(runId: string, note?: string): Promise<RunActionOutcome>;
  stopRun(runId: string, stateSeq?: number): Promise<RunActionOutcome>;
  continueRun(runId: string, stateSeq?: number): Promise<RunActionOutcome>;
  cancelRun(runId: string, stateSeq?: number): Promise<RunActionOutcome>;
  /** `workspace` says where the new run starts; without it the factory's `runs.new.workspace` does. */
  restartRun(
    runId: string,
    stateSeq?: number,
    workspace?: RunWorkspace,
    approvalId?: string,
  ): Promise<RunActionOutcome>;
  rewindRun(runId: string, step: string, stateSeq?: number, revert?: boolean): Promise<RunActionOutcome>;
  rerunRun(runId: string, step: string, stateSeq?: number, revert?: boolean): Promise<RunActionOutcome>;
}

/** The actions of one engine: the operator's, and the Continue the engine takes itself when an incident's fix is deployed. */
export interface EngineRunActions extends OperatorRunActions {
  /** Continue as an operator would, at `stateSeq`, with `reason` on the move. */
  continueFixed(runId: string, stateSeq: number, reason: string): Promise<RunActionOutcome>;
}

export interface RunActions extends OperatorRunActions {
  createOperatorRun(factory: string, author: string, request: NewRunRequest): Promise<RunActionOutcome>;
  sendFollowUp(runId: string, author: string, text: string): Promise<RunActionOutcome>;
  decideFollowUp(runId: string, id: string, approve: boolean): Promise<RunActionOutcome>;
}

/** The narrow engine surface operator actions need so state moves stay owned by Engine. */
export interface EngineActionHost<C extends Ctx = Ctx> {
  readonly ctx: EngineCtx<C>;
  configForRun(run: Pick<Run, "id" | "definition_sha">): C["cfg"];
  move(run: Run, state: string, reason: string, attempt?: number | null, fields?: RunFields): Promise<void>;
  announce(run: Run, state: string, reason: string | null): Promise<void>;
  startRun(
    t: Ticket,
    automation: string | null,
    afterRunId?: string,
    workspace?: RunWorkspace,
    approvalId?: string,
  ): Promise<Run | null>;
  assertTicket(t: Ticket): void;
  newRunId(): string;
  killCurrentSandbox(run: Run): Promise<void>;
  comment(run: Pick<Run, "issue_ref">, key: string, body: string): Promise<void>;
  syncOperatorAction(run: Run, action: string, text?: string): Promise<void>;
  /** End a mid-Stage wait with the person's redacted reply: the asking Stage resumes from the wait's snapshot (engine.ts resumeWait). */
  resumeWait(run: Run, reply: string, reason: string): Promise<void>;
  enterStage(run: Run, id: string, reason: string): Promise<void>;
  /** Delete a wait snapshot that nothing resumes from any more, once its move has committed (engine.ts discardSnapshot). */
  discardSnapshot(snapshot: string): Promise<void>;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * The fields a move into `state` sets for the wait it starts: every wait state (fixed wait or blueprint gate)
 * starts waiting now, so only replies made after it count. Any other state starts no wait.
 */
function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** The refusal an operator action gets when another move or Revert came first while the action ran. */
function changedWhileActing(action: string, run: Pick<Run, "id">): RunActionError {
  return new RunActionError("wrong_state", `cannot ${action} run ${run.id}: it changed state while the action ran`);
}

/** Refuses the action (409) when the caller names a `stateSeq` the run has already moved past. */
function assertStateSeq(
  run: Pick<Run, "id" | "state_seq">,
  action: string,
  stateSeq: number | undefined,
  detail = "it changed state since you saw it; refresh and try again",
): void {
  if (stateSeq !== undefined && run.state_seq !== stateSeq) {
    throw new RunActionError("wrong_state", `cannot ${action} run ${run.id}: ${detail}`);
  }
}

/**
 * The operator actions of every factory's engine: each goes to the engine of the run's factory, which
 * alone may move it. A run of no loaded factory is refused as missing.
 */
export function routeRunActions<C extends Ctx>(engines: ReadonlyArray<Engine<C>>): RunActions {
  // Read live: `engines` grows when a factory starts while the process runs.
  async function engineOf(runId: string): Promise<Engine<C>> {
    const run = engines[0] && (await engines[0].ctx.db.getRun(runId));
    const engine = run && engines.find((e) => e.ctx.cfg.name === run.factory);
    if (!engine) throw new RunActionError("not_found", `no run ${runId}`);
    return engine;
  }
  return {
    createOperatorRun: async (factory, author, request) => {
      const engine = engines.find((candidate) => candidate.ctx.cfg.name === factory);
      if (!engine) throw new RunActionError("not_found", `no such factory ${factory}`);
      return engine.createOperatorRun(author, request);
    },
    sendFollowUp: async (runId, author, text) => (await engineOf(runId)).sendFollowUp(runId, author, text),
    decideFollowUp: async (runId, id, approve) => (await engineOf(runId)).decideFollowUp(runId, id, approve),
    answerRun: async (runId, answer, stateSeq) => (await engineOf(runId)).answerRun(runId, answer, stateSeq),
    replyRun: async (runId, stateSeq, reply) => (await engineOf(runId)).replyRun(runId, stateSeq, reply),
    retryRun: async (runId, note) => (await engineOf(runId)).retryRun(runId, note),
    stopRun: async (runId, stateSeq) => (await engineOf(runId)).stopRun(runId, stateSeq),
    continueRun: async (runId, stateSeq) => (await engineOf(runId)).continueRun(runId, stateSeq),
    cancelRun: async (runId, stateSeq) => (await engineOf(runId)).cancelRun(runId, stateSeq),
    restartRun: async (runId, stateSeq, workspace) => (await engineOf(runId)).restartRun(runId, stateSeq, workspace),
    rewindRun: async (runId, step, stateSeq, revert) =>
      (await engineOf(runId)).rewindRun(runId, step, stateSeq, revert),
    rerunRun: async (runId, step, stateSeq, revert) => (await engineOf(runId)).rerunRun(runId, step, stateSeq, revert),
  };
}

/** Build the operator action implementations bound to one factory Engine. */
export function createRunActions<C extends Ctx>(host: EngineActionHost<C>): EngineRunActions {
  const { ctx } = host;
  const db = ctx.db;

  /** One of this factory's runs: another factory's run is another engine's to act on. */
  async function fetchRun(runId: string): Promise<Run> {
    const run = await db.getRun(runId);
    if (!run || run.factory !== ctx.cfg.name) throw new RunActionError("not_found", `no run ${runId}`);
    return run;
  }

  /** A run an action may change: one stored without a definition format is read only. */
  async function loadRun(runId: string): Promise<Run> {
    const run = await fetchRun(runId);
    if (run.definition_format === null) {
      throw new RunActionError("wrong_state", `run ${run.id} is read only`);
    }
    return run;
  }

  function assertRunInState(run: Run, action: RunAction): void {
    const states = ACTION_STATES[action];
    if (!states.includes(run.state)) {
      throw new RunActionError(
        "wrong_state",
        `cannot ${action} run ${run.id}: it is in ${run.state}, not ${states.join(" or ")}`,
      );
    }
  }

  async function loadRunInState(runId: string, action: RunAction): Promise<Run> {
    const run = await loadRun(runId);
    assertRunInState(run, action);
    return run;
  }

  /** `move` for an operator action: a run that another move changed first refuses the action. */
  async function moveForOperator(
    run: Run,
    action: string,
    state: string,
    reason: string,
    attempt: number | null,
    fields: RunFields = {},
  ): Promise<Run> {
    try {
      await host.move(run, state, reason, attempt, fields);
    } catch (error) {
      if (error instanceof RunChangedError) throw changedWhileActing(action, run);
      throw error;
    }
    return fetchRun(run.id);
  }

  /**
   * The operator's text goes on the issue as the factory's own comment, the record GitHub keeps.
   * The run has already taken the text (in its ticket) and moved on, so a failed post is logged, not
   * raised: it is reported to the caller (false), who tells the operator.
   */
  async function postRecord<N extends "operator-retry">(
    run: Run,
    key: string,
    event: N,
    data: EventData[N],
  ): Promise<boolean> {
    try {
      await host.comment(run, key, host.configForRun(run).emit(event, run, data));
      return true;
    } catch (error) {
      log.warning(`could not post ${key} on ${run.issue_ref}: ${errText(error)}`);
      return false;
    }
  }

  /**
   * The run and the step an operator rewinds or reruns to: the step must be one the run reached (its history
   * holds it), the run must be in a state isRewindable names (OPEN_PR not done), and stateSeq, when given,
   * must still be the run's.
   */
  async function loadReachedStep(
    runId: string,
    step: string,
    stateSeq: number | undefined,
    action: "rewind" | "rerun",
  ): Promise<{ run: Run; states: Array<RunState>; target: string }> {
    const run = await loadRun(runId);
    const runConfig = host.configForRun(run);
    if (!isStepState(runConfig, step) || runConfig.blueprint?.stages.get(step)?.scopeStart) {
      throw new RunActionError("invalid", `cannot ${action} run ${runId} to ${step}: it is not a step`);
    }
    if (!isRewindable(runConfig, run.state)) {
      throw new RunActionError("wrong_state", `cannot ${action} run ${runId}: it is in ${run.state}`);
    }
    assertStateSeq(run, action, stateSeq);
    const states = await db.states(runId);
    const reached = states.some((s) => s.state === step);
    if (!reached) {
      throw new RunActionError("invalid", `cannot ${action} run ${runId} to ${step}: it never reached ${step}`);
    }
    return { run, states, target: step };
  }

  /** Continue: move a resumable run back to its recorded resume target, fenced at `stateSeq` when given. */
  async function resume(runId: string, stateSeq: number | undefined, reason: string): Promise<RunActionOutcome> {
    const run = await loadRun(runId);
    const runConfig = host.configForRun(run);
    if (!isResumableState(run.state)) {
      throw new RunActionError(
        "wrong_state",
        `cannot continue run ${runId}: it is in ${run.state}, not ${RESUMABLE_STATES.join(" or ")}`,
      );
    }
    assertStateSeq(run, "continue", stateSeq);
    if (!run.resume_state) {
      throw new RunActionError("wrong_state", `cannot continue run ${runId}: no resume state recorded`);
    }
    if (
      run.resume_state !== QUEUED_STATE &&
      !isStepState(runConfig, run.resume_state) &&
      !isWaitState(run.resume_state)
    ) {
      throw new RunActionError(
        "wrong_state",
        `cannot continue run ${runId}: ${run.resume_state} is no longer available`,
      );
    }
    const resumed = await moveForOperator(run, "continue", await gradedBeforePr(run, run.resume_state), reason, null, {
      resume_state: null,
    });
    return { run: resumed };
  }

  /**
   * The state an operator's Continue or Rerun moves `run` into. A move out of OPEN_PR drops the grades: a run that returns to
   * OPEN_PR with unaided attachments ungraded would open its PR without the lapses and schedule none of the stakes, so it
   * goes through GRADE again.
   */
  async function gradedBeforePr(run: Run, target: string): Promise<string> {
    if (target !== "OPEN_PR") return target;
    const ungraded = (await db.attachmentsForRun(run.id)).some((a) => a.kind === "unaided" && a.grade === null);
    return ungraded ? GRADE_STATE : target;
  }

  /**
   * The move of an operator's rewind or rerun. With `revert` and a branch, the push broker resets the factory/
   * branch to the step's baseline, pushes, and makes the move; the pushed sha becomes head_sha. Without a branch
   * there is nothing to reset: the sandbox stops, then the move is made. A refused target or push is reported
   * and the run does not move.
   */
  async function operatorMove(
    run: Run,
    states: Array<RunState>,
    action: string,
    step: string,
    revert: boolean,
    move: { state: string; reason: string; fields: RunFields },
  ): Promise<Run> {
    const runConfig = host.configForRun(run);
    const fields: RunFields = {
      ...(run.feedback?.source === "wait" || run.feedback?.scopeEntry === true ? { feedback: null } : {}),
      ...move.fields,
      ...(runConfig.blueprint
        ? { rework_counts: {}, rework_start_seq: run.state_seq + 1, scope_handoff: null, fix_credit_scope: null }
        : {}),
    };
    if (revert && run.branch) {
      let moved: boolean;
      try {
        moved = await ctx.pushBroker.revert(run, {
          step,
          states,
          move: { ...move, fields },
          beforePush: async () => {
            await host.killCurrentSandbox(run);
          },
        });
      } catch (error) {
        if (error instanceof PolicyError) throw new RunActionError("invalid", error.message);
        if (error instanceof GitError)
          throw new RunActionError("revert_failed", `could not reset the branch on GitHub: ${error.message}`);
        throw error;
      }
      if (!moved) throw changedWhileActing(action, run);
      // The Revert's move committed in the push broker's transaction: the snapshot it spends is deleted here, once.
      const spent = spentSnapshot(run, move.state, fields);
      if (spent) await host.discardSnapshot(spent);
      await host.announce(run, move.state, move.reason);
      return loadRun(run.id);
    }
    // A revert with no branch has nothing to reset, but it still stops the sandbox before the move, as before.
    if (revert) await host.killCurrentSandbox(run);
    const moved = await moveForOperator(run, action, move.state, move.reason, null, fields);
    if (!revert) await host.killCurrentSandbox(run);
    return moved;
  }

  async function replyToWait(
    run: Run,
    action: "answer" | "reply",
    text: string,
    reason: string,
  ): Promise<RunActionOutcome> {
    try {
      await host.resumeWait(run, text, reason);
    } catch (error) {
      if (error instanceof RunChangedError) throw changedWhileActing(action, run);
      throw error;
    }
    const resumed = await loadRun(run.id);
    await host.syncOperatorAction(resumed, action, text);
    return { run: resumed };
  }

  return {
    async answerRun(runId, answer, stateSeq) {
      const run = await loadRunInState(runId, "answer");
      assertStateSeq(run, "answer", stateSeq);
      if (answer.trim() === "") throw new RunActionError("invalid", "the answer is empty");
      // The operator may paste a secret: what the run stores, and the key it derives, are of the redacted text.
      const text = ctx.redactor.text(answer);
      return replyToWait(run, "answer", text, waitReplyReason("answered", text));
    },

    async retryRun(runId, note) {
      const run = await loadRun(runId);
      assertRunCanStartAgain(run.ticket.source);
      assertRunInState(run, "retry");
      const match = (await ctx.intake.poll()).find(([, t]) => t.ref === run.issue_ref);
      if (!match) {
        throw new RunActionError(
          "wrong_state",
          `cannot retry run ${runId}: ${run.issue_ref} no longer matches the automation trigger (it must be open, carry the label and be assigned to the factory)`,
        );
      }
      const [automation, polled] = match;
      const text = note?.trim() ? ctx.redactor.text(note) : null;
      const key = `${run.id}:retry:${digest(text ?? "")}`;
      const ticket = text ? { ...polled, comments: [...polled.comments, operatorComment(key, text, now())] } : polled;
      const fresh = await host.startRun(ticket, automation, run.id);
      if (!fresh)
        throw new RunActionError("wrong_state", `cannot retry run ${runId}: a newer run exists for ${run.issue_ref}`);
      await host.syncOperatorAction(run, "retry", text ?? undefined);
      return {
        run: fresh,
        ...(text ? { recorded: await postRecord(run, key, "operator-retry", { note: text }) } : {}),
      };
    },

    async replyRun(runId, stateSeq, reply) {
      const run = await loadRunInState(runId, "reply");
      assertStateSeq(run, "reply", stateSeq);
      if (reply.trim() === "") throw new RunActionError("invalid", "the reply is empty");
      const text = ctx.redactor.text(reply);
      return replyToWait(run, "reply", text, waitReplyReason("replied", text));
    },

    async stopRun(runId, stateSeq) {
      const run = await loadRun(runId);
      if (!isStoppable(host.configForRun(run), run.state)) {
        throw new RunActionError("wrong_state", `cannot stop run ${runId}: it is in ${run.state}`);
      }
      assertStateSeq(run, "stop", stateSeq);
      const stopped = await moveForOperator(run, "stop", "STOPPED", "stopped by operator", null, {
        resume_state: run.state,
      });
      await host.killCurrentSandbox(run);
      return { run: stopped };
    },

    continueRun: (runId, stateSeq) => resume(runId, stateSeq, "resumed by operator"),

    continueFixed: (runId, stateSeq, reason) => resume(runId, stateSeq, reason),

    async cancelRun(runId, stateSeq) {
      // The one action on an unfinished run stored without a definition format: the operator's way to clear it.
      const run = await fetchRun(runId);
      if (run.definition_format === null && !isUnreadableOpenRun(run))
        throw new RunActionError("wrong_state", `run ${run.id} is read only`);
      if (isPermanentTerminalState(run.state)) {
        throw new RunActionError("wrong_state", `cannot cancel run ${runId}: it is already ${run.state}`);
      }
      assertStateSeq(run, "cancel", stateSeq);
      // The factory never finishes a Revert on such a run, and a pending one fences every move: cancelling drops it.
      if (run.definition_format === null && run.revert_pending)
        await db.releaseRevert(run.id, run.revert_pending.token);
      const cancelled = await moveForOperator(run, "cancel", "CANCELLED", "cancelled by operator", null, {
        resume_state: null,
      });
      await host.killCurrentSandbox(run);
      return { run: cancelled };
    },

    async restartRun(runId, stateSeq, workspace, approvalId) {
      const run = await loadRun(runId);
      assertRunCanStartAgain(run.ticket.source);
      assertStateSeq(run, "restart", stateSeq);
      const ticket = run.ticket as Ticket;
      const automation = run.automation;
      host.assertTicket(ticket);
      let fresh: Run | null;
      if (isPermanentTerminalState(run.state)) {
        fresh = await host.startRun(ticket, automation, run.id, workspace, approvalId);
        if (!fresh)
          throw new RunActionError("wrong_state", `cannot restart run ${runId}: a newer run for ${ticket.ref} exists`);
      } else {
        const replaceFields = {
          resume_state: null,
          wait_snapshot_id: null,
          fix_credit_scope: null,
          ...(run.feedback?.source === "wait" ? { feedback: null } : {}),
        };
        fresh = await db.replaceRun(run.id, run.state_seq, "cancelled by operator (restarted)", replaceFields, {
          runId: host.newRunId(),
          factory: ctx.cfg.name,
          ticket,
          version: ctx.cfg.version,
          automation,
          branch: (workspace ?? ctx.cfg.newRunWorkspace) === "current-checkout" ? run.branch : null,
          definitionSha: ctx.cfg.githubFolder?.sha ?? null,
        });
        if (!fresh)
          throw new RunActionError("wrong_state", `cannot restart run ${runId}: it changed state while the action ran`);
        // The old run is CANCELLED and its wait snapshot went with it: the snapshot is deleted once, after the commit.
        const spent = spentSnapshot(run, "CANCELLED", replaceFields);
        if (spent) await host.discardSnapshot(spent);
        await host.killCurrentSandbox(run);
      }
      if (!ctx.cfg.startTransitions(fresh.automation)) {
        try {
          await host.enterStage(fresh, ctx.cfg.entryStage(run.automation), "restarted by operator");
        } catch (error) {
          // The scheduler may already have moved the fresh run out of RECEIVED.
          if (!(error instanceof RunChangedError)) throw error;
        }
      }
      return { run: await loadRun(fresh.id) };
    },

    async rewindRun(runId, step, stateSeq, revert = false) {
      const { run, states, target } = await loadReachedStep(runId, step, stateSeq, "rewind");
      const rewound = await operatorMove(run, states, "rewind", target, revert, {
        state: "STOPPED",
        reason: `rewound to ${step} by operator`,
        fields: { resume_state: target, fix_attempts: 0, wait_snapshot_id: null },
      });
      return { run: rewound };
    },

    async rerunRun(runId, step, stateSeq, revert = false) {
      const { run, states, target } = await loadReachedStep(runId, step, stateSeq, "rerun");
      const rerun = await operatorMove(run, states, "rerun", target, revert, {
        state: await gradedBeforePr(run, target),
        reason: `rerun from ${step} by operator`,
        fields: { resume_state: null, fix_attempts: 0, wait_snapshot_id: null },
      });
      return { run: rerun };
    },
  };
}
