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
  RESUMABLE_STATES,
} from "@factory/api/run-states";
import type { RunAction } from "@factory/api/run-states";

import { operatorComment } from "./adapters/intake.js";
import type { Ticket } from "./adapters/intake.js";
import type { Ctx, EngineCtx } from "./ctx.js";
import { now } from "./db.js";
import type { Run, RunFields, RunState } from "./db.js";
import { GitError, PolicyError } from "./gitops.js";
import { getLogger } from "./log.js";
import type { EventData } from "./templates.js";
import { chosenRoute, gateOfWait, stateOfTarget } from "./blueprint.js";
import type { BlueprintRoute } from "./config.js";
import { isRewindable, isStepState, isStoppable, RunChangedError } from "./engine.js";
import type { Engine } from "./engine.js";
import { NO_APPROVAL_REQUESTS, spentSnapshot } from "./waits.js";

const log = getLogger("factory.engine");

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
  approveRun(runId: string, stateSeq: number): Promise<RunActionOutcome>;
  declineRun(runId: string, stateSeq: number, note: string): Promise<RunActionOutcome>;
  requestChangesRun(runId: string, stateSeq: number, feedback: string): Promise<RunActionOutcome>;
  /** A route button at a gate: the run takes that route (its target Stage, another gate, or a terminal outcome). */
  routeRun(runId: string, stateSeq: number, route: string): Promise<RunActionOutcome>;
  /** A free-text reply at a gate: the gate's Stage runs again with it, and its Worker picks the route. */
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

export interface RunActions extends OperatorRunActions {
  createOperatorRun(factory: string, author: string, request: NewRunRequest): Promise<RunActionOutcome>;
  sendFollowUp(runId: string, author: string, text: string): Promise<RunActionOutcome>;
  decideFollowUp(runId: string, id: string, approve: boolean): Promise<RunActionOutcome>;
}

