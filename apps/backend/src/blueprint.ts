/**
 * The blueprint graph and what each stage runs with: the stage a route leads to, the route a Worker chose, and the
 * Worker, Runner and Skills of a stage. Every lookup fails closed: a stage, Worker, Runner or Skill the definition does
 * not declare throws, and a value that matches no declared route chooses nothing.
 */
import type { Blueprint, BlueprintRoute, Config, FlatStage } from "./config.js";

/** The outcomes a route may end a run with, besides a stage (validated on load: validate.ts). */
export const TERMINAL_OUTCOMES: readonly string[] = ["done", "escalated", "rejected"];

/** Where a route leads: a leaf stage (by dot-path ID) or a terminal outcome. */
export type Next = { kind: "stage"; id: string } | { kind: "terminal"; outcome: string };

/** The leaf stage with this dot-path ID. A parent group is not a stage a run can be in. */
export function stageOf(bp: Blueprint, id: string): FlatStage {
  const stage = bp.stages.get(id);
  if (stage === undefined) throw new Error(`blueprint has no leaf stage ${id}`);
  return stage;
}

/** The declared route the Worker chose, by its target. Any other value, or a target the stage does not declare, chooses nothing. */
export function chosenRoute(stage: FlatStage, chosen: unknown): BlueprintRoute | null {
  if (typeof chosen !== "string") return null;
  return stage.routes.find((r) => r.to === chosen) ?? null;
}

/** Where a declared route leads. A target that is neither a leaf stage nor a terminal outcome throws. */
export function nextOf(bp: Blueprint, route: BlueprintRoute): Next {
  if (TERMINAL_OUTCOMES.includes(route.to)) return { kind: "terminal", outcome: route.to };
  if (bp.stages.has(route.to)) return { kind: "stage", id: route.to };
  throw new Error(`route to ${route.to} leads to no leaf stage or terminal outcome`);
}

/** The Worker, Runner and Skills a stage runs with. `worker` is null for a stage with no Worker (a gate, or one with neither). */
export interface StageAssignment {
  stage: string;
  worker: string | null;
  runner: string;
  skills: string[];
}

/**
 * The stage's assignment. Its Worker is the stage's own, else its stages/<id>.md front matter's, else none (workerDefaults
 * then apply). Its Runner is the stage's, else its file's, else the Worker's, else workerDefaults'. Its Skills are the
 * repo-wide skills, then the Worker's own, then every skill the stage and its Worker reference, without duplicates.
 */
export function assignStage(cfg: Config, stage: FlatStage): StageAssignment {
  const file = cfg.stages.get(stage.id) ?? cfg.stages.get(stage.leafId);
  const workerName = stage.worker ?? file?.worker ?? null;
  const worker = workerName === null ? undefined : cfg.workers.get(workerName);
  if (workerName !== null && worker === undefined) throw new Error(`stage ${stage.id} names worker ${workerName}, which the definition does not have`);

  const repo = cfg.skills.map((s) => s.name);
  const local = worker?.skills.map((s) => s.name) ?? [];
  const referenced = [...stage.skills, ...(file?.skills ?? []), ...(worker?.referencedSkills ?? [])];
  const known = new Set([...repo, ...local]);
  for (const name of referenced) {
    if (!known.has(name)) throw new Error(`stage ${stage.id} references skill ${name}, which no skills/ or worker folder holds`);
  }
  return {
    stage: stage.id,
    worker: workerName,
    runner: stage.runner ?? file?.runner ?? worker?.runner ?? cfg.defaultRunner,
    skills: [...new Set([...repo, ...local, ...referenced])],
  };
}
