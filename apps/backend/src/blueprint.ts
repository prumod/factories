/**
 * The blueprint graph and what each stage runs with: the stage a route leads to, the route a Worker chose, and the
 * Worker, Runner, Skills and settings of a stage. Every lookup fails closed: a stage, Worker, Runner or Skill the definition does
 * not declare throws, and a value that matches no declared route chooses nothing.
 */
import type { Blueprint, BlueprintRoute, Config, Dict, FlatStage, Harness, Worker } from "./config.js";

/** The bounds of a Stage's `rework_limit`; factory-extensions.schema.json holds the same values. */
const REWORK_LIMIT_MIN = 1;
const REWORK_LIMIT_MAX = 10;

/** The error for a Stage whose `rework_limit` is not a whole number in its bounds; null when it sets none or a valid one. */
export function reworkLimitProblem(id: string, raw: Dict): string | null {
  const value = raw.rework_limit;
  if (value === undefined || (Number.isInteger(value) && value >= REWORK_LIMIT_MIN && value <= REWORK_LIMIT_MAX))
    return null;
  return `blueprint stage '${id}': rework_limit must be an integer from ${REWORK_LIMIT_MIN} to ${REWORK_LIMIT_MAX}, got ${JSON.stringify(value)}`;
}

/** The Stage's rework limit, or null when it sets none. A value the schema refuses throws, so a bad limit never loads as none. */
export function reworkLimitOf(id: string, raw: Dict): number | null {
  const problem = reworkLimitProblem(id, raw);
  if (problem !== null) throw new Error(problem);
  return raw.rework_limit ?? null;
}

/** Where a route leads: a Stage or a terminal outcome. */
export type Next = { kind: "stage"; id: string } | { kind: "terminal"; outcome: string };

/** The Stage with this name. */
export function stageOf(bp: Blueprint, id: string): FlatStage {
  const stage = bp.stages.get(id);
  if (stage === undefined) throw new Error(`blueprint has no leaf stage ${id}`);
  return stage;
}

/** The declared route the Worker chose, by its target. Any other value, or a target the stage does not declare, chooses nothing. */
export function chosenRoute(stage: Pick<FlatStage, "routes">, chosen: unknown): BlueprintRoute | null {
  if (typeof chosen !== "string") return null;
  return stage.routes.find((r) => r.to === chosen) ?? null;
}

/**
 * The route a Worker's result selects. A stage with one route needs no choice. Otherwise the choice must be the target of
 * a route the stage declares: no choice, and any other value, select nothing and throw, so the engine never guesses
 * where a run goes.
 */
export function selectRoute(stage: Pick<FlatStage, "id" | "routes">, chosen: unknown): BlueprintRoute {
  const declared = stage.routes.map((r) => r.to).join(", ");
  if (stage.routes.length === 0) throw new Error(`stage ${stage.id} declares no route, so the run has nowhere to go`);
  if (chosen === undefined || chosen === null) {
    if (stage.routes.length === 1) return stage.routes[0]!;
    throw new Error(`stage ${stage.id} declares several routes (${declared}) and its Worker chose none`);
  }
  const route = chosenRoute(stage, chosen);
  if (route === null)
    throw new Error(
      `route ${typeof chosen === "string" ? chosen : JSON.stringify(chosen)} is not a route of stage ${stage.id} (${declared})`,
    );
  return route;
}

/** Where a declared route leads. A target that is neither a leaf stage nor a terminal outcome throws. */
export function nextOf(bp: Blueprint, route: BlueprintRoute, parent: string | null = null): Next {
  if (parent === null && bp.mergeActions?.has(route.to)) return { kind: "terminal", outcome: "merge" };
  const next = ofsTarget(bp.stages, route.to, parent);
  if (next) return next;
  throw new Error(`route to ${route.to} leads to no leaf stage or terminal outcome`);
}

/** OFS outcomes with a matching sibling stage take that stage; `end` always completes the scope. */
export function ofsTarget(stages: ReadonlyMap<string, FlatStage>, target: string, parent: string | null): Next | null {
  if (target === "end") return { kind: "terminal", outcome: "done" };
  if (stages.get(target)?.parent === parent) return { kind: "stage", id: target };
  if (target === "escalated" || target === "rejected") return { kind: "terminal", outcome: target };
  return null;
}

/** What `assignStage` reads of a definition. */
export type Assignable = Pick<Config, "workers" | "skills" | "workerDefaults">;

/**
 * The kind of result a stage writes, which is the kind of work its Worker's role stands for: a `triage` result decides
 * what happens to the ticket, a `plan` result is a plan, an `implement` result is a committed change, a `verify` result
 * is a verdict, and a `stage` result only reports. `grade` belongs to the core's Grading phase, never to a stage.
 */
export type ResultKind =
  | "triage"
  | "plan"
  | "implement"
  | "verify"
  | "grade"
  | "risk"
  | "stage"
  | "transition"
  | "followup";

const ROLE_KIND: Readonly<Record<string, ResultKind>> = {
  foreman: "triage",
  triage: "triage",
  spec: "plan",
  implement: "implement",
  verify: "verify",
};

/** The kind of result produced by a stage assigned a Worker with `workerRole`. */
export function roleKind(workerRole: string | undefined): ResultKind {
  return ROLE_KIND[workerRole ?? ""] ?? "stage";
}

