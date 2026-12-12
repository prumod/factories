import { readFile } from "node:fs/promises";
import { isTransitionRole, scopeForStep, scopeWorker, SCOPE_START_ROLE } from "./blueprint.js";
import type { Blueprint, FlatStage } from "./config.js";
import type { StepCtx } from "./ctx.js";
import type { Db, Run, Step } from "./db.js";
import { waitStateOf } from "./waits.js";

type Outcome = NonNullable<Step["outcome"]>;

export function ofsStage(ctx: StepCtx, state: string) {
  const blueprint = ctx.cfg.blueprint;
  return blueprint?.format === "0.1" ? blueprint.stages.get(state) : undefined;
}

/** Null is the root Scope. Undefined means this Step runs in a separate child session. */
export function sessionScope(ctx: StepCtx, step: Step): string | null | undefined {
  const bp = ctx.cfg.blueprint;
  if (bp?.format !== "0.1") return undefined;
  if (step.follow_up_id) return null;
  const scope = scopeForStep(bp, step.state, step.role);
  if (isTransitionRole(step.role) || ofsStage(ctx, step.state)?.worker === scopeWorker(bp, scope)) return scope;
  return undefined;
}

export async function loadPreviousSessionSteps(ctx: StepCtx, step: Step, scope: string | null): Promise<Array<Step>> {
  return listStepsBefore(await ctx.db.stepsForRun(step.run_id), step).filter(
    (prior) => prior.status === "succeeded" && sessionScope(ctx, prior) === scope,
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

/**
 * The output of a Stage result that `name` names. The outputs routing reads come first (`readStageOutputs`: a dispatched
 * child's `outputs`, the Stage's own `outputs`, the implement Worker's `outputs`), then the role result's own fields
 * (`implement.summary`, `deliverable`). Undefined when none holds it.
 */
export function namedOutput(outcome: Outcome, name: string): unknown {
  const holder = [readStageOutputs(outcome), outcome.implement, outcome].find(
    (candidate) => candidate !== null && typeof candidate === "object" && Object.hasOwn(candidate, name),
  );
  return holder === undefined ? undefined : Reflect.get(holder, name);
}

function buildStageInputs(instructions: string, steps: ReadonlyArray<Step>) {
  const completed = steps.filter(
    (prior) =>
      !isTransitionRole(prior.role) &&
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

/** Entry Stages read their Scope's inputs, even when entered directly after a Run action. */
function scopeEntryInputs(blueprint: Blueprint, stage: FlatStage): Array<string> {
  const scope = stage.parent === null ? undefined : blueprint.stages.get(stage.parent);
  if (!scope?.scopeStart?.routes.some(({ to }) => to === stage.id)) return [];
  return [...scopeEntryInputs(blueprint, scope), ...(scope.inputs === undefined ? [] : [scope.inputs])];
}

export async function inputsForStage(ctx: StepCtx, step: Step): Promise<Record<string, unknown>> {
  if (step.follow_up_id) return {};
  if (isTransitionRole(step.role) && step.role !== SCOPE_START_ROLE) return {};
  const blueprint = ctx.cfg.blueprint;
  const stage = ofsStage(ctx, step.state);
  if (!stage || !blueprint) return {};
  const instructions = [...scopeEntryInputs(blueprint, stage), stage.inputs].filter((input) => input !== undefined);
  if (instructions.length === 0) return {};
  return {
    "stage-inputs.json": buildStageInputs(
      instructions.join("\n\n"),
      listStepsBefore(await ctx.db.stepsForRun(step.run_id), step),
    ),
  };
}

/** A turn taking `end` supplies outputs for every enclosing Scope that ends without another turn. */
export function scopeOutputInstructions(blueprint: Blueprint, stage: FlatStage): Array<string> {
  if (blueprint.format !== "0.1" || stage.parent === null || !stage.routes.some(({ to }) => to === "end")) return [];
  const scope = blueprint.stages.get(stage.parent)!;
  return [
    ...(scope.outputs === undefined ? [] : [scope.outputs]),
    ...(scope.unconditionalTransition ? scopeOutputInstructions(blueprint, scope) : []),
  ];
}

export function stageOutputInstructions(blueprint: Blueprint, stage: FlatStage): string | undefined {
  const scope = stage.unconditionalTransition ? scopeOutputInstructions(blueprint, stage) : [];
  const instructions = [stage.outputs, ...scope].filter((output) => output !== undefined);
  return instructions.length === 0 ? undefined : instructions.join("\n\n");
}

export async function completedStageStep(db: Db, transition: Step): Promise<Step> {
  const steps = await db.stepsForRun(transition.run_id);
  const completed = steps.find(
    (step) =>
      step.state_seq === transition.state_seq &&
      step.try < transition.try &&
      !isTransitionRole(step.role) &&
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
  if (!stage?.worker || sessionScope(ctx, step) !== undefined) return outcome;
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
