import type { StageAssignment } from "./blueprint.js";
import type { StepCtx } from "./ctx.js";
import type { Db, Run, Step } from "./db.js";
import { waitStateOf } from "./waits.js";

type Outcome = NonNullable<Step["outcome"]>;

export function ofsStage(ctx: StepCtx, state: string) {
  const blueprint = ctx.cfg.blueprint;
  return blueprint?.format === "0.1" ? blueprint.stages.get(state) : undefined;
}

/** The flat Blueprint's root Scope owns the Foreman's session. */
export function isInline(ctx: StepCtx, assignment: StageAssignment): boolean {
  const blueprint = ctx.cfg.blueprint;
  return blueprint?.format === "0.1" && assignment.worker === blueprint.worker;
}

/** A retry starts from the last completed Stage, even when its own sandbox disappeared. */
export async function previousSessionSnapshot(db: Db, step: Step): Promise<string | undefined> {
  const completed = preceding(await db.stepsForRun(step.run_id), step).findLast(
    (prior) => prior.status === "succeeded" && prior.session_snapshot_id,
  );
  return completed?.session_snapshot_id ?? undefined;
}

function outputs(outcome: Outcome): unknown {
  if (outcome.child_run) return outcome.child_run.outputs;
  if (Object.hasOwn(outcome, "outputs")) return outcome.outputs;
  if (outcome.implement && Object.hasOwn(outcome.implement, "outputs")) return outcome.implement.outputs;
  return outcome;
}

function stageInputs(instructions: string, steps: ReadonlyArray<Step>) {
  const completed = steps.filter(
    (prior) => prior.status === "succeeded" && prior.outcome && waitStateOf(prior.outcome) === null,
  );
  return {
    instructions,
    stages: Object.fromEntries(completed.map((prior) => [prior.state, outputs(prior.outcome!)])),
  };
}

function preceding(steps: Array<Step>, step: Step): Array<Step> {
  return steps
    .filter((prior) => prior.state_seq < step.state_seq)
    .sort((first, second) => first.state_seq - second.state_seq || first.try - second.try);
}

export async function inputsForStage(ctx: StepCtx, step: Step): Promise<Record<string, unknown>> {
  const instructions = ofsStage(ctx, step.state)?.inputs;
  if (instructions === undefined) return {};
  return { "stage-inputs.json": stageInputs(instructions, preceding(await ctx.db.stepsForRun(step.run_id), step)) };
}

/** The dispatched Worker's Step records the child run and the handoff the parent receives. */
export async function recordChildRun(ctx: StepCtx, run: Run, step: Step, outcome: Outcome): Promise<Outcome> {
  const stage = ofsStage(ctx, step.state);
  if (!stage?.worker || stage.worker === ctx.cfg.blueprint?.worker) return outcome;
  const previous = preceding(await ctx.db.stepsForRun(run.id), step);
  const resumed = run.wait_snapshot_id
    ? previous.findLast((prior) => prior.outcome?.snapshot_id === run.wait_snapshot_id)?.outcome?.child_run
    : undefined;
  return {
    ...outcome,
    child_run: {
      id: resumed?.id ?? step.id,
      worker: stage.worker,
      inputs: resumed?.inputs ?? (stage.inputs === undefined ? null : stageInputs(stage.inputs, previous)),
      outputs: waitStateOf(outcome) === null ? outputs(outcome) : null,
    },
  };
}
