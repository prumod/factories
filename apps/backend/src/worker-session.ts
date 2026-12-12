import { readFile } from "node:fs/promises";
import { RECORD_ROLE } from "./blueprint.js";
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

/** Failed tries and other Workers do not contribute to the Foreman's session. */
export async function loadPreviousSessionSteps(ctx: StepCtx, step: Step): Promise<Array<Step>> {
  return listStepsBefore(await ctx.db.stepsForRun(step.run_id), step).filter(
    (prior) =>
      prior.status === "succeeded" &&
      (prior.role === RECORD_ROLE.transition ||
        prior.follow_up_id ||
        ofsStage(ctx, prior.state)?.worker === ctx.cfg.blueprint?.worker),
  );
}

export async function readSessionTranscript(steps: ReadonlyArray<Step>): Promise<string> {
  const paths = steps.flatMap((step) => (step.transcripts ?? []).filter((path) => path.endsWith(".jsonl")));
  const transcripts = await Promise.all(paths.map((path) => readFile(path, "utf8")));
  return transcripts.map((transcript) => transcript.replace(/\n?$/, "\n")).join("");
}

export function readStageOutputs(outcome: Outcome): unknown {
  if (outcome.child_run) return outcome.child_run.outputs;
  if (Object.hasOwn(outcome, "outputs")) return outcome.outputs;
  if (outcome.implement && Object.hasOwn(outcome.implement, "outputs")) return outcome.implement.outputs;
  return outcome;
}

function buildStageInputs(instructions: string, steps: ReadonlyArray<Step>) {
  const completed = steps.filter(
    (prior) =>
      prior.role !== RECORD_ROLE.transition &&
      !prior.follow_up_id &&
      prior.status === "succeeded" &&
      prior.outcome &&
      waitStateOf(prior.outcome) === null,
  );
  return {
    instructions,
    stages: Object.fromEntries(completed.map((prior) => [prior.state, readStageOutputs(prior.outcome!)])),
  };
}

function listStepsBefore(steps: Array<Step>, step: Step): Array<Step> {
  return steps
    .filter((prior) => prior.state_seq < step.state_seq || (prior.state_seq === step.state_seq && prior.try < step.try))
    .sort((first, second) => first.state_seq - second.state_seq || first.try - second.try);
}

export async function inputsForStage(ctx: StepCtx, step: Step): Promise<Record<string, unknown>> {
  if (step.role === RECORD_ROLE.transition || step.follow_up_id) return {};
  const instructions = ofsStage(ctx, step.state)?.inputs;
  if (instructions === undefined) return {};
  return {
    "stage-inputs.json": buildStageInputs(instructions, listStepsBefore(await ctx.db.stepsForRun(step.run_id), step)),
  };
}

export async function completedStageStep(db: Db, transition: Step): Promise<Step> {
  const steps = await db.stepsForRun(transition.run_id);
  const completed = steps.find(
    (step) =>
      step.state_seq === transition.state_seq &&
      step.try < transition.try &&
      step.role !== RECORD_ROLE.transition &&
      !step.follow_up_id &&
      step.status === "succeeded" &&
      step.outcome,
  );
  if (!completed) throw new Error(`Transition Step ${transition.id} has no completed Stage`);
  return completed;
}

/** The dispatched Worker's Step records the child run and the handoff the parent receives. */
export async function recordChildRun(ctx: StepCtx, run: Run, step: Step, outcome: Outcome): Promise<Outcome> {
  const stage = ofsStage(ctx, step.state);
  if (!stage?.worker || stage.worker === ctx.cfg.blueprint?.worker) return outcome;
  const previous = listStepsBefore(await ctx.db.stepsForRun(run.id), step);
  const resumed = run.wait_snapshot_id
    ? previous.findLast((prior) => prior.outcome?.snapshot_id === run.wait_snapshot_id)?.outcome?.child_run
    : undefined;
  return {
    ...outcome,
    child_run: {
      id: resumed?.id ?? step.id,
      worker: stage.worker,
      inputs: resumed?.inputs ?? (stage.inputs === undefined ? null : buildStageInputs(stage.inputs, previous)),
      outputs: waitStateOf(outcome) === null ? readStageOutputs(outcome) : null,
    },
  };
}