/** The narrow engine surface operator actions need so state moves stay owned by Engine. */
export interface EngineActionHost<C extends Ctx = Ctx> {
  readonly ctx: EngineCtx<C>;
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
  /** The stage whose Worker asked the question a NEEDS_INFO run waits on. */
  askingStage(run: Run): Promise<string>;
  /** Take the route an approved plan named, as a Worker's route choice would be taken. */
  approvePlan(run: Run, reason: string): Promise<void>;
  /** Move a fresh run into its entry Stage: a gate entry Stage waits for a person. */
  enterStage(run: Run, id: string, reason: string): Promise<void>;
  /** The stage that revises a plan after an operator asks for changes. */
  revisionStage(run: Run): Promise<string>;
  /** Take a route of the gate the run waits at, as the Worker's route choice would take it. */
  takeRoute(run: Run, route: BlueprintRoute): Promise<void>;
  /** Post the gate's prompt before a move into the gate's wait, as enterGate does; a state that is no gate's wait posts nothing. */
  postGateOfWait(run: Run, state: string, reason: string): Promise<void>;
  /** End a mid-Stage wait with the person's redacted reply: the asking Stage resumes from the wait's snapshot (engine.ts resumeWait). */
  resumeWait(run: Run, reply: string, reason: string): Promise<void>;
  /** Approve a mid-Stage Approval request (AWAIT_APPROVAL): route per kind and resume from snapshot (engine.ts approveApproval). */
  approveApproval(run: Run, reason: string): Promise<void>;
  /** Decline a mid-Stage Approval request (AWAIT_APPROVAL) with a redacted note, counting toward Rework limit (engine.ts declineApproval). */
  declineApproval(run: Run, note: string, reason: string): Promise<void>;
  /** Escalate the run with a reason an operator reads (engine.ts escalate); `fields` override the move's fields. */
  escalate(run: Run, reason: string, fields?: RunFields): Promise<void>;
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
function waitStart(state: string): RunFields {
  return isWaitState(state) ? { waiting_since: now() } : {};
}

/** The first characters of the SHA-256 of `text`: a key part that differs for a different text. */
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
    approveRun: async (runId, stateSeq) => (await engineOf(runId)).approveRun(runId, stateSeq),
    declineRun: async (runId, stateSeq, note) => (await engineOf(runId)).declineRun(runId, stateSeq, note),
    requestChangesRun: async (runId, stateSeq, feedback) =>
      (await engineOf(runId)).requestChangesRun(runId, stateSeq, feedback),
    routeRun: async (runId, stateSeq, route) => (await engineOf(runId)).routeRun(runId, stateSeq, route),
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
export function createRunActions<C extends Ctx>(host: EngineActionHost<C>): OperatorRunActions {
  const { ctx } = host;
  const db = ctx.db;

  /** One of this factory's runs: another factory's run is another engine's to act on. */
  async function loadRun(runId: string): Promise<Run> {
    const run = await db.getRun(runId);
    if (!run || run.factory !== ctx.cfg.name) throw new RunActionError("not_found", `no run ${runId}`);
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

  /** Like loadRunInState, for a decision on the plan the operator saw: the run must still be at the gate `stateSeq` names. */
  async function loadGate(runId: string, action: "approve" | "request-changes", stateSeq: number): Promise<Run> {
    const run = await loadRunInState(runId, action);
    assertStateSeq(run, action, stateSeq, "its plan changed since you saw it (a new plan is waiting); read it again");
    return run;
  }

  /** The run, if it waits at a gate and `stateSeq` is still its state_seq: the operator acts on the gate they saw, and no other. */
  async function loadGateWait(runId: string, action: "route" | "reply", stateSeq: number): Promise<Run> {
    const run = await loadRun(runId);
    if (gateOfWait(run.state) === null && !(action === "reply" && run.state === "AWAIT_GATE")) {
      throw new RunActionError("wrong_state", `cannot ${action} run ${runId}: it is in ${run.state}, not at a gate`);
    }
    assertStateSeq(run, action, stateSeq);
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
    return loadRun(run.id);
  }

  /**
   * The operator's text goes on the issue as the factory's own comment, the record GitHub keeps.
   * The run has already taken the text (in its ticket) and moved on, so a failed post is logged, not
   * raised: it is reported to the caller (false), who tells the operator.
   */
  async function postRecord<N extends "operator-answer" | "operator-retry">(
    run: Run,
    key: string,
    event: N,
    data: EventData[N],
  ): Promise<boolean> {
    try {
      await host.comment(run, key, ctx.cfg.emit(event, run, data));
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
    // The timeline names a gate's row by its wait (`gate:<id>`): that row is the gate's Stage.
    const stage = gateOfWait(step) ?? step;
    if (!isStepState(ctx.cfg, stage)) {
      throw new RunActionError("invalid", `cannot ${action} run ${runId} to ${step}: it is not a step`);
    }
    if (!isRewindable(ctx.cfg, run.state)) {
      throw new RunActionError("wrong_state", `cannot ${action} run ${runId}: it is in ${run.state}`);
    }
    assertStateSeq(run, action, stateSeq);
    // A gate is reached in its wait: the run's history holds the wait, and that is the state to go back to.
    const target = ctx.cfg.blueprint ? stateOfTarget(ctx.cfg.blueprint, stage) : stage;
    const states = await db.states(runId);
    const reached = states.some((s) => s.state === target);
    if (!reached) {
      throw new RunActionError("invalid", `cannot ${action} run ${runId} to ${step}: it never reached ${step}`);
    }
    return { run, states, target };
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
    const fields =
      ctx.cfg.blueprint?.format === "0.1"
        ? {
            ...(run.feedback?.scopeEntry === true ? { feedback: null } : {}),
            ...move.fields,
            rework_counts: {},
            rework_start_seq: run.state_seq + 1,
            scope_handoff: null,
          }
        : move.fields;
    if (revert && run.branch) {
      let moved: boolean;
      try {
        moved = await ctx.pushBroker.revert(run, {
          step,
          states,
          move: { ...move, fields },
          beforePush: async () => {
            await host.killCurrentSandbox(run);
            await host.postGateOfWait(run, move.state, move.reason);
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
    await host.postGateOfWait(run, move.state, move.reason);
    const moved = await moveForOperator(run, action, move.state, move.reason, null, fields);
    if (!revert) await host.killCurrentSandbox(run);
    return moved;
  }

  return {
    async answerRun(runId, answer, stateSeq) {
      const run = await loadRunInState(runId, "answer");
      assertStateSeq(run, "answer", stateSeq);
      if (answer.trim() === "") throw new RunActionError("invalid", "the answer is empty");
      // The operator may paste a secret: what the run stores, and the key it derives, are of the redacted text.
      const text = ctx.redactor.text(answer);
      if (run.state === "AWAIT_ANSWER") {
        // A Worker's Question: a chosen option or free text goes back to the asking Stage's Worker.
        try {
          await host.resumeWait(run, text, `the operator answered: ${text}`);
        } catch (error) {
          if (error instanceof RunChangedError) throw changedWhileActing("answer", run);
          throw error;
        }
        const resumed = await loadRun(run.id);
        await host.syncOperatorAction(resumed, "answer", text);
        return { run: resumed };
      }
      const key = `${run.id}:answer:${run.state_seq}:${digest(text)}`;
      const comments = [...(run.ticket.comments ?? []), operatorComment(key, text, now())];
      const resumed = await moveForOperator(run, "answer", await host.askingStage(run), "the operator answered", null, {
        ticket: { ...run.ticket, comments },
      });
      await host.syncOperatorAction(resumed, "answer", text);
      return { run: resumed, recorded: await postRecord(run, key, "operator-answer", { answer: text }) };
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

    async approveRun(runId, stateSeq) {
      const run = await loadRunInState(runId, "approve");
      if (run.state === "AWAIT_APPROVAL") {
        assertStateSeq(run, "approve", stateSeq);
        try {
          await host.approveApproval(run, "approval request approved by the operator");
        } catch (error) {
          if (error instanceof RunChangedError) throw changedWhileActing("approve", run);
          throw error;
        }
        const approved = await loadRun(run.id);
        await host.syncOperatorAction(approved, "approve");
        return { run: approved };
      }
      assertStateSeq(
        run,
        "approve",
        stateSeq,
        "its plan changed since you saw it (a new plan is waiting); read it again",
      );
      try {
        await host.approvePlan(run, "plan approved by the operator");
      } catch (error) {
        if (error instanceof RunChangedError) throw changedWhileActing("approve", run);
        throw error;
      }
      const approved = await loadRun(run.id);
      await host.syncOperatorAction(approved, "approve");
      return { run: approved };
    },

    async declineRun(runId, stateSeq, note) {
      const run = await loadRunInState(runId, "decline");
      assertStateSeq(run, "decline", stateSeq);
      if (note.trim() === "") throw new RunActionError("invalid", "the decline note is empty");
      const text = ctx.redactor.text(note);
      try {
        await host.declineApproval(run, text, `the operator declined: ${text}`);
      } catch (error) {
        if (error instanceof RunChangedError) throw changedWhileActing("decline", run);
        throw error;
      }
      const declined = await loadRun(run.id);
      await host.syncOperatorAction(declined, "decline", text);
      return { run: declined };
    },

    async requestChangesRun(runId, stateSeq, feedback) {
      const run = await loadGate(runId, "request-changes", stateSeq);
      if (feedback.trim() === "") throw new RunActionError("invalid", "the feedback is empty");
      const text = ctx.redactor.text(feedback);
      const key = `${run.id}:request-changes:${run.state_seq}:${digest(text)}`;
      const comments = [...(run.ticket.comments ?? []), operatorComment(key, text, now())];
      const updated = await moveForOperator(
        run,
        "request-changes",
        await host.revisionStage(run),
        "the operator asked for changes to the plan",
        null,
        { ticket: { ...run.ticket, comments } },
      );
      await host.syncOperatorAction(updated, "request-changes", text);
      return { run: updated };
    },

    async routeRun(runId, stateSeq, to) {
      const run = await loadGateWait(runId, "route", stateSeq);
      const gate = gateOfWait(run.state)!;
      const stage = ctx.cfg.blueprint!.stages.get(gate);
      if (stage === undefined)
        throw new RunActionError("invalid", `cannot route run ${runId}: gate ${gate} is no longer in the blueprint`);
      const route = chosenRoute(stage, to);
      if (route === null)
        throw new RunActionError("invalid", `cannot route run ${runId}: ${to} is not a route of gate ${gate}`);
      try {
        await host.takeRoute(run, route);
      } catch (error) {
        if (error instanceof RunChangedError) throw changedWhileActing("route", run);
        throw error;
      }
      const routed = await loadRun(run.id);
      await host.syncOperatorAction(routed, "route");
      return { run: routed };
    },

    async replyRun(runId, stateSeq, reply) {
      const run = await loadGateWait(runId, "reply", stateSeq);
      if (reply.trim() === "") throw new RunActionError("invalid", "the reply is empty");
      // The operator may paste a secret: what the run keeps, and the key it derives, are of the redacted text.
      const text = ctx.redactor.text(reply);
      if (run.state === "AWAIT_GATE") {
        try {
          await host.resumeWait(run, text, `the operator replied: ${text}`);
        } catch (error) {
          if (error instanceof RunChangedError) throw changedWhileActing("reply", run);
          throw error;
        }
        const resumed = await loadRun(run.id);
        await host.syncOperatorAction(resumed, "reply", text);
        return { run: resumed };
      }
      const gate = gateOfWait(run.state)!;
      const key = `${run.id}:gate-reply:${run.state_seq}:${digest(text)}`;
      const comments = [...(run.ticket.comments ?? []), operatorComment(key, text, now())];
      const resumed = await moveForOperator(run, "reply", gate, "the operator replied at the gate", null, {
        ticket: { ...run.ticket, comments },
        feedback: { source: "gate", gate, reply: text },
      });
      await host.syncOperatorAction(resumed, "reply", text);
      return { run: resumed, recorded: await postRecord(run, key, "operator-answer", { answer: text }) };
    },

    async stopRun(runId, stateSeq) {
      const run = await loadRun(runId);
      if (!isStoppable(ctx.cfg, run.state)) {
        throw new RunActionError("wrong_state", `cannot stop run ${runId}: it is in ${run.state}`);
      }
      assertStateSeq(run, "stop", stateSeq);
      const stopped = await moveForOperator(run, "stop", "STOPPED", "stopped by operator", null, {
        resume_state: run.state,
      });
      await host.killCurrentSandbox(run);
      return { run: stopped };
    },

    async continueRun(runId, stateSeq) {
      const run = await loadRun(runId);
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
      // A 0.1 definition has no approval wait to return to; the escalation's move spends the stopped run's wait snapshot.
      if (run.resume_state === "AWAIT_APPROVAL" && ctx.cfg.blueprint?.format === "0.1") {
        const reason = `the stopped run waited for an approval, but ${NO_APPROVAL_REQUESTS}`;
        try {
          await host.escalate(run, reason, { resume_state: null });
        } catch (error) {
          if (error instanceof RunChangedError) throw changedWhileActing("continue", run);
          throw error;
        }
        return { run: await loadRun(run.id) };
      }
      await host.postGateOfWait(run, run.resume_state, "resumed by operator");
      const resumed = await moveForOperator(run, "continue", run.resume_state, "resumed by operator", null, {
        resume_state: null,
        ...waitStart(run.resume_state),
      });
      return { run: resumed };
    },

    async cancelRun(runId, stateSeq) {
      const run = await loadRun(runId);
      if (isPermanentTerminalState(run.state)) {
        throw new RunActionError("wrong_state", `cannot cancel run ${runId}: it is already ${run.state}`);
      }
      assertStateSeq(run, "cancel", stateSeq);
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
      const automation = ctx.cfg.blueprint?.format === "0.1" ? run.automation : (run.automation ?? "");
      host.assertTicket(ticket);
      let fresh: Run | null;
      if (isPermanentTerminalState(run.state)) {
        fresh = await host.startRun(ticket, automation, run.id, workspace, approvalId);
        if (!fresh)
          throw new RunActionError("wrong_state", `cannot restart run ${runId}: a newer run for ${ticket.ref} exists`);
      } else {
        const replaceFields = { resume_state: null, wait_snapshot_id: null };
        fresh = await db.replaceRun(run.id, run.state_seq, "cancelled by operator (restarted)", replaceFields, {
          runId: host.newRunId(),
          factory: ctx.cfg.name,
          ticket,
          version: ctx.cfg.version,
          automation,
          branch: (workspace ?? ctx.cfg.newRunWorkspace) === "current-checkout" ? run.branch : null,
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
        state: target,
        reason: `rerun from ${step} by operator`,
        fields: { resume_state: null, fix_attempts: 0, wait_snapshot_id: null, ...waitStart(target) },
      });
      return { run: rerun };
    },
  };
}
