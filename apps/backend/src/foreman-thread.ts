import { randomUUID } from "node:crypto";

import type { ForemanAction } from "@factory/api";
import { isTerminalState, isWaitState } from "@factory/api/run-states";

import { RECORD_ROLE, assignmentFor } from "./blueprint.js";
import type { Ctx } from "./ctx.js";
import { MAX_FOLLOW_UP_ATTEMPTS } from "./db.js";
import type { FollowUpTurn, Run, Step } from "./db.js";
import { hasHistoricalStates, isStepState } from "./engine.js";
import { RunActionError } from "./engine-actions.js";
import type { OperatorRunActions, RunActionOutcome } from "./engine-actions.js";
import { waitReplyOf, waitStateOf } from "./waits.js";

export const MAX_FOLLOW_UP_LENGTH = 16_000;

function readyToRetry(turn: FollowUpTurn): boolean {
  if (turn.step?.status !== "failed" || !turn.step.finished_at) return true;
  const backoffMs = 1000 * 2 ** (turn.failure_count - 1);
  return Date.now() >= Date.parse(turn.step.finished_at) + backoffMs;
}

export class ForemanThread {
  private readonly deciding = new Set<string>();

  constructor(
    private readonly ctx: Ctx,
    private readonly actions: OperatorRunActions,
  ) {}

  private async run(runId: string): Promise<Run> {
    const run = await this.ctx.db.getRun(runId);
    if (!run || run.factory !== this.ctx.cfg.name || !this.ctx.cfg.blueprint)
      throw new RunActionError("not_found", "this run has no Foreman conversation");
    if (
      isTerminalState(run.state) &&
      hasHistoricalStates(await this.ctx.db.states(run.id), (state) => isStepState(this.ctx.cfg, state))
    ) {
      throw new RunActionError("wrong_state", `run ${run.id} is read only`);
    }
    return run;
  }

  async send(runId: string, author: string, rawText: string): Promise<RunActionOutcome> {
    const run = await this.run(runId);
    if (run.ticket.source === "question" && run.state !== "DONE") {
      throw new RunActionError("waiting", "Follow-ups are available after the Foreman answers.");
    }
    if (run.state === "AWAIT_GATE" || run.state === "AWAIT_ANSWER") {
      throw new RunActionError("waiting", "Reply to the open Gate or Question before sending a follow-up.");
    }
    const text = rawText.trim();
    if (!text || text.length > MAX_FOLLOW_UP_LENGTH) throw new RunActionError("invalid", "invalid follow-up text");
    await this.ctx.db.addFollowUp(run.id, randomUUID(), author, this.ctx.redactor.text(text));
    return { run };
  }

  async decide(runId: string, id: string, approve: boolean): Promise<RunActionOutcome> {
    const run = await this.run(runId);
    const db = this.ctx.db;
    const turn = (await db.followUps(run.id)).find((candidate) => candidate.id === id);
    const step = turn?.step;
    const action = step?.outcome?.action;
    if (!turn || step?.status !== "succeeded" || !action)
      throw new RunActionError("not_found", "this follow-up has no action to decide");
    if (this.deciding.has(runId)) throw new RunActionError("wrong_state", "a person is already deciding a proposal");
    this.deciding.add(runId);
    try {
      if (!(await db.claimFollowUpDecision(turn, approve ? "applying" : "rejected"))) {
        throw new RunActionError("wrong_state", "this proposal was already decided or the run has moved");
      }
      if (!approve) return { run };
      try {
        const result = await this.apply(run, action, step.state_seq, id);
        await db.finishFollowUpDecision(id, "approved");
        return result;
      } catch (error) {
        await db.finishFollowUpDecision(id, "failed");
        throw error;
      }
    } finally {
      this.deciding.delete(runId);
    }
  }

  private apply(run: Run, action: ForemanAction, stateSeq: number, approvalId: string): Promise<RunActionOutcome> {
    switch (action.name) {
      case "stop":
        return this.actions.stopRun(run.id, stateSeq);
      case "cancel":
        return this.actions.cancelRun(run.id, stateSeq);
      case "restart":
        return this.actions.restartRun(run.id, stateSeq, undefined, approvalId);
      case "rewind":
        return this.actions.rewindRun(run.id, action.stage, stateSeq);
      case "rerun":
        return this.actions.rerunRun(run.id, action.stage, stateSeq);
    }
  }

  /** Give the Foreman a turn at a Step boundary, after the current Worker has stopped using its session. */
  async advance(
    run: Run,
    latest: Step | null,
    workflow: Step | null,
    start: (step: Step) => Promise<void>,
    canStart: () => Promise<boolean>,
  ): Promise<boolean> {
    if (this.deciding.has(run.id)) return true;
    const restoring = run.wait_snapshot_id && waitReplyOf(run.feedback)?.stage === run.state;
    if (isWaitState(run.state) || (restoring && workflow?.status !== "succeeded")) return false;
    if (latest?.follow_up_id && latest.status === "running") return true;
    if (workflow?.status === "running" || (workflow?.status === "succeeded" && waitStateOf(workflow.outcome) !== null))
      return false;
    const turns = await this.ctx.db.followUps(run.id);
    if (turns.some((turn) => turn.decision === "applying")) return true;
    const pending = turns.find(
      (turn) => turn.step?.status !== "succeeded" && turn.failure_count < MAX_FOLLOW_UP_ATTEMPTS,
    );
    if (pending && readyToRetry(pending) && (await canStart())) {
      const current = latest?.follow_up_id === pending.id && latest.status === "pending" ? latest : null;
      const role = RECORD_ROLE.followup;
      const { model, provider } = assignmentFor(this.ctx.cfg, run.state, role);
      const step =
        current ?? (await this.ctx.db.createStep(run, role, model, (latest?.try ?? 0) + 1, provider, pending.id));
      if (step?.follow_up_id === pending.id) await start(step);
      return true;
    }
    return false;
  }
}