export const SCOPE_START_ROLE = "scope-start";

export function isTransitionRole(role: string | null | undefined): boolean {
  return role === RECORD_ROLE.transition || role === SCOPE_START_ROLE;
}

/** The Scope whose driver would choose this Step's Transition, or run its Stage inline. */
export function scopeForStep(bp: Blueprint, state: string, role?: string | null): string | null {
  if (role === RECORD_ROLE.followup) return null;
  return role === SCOPE_START_ROLE ? state : (bp.stages.get(state)?.parent ?? null);
}

export function scopeWorker(bp: Blueprint, scope: string | null): string | undefined {
  return scope === null ? bp.worker : bp.stages.get(scope)?.worker;
}

/** The `role` a step records, and a run record names, for each kind of result. */
export const RECORD_ROLE: Readonly<Record<ResultKind, string>> = {
  triage: "triage",
  plan: "planner",
  implement: "coder",
  verify: "verifier",
  grade: "grade",
  risk: "risk",
  stage: "worker",
  transition: "foreman",
  followup: "foreman-follow-up",
};

/** The Worker, Runner, Skills and settings a stage runs with. `worker` is null for core Grading. */
export interface StageAssignment {
  stage: string;
  worker: string | null;
  /** The Worker's `workerRole`; custom when the stage has no Worker. */
  workerRole: string;
  kind: ResultKind;
  runner: string;
  model: string;
  provider: Harness;
  effort?: string;
  /** Every Skill the stage's sandbox gets: the repo-wide ones, the Worker's own, then those the stage and its Worker reference. */
  skills: Array<string>;
  /** The Skills the stage and its Worker name: the ones the prompt tells the Worker to use. */
  referencedSkills: Array<string>;
}

export function assignStage(cfg: Assignable, stage: FlatStage): StageAssignment {
  const workerName = stage.worker ?? null;
  const worker = workerName === null ? undefined : cfg.workers.get(workerName);
  if (workerName !== null && worker === undefined)
    throw new Error(`stage ${stage.id} names worker ${workerName}, which the definition does not have`);
  const a = assignment(cfg, stage.id, worker, {
    runner: stage.runner,
    referenced: stage.skills,
  });
  return stage.scopeStart ? { ...a, kind: "stage" } : a;
}

/** The grading phase's state: a core phase between verification and the PR, never a stage of the blueprint. */
export const GRADE_STATE = "GRADE";

/** What a step in `state` runs with: the Grading phase's judge or the blueprint Stage of that ID. */
export function assignmentFor(
  cfg: Assignable & Pick<Config, "blueprint" | "scorerDefaults"> & Partial<Pick<Config, "riskReview">>,
  state: string,
  role?: string | null,
): StageAssignment {
  if (isTransitionRole(role) || role === RECORD_ROLE.followup) {
    const bp = cfg.blueprint;
    const name = bp ? scopeWorker(bp, scopeForStep(bp, state, role)) : undefined;
    const driver = name === undefined ? undefined : cfg.workers.get(name);
    if (!driver) throw new Error("the Scope has no Worker to pick the Transition");
    return { ...assignment(cfg, state, driver, {}), kind: role === RECORD_ROLE.followup ? "followup" : "transition" };
  }
  if (state === GRADE_STATE) return assignGrader(cfg);
  if (state === "OPEN_PR" && cfg.riskReview) {
    const { provider, model } = cfg.riskReview;
    return { ...assignGrader(cfg), stage: state, kind: "risk", provider, model };
  }
  if (cfg.blueprint === null) throw new Error("the definition declares no blueprint stages");
  return assignStage(cfg, stageOf(cfg.blueprint, state));
}

/** Grading uses the core prompt and the factory's scorer defaults. */
export function assignGrader(cfg: Pick<Config, "scorerDefaults">): StageAssignment {
  return {
    stage: GRADE_STATE,
    worker: null,
    workerRole: "custom",
    kind: "grade",
    provider: "claude",
    ...cfg.scorerDefaults,
    skills: [],
    referencedSkills: [],
  };
}

function assignment(
  cfg: Assignable,
  stage: string,
  worker: Worker | undefined,
  own: { runner?: string | undefined; referenced?: Array<string> },
): StageAssignment {
  const defaults = cfg.workerDefaults;
  const repo = cfg.skills.map((s) => s.name);
  const local = worker?.skills.map((s) => s.name) ?? [];
  const referenced = [...new Set([...(own.referenced ?? []), ...(worker?.referencedSkills ?? [])])];
  const known = new Set([...repo, ...local]);
  for (const name of referenced) {
    if (!known.has(name))
      throw new Error(`stage ${stage} references skill ${name}, which no skills/ or worker folder holds`);
  }
  const workerRole = worker?.workerRole ?? "custom";
  const effort = worker?.inherits.effort === false ? worker.effort : (worker?.effort ?? defaults.effort);
  return {
    stage,
    worker: worker?.name ?? null,
    workerRole,
    kind: ROLE_KIND[workerRole] ?? "stage",
    runner: own.runner ?? worker?.runner ?? defaults.runner,
    model: worker?.model ?? defaults.model,
    provider: worker?.provider ?? defaults.provider,
    ...(effort ? { effort } : {}),
    skills: [...new Set([...repo, ...local, ...referenced])],
    referencedSkills: referenced,
  };
}
