/**
 * The blueprint graph and what each stage runs with: the stage a route leads to, the route a Worker chose, and the
 * Worker, Runner, Skills and settings of a stage. Every lookup fails closed: a stage, Worker, Runner or Skill the definition does
 * not declare throws, and a value that matches no declared route chooses nothing.
 */
import { GATE_WAIT_PREFIX } from "@factory/api/run-states";

import type { Blueprint, BlueprintRoute, Config, FlatStage, Harness, StagePrompt, Worker } from "./config.js";

/** The outcomes a route may end a run with, besides a stage (validated on load: validate.ts). */
export const TERMINAL_OUTCOMES: ReadonlyArray<string> = ["done", "escalated", "rejected"];

export function isTerminalOutcome(id: string): boolean {
  return TERMINAL_OUTCOMES.includes(id);
}

/** A stage as the definition declares it, before it is flattened. */
export type RawStage = Record<string, any>;

/**
 * One stage of a blueprint: a group (it holds child stages) or a leaf (a stage a run can be in). A leaf's `id` is its dot path,
 * so it is the one the routes name.
 */
export interface StageNode {
  id: string;
  /** The stage's own ID, as the definition writes it. */
  leafId: string;
  /** The parent group's ID; null at the top level. */
  parent: string | null;
  group: boolean;
  /** The declaration this node came from, unchanged. */
  raw: RawStage;
}

/**
 * Every stage of a blueprint in declaration order, each group before its children (depth first). A repeated ID is listed each
 * time it is declared, so the validator can report it.
 */
export function stageNodes(rawStages: ReadonlyArray<RawStage>, parent: string | null = null): Array<StageNode> {
  return rawStages.flatMap((raw) => {
    const id = parent === null ? String(raw.id) : `${parent}.${raw.id}`;
    const group = Array.isArray(raw.stages) && raw.stages.length > 0;
    const node: StageNode = { id, leafId: String(raw.id), parent, group, raw };
    return group ? [node, ...stageNodes(raw.stages, id)] : [node];
  });
}

/** The bounds of a Stage's `rework_limit`; factory.schema.json (stage) holds the same values. */
const REWORK_LIMIT_MIN = 1;
const REWORK_LIMIT_MAX = 10;

/** The error for a Stage whose `rework_limit` is not a whole number in its bounds; null when it sets none or a valid one. */
export function reworkLimitProblem(id: string, raw: RawStage): string | null {
  const value = raw.rework_limit;
  if (value === undefined || (Number.isInteger(value) && value >= REWORK_LIMIT_MIN && value <= REWORK_LIMIT_MAX))
    return null;
  return `blueprint stage '${id}': rework_limit must be an integer from ${REWORK_LIMIT_MIN} to ${REWORK_LIMIT_MAX}, got ${JSON.stringify(value)}`;
}

/** The Stage's rework limit, or null when it sets none. A value the schema refuses throws, so a bad limit never loads as none. */
export function reworkLimitOf(id: string, raw: RawStage): number | null {
  const problem = reworkLimitProblem(id, raw);
  if (problem !== null) throw new Error(problem);
  return raw.rework_limit ?? null;
}

/** The approval request kinds a stage may make (GLOSSARY.md, Approval request). */
export const APPROVAL_KINDS: ReadonlyArray<string> = ["content", "tool use", "stage move"];

/** Where an approved or declined request of each kind leads: the blueprint's `approvals` map. */
export type ApprovalRoutes = Partial<Record<string, { approve?: string; decline?: string }>>;

const APPROVAL_OUTCOMES = ["approve", "decline"] as const;

/** Validation problems on `blueprint.approvals`, checked against the blueprint's declared leaf stages and terminal outcomes. */
export function approvalRouteProblems(leafIds: ReadonlySet<string>, raw: unknown): Array<string> {
  if (raw === undefined) return [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return ["blueprint.approvals must be an object keyed by approval kind"];
  }
  const problems: Array<string> = [];
  for (const [kind, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!APPROVAL_KINDS.includes(kind)) {
      problems.push(
        `blueprint.approvals: unknown approval kind '${kind}' (expected one of: ${APPROVAL_KINDS.join(", ")})`,
      );
      continue;
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`blueprint.approvals['${kind}'] must be an object with approve/decline targets`);
      continue;
    }
    for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
      if (!APPROVAL_OUTCOMES.includes(key as (typeof APPROVAL_OUTCOMES)[number])) {
        problems.push(`blueprint.approvals['${kind}']: unknown key '${key}' (expected approve or decline)`);
        continue;
      }
      if (typeof value !== "string" || (!leafIds.has(value) && !isTerminalOutcome(value))) {
        problems.push(
          `blueprint.approvals['${kind}'].${key} target '${String(value)}' does not match any declared stage or terminal outcome`,
        );
      }
    }
  }
  return problems;
}

/** Parse and validate `blueprint.approvals` on definition load; throws on unknown kinds or undeclared targets. */
export function approvalRoutesOf(stages: ReadonlyMap<string, FlatStage>, raw: unknown): ApprovalRoutes {
  const leafIds = new Set(stages.keys());
  const problems = approvalRouteProblems(leafIds, raw);
  if (problems.length > 0) throw new Error(problems[0]);
  if (raw === undefined) return {};
  const out: ApprovalRoutes = {};
  for (const [kind, entry] of Object.entries(raw as Record<string, Record<string, string>>)) {
    out[kind] = {
      ...(entry.approve !== undefined ? { approve: entry.approve } : {}),
      ...(entry.decline !== undefined ? { decline: entry.decline } : {}),
    };
  }
  return out;
}

/**
 * Where an approved request of `kind` leads, or null when the map names no route for that kind. A kind the blueprint does not
 * know, or a target that is no declared stage or terminal outcome, throws.
 */
export function approvedRoute(bp: Blueprint, approvals: ApprovalRoutes, kind: string): Next | null {
  if (!APPROVAL_KINDS.includes(kind))
    throw new Error(`approval kind ${kind} is not one of ${APPROVAL_KINDS.join(", ")}`);
  const target = approvals[kind]?.approve;
  if (target === undefined) return null;
  return nextOf(bp, { to: target, when: `an approved ${kind} request` });
}

/**
 * Where a declined request of `kind` leads, or null when the map names no route for that kind (default: the asking Stage).
 * A kind the blueprint does not know, or a target that is no declared stage or terminal outcome, throws.
 */
export function declinedRoute(bp: Blueprint, approvals: ApprovalRoutes, kind: string): Next | null {
  if (!APPROVAL_KINDS.includes(kind))
    throw new Error(`approval kind ${kind} is not one of ${APPROVAL_KINDS.join(", ")}`);
  const target = approvals[kind]?.decline;
  if (target === undefined) return null;
  return nextOf(bp, { to: target, when: `a declined ${kind} request` });
}

/** The wait a run is in while it waits at the gate Stage `id` for a person's route choice or reply. */
export function gateWaitOf(id: string): string {
  return `${GATE_WAIT_PREFIX}${id}`;
}

/** The gate Stage a wait state belongs to; null for any state that is no gate's wait. */
export function gateOfWait(state: string): string | null {
  return state.startsWith(GATE_WAIT_PREFIX) ? state.slice(GATE_WAIT_PREFIX.length) : null;
}

/** The state a route into a Stage enters: the gate's wait for a gate, the Stage's own ID otherwise. */
export function stateOfTarget(bp: Blueprint, id: string): string {
  return bp.stages.get(id)?.kind === "gate" ? gateWaitOf(id) : id;
}

/** The wait states of the blueprint's gates, one per gate Stage. */
export function gateWaitStates(bp: Blueprint | null): Array<string> {
  return [...(bp?.stages.values() ?? [])].flatMap((s) => (s.kind === "gate" ? [gateWaitOf(s.id)] : []));
}

/**
 * What a Run Thread and the dashboard show of a gate: its label, the instructions its stages/<id>.md (or inline prompt)
 * give (empty when it gives none), and its routes. Null for a Stage that is no gate.
 */
export interface GateView {
  label: string;
  instructions: string;
  routes: Array<BlueprintRoute>;
}

export function gateView(
  cfg: { blueprint?: Blueprint | null; stages?: ReadonlyMap<string, StagePrompt> },
  id: string,
): GateView | null {
  const stage = cfg.blueprint?.stages.get(id);
  if (!stage || stage.kind !== "gate") return null;
  const file: StagePrompt | undefined = cfg.stages?.get(id);
  return { label: stage.label, instructions: file?.body ?? stage.prompt ?? "", routes: stage.routes };
}

/** Where a route leads: a leaf stage (by dot-path ID) or a terminal outcome. */
export type Next = { kind: "stage"; id: string } | { kind: "terminal"; outcome: string };

/** The leaf stage with this dot-path ID. A parent group is not a stage a run can be in. */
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
  if (bp.format === "0.1") {
    const next = ofsTarget(bp.stages, route.to, parent);
    if (next) return next;
  } else {
    if (isTerminalOutcome(route.to)) return { kind: "terminal", outcome: route.to };
    if (bp.stages.has(route.to)) return { kind: "stage", id: route.to };
  }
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
export type Assignable = Pick<Config, "workers" | "stages" | "skills" | "workerDefaults">;

/**
 * The kind of result a stage writes, which is the kind of work its Worker's role stands for: a `triage` result decides
 * what happens to the ticket, a `plan` result is a plan, an `implement` result is a committed change, a `verify` result
 * is a verdict, and a `stage` result only reports. `grade` belongs to the core's Grading phase, never to a stage.
 */
export type ResultKind = "triage" | "plan" | "implement" | "verify" | "grade" | "stage" | "transition" | "followup";

const ROLE_KIND: Readonly<Record<string, ResultKind>> = {
  foreman: "triage",
  triage: "triage",
  spec: "plan",
  implement: "implement",
  verify: "verify",
  FOREMAN: "triage",
  TRIAGE: "triage",
  SPEC: "plan",
  IMPLEMENT: "implement",
  REVIEW: "verify",
  GRADER: "grade",
  CUSTOM: "stage",
};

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
  grade: "grader",
  stage: "worker",
  transition: "foreman",
  followup: "foreman-follow-up",
};

/** The Worker, Runner, Skills and settings a stage runs with. `worker` is null for a stage with no Worker (a gate, or one with neither). */
export interface StageAssignment {
  stage: string;
  worker: string | null;
  /** The Worker's `workerRole`; CUSTOM when the stage has no Worker. */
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

/**
 * The stage's assignment. Its settings follow one precedence: the blueprint entry, then the stage's stages/<id>.md front
 * matter, then the Worker, then `workerDefaults`. The entry and the front matter can name the Worker and the Runner; the
 * Worker and `workerDefaults` hold the model, the Harness and the effort. A stage with no Worker runs on
 * `workerDefaults` and writes a plain `stage` result. Its Skills are the repo-wide skills, then the Worker's own, then
 * every skill the stage and its Worker reference, without duplicates.
 */
export function assignStage(cfg: Assignable, stage: FlatStage): StageAssignment {
  const file = cfg.stages.get(stage.id) ?? cfg.stages.get(stage.leafId);
  const workerName = stage.worker ?? file?.worker ?? null;
  const worker = workerName === null ? undefined : cfg.workers.get(workerName);
  if (workerName !== null && worker === undefined)
    throw new Error(`stage ${stage.id} names worker ${workerName}, which the definition does not have`);
  if (worker?.workerRole === "GRADER")
    throw new Error(
      `stage ${stage.id} names worker ${workerName}, a GRADER: Grading is a core phase after verification, not a stage`,
    );
  const a = assignment(cfg, stage.id, worker, {
    runner: stage.runner ?? file?.runner,
    referenced: [...stage.skills, ...(file?.skills ?? [])],
  });
  // A gate's result only picks a route from the gate's own routes, whatever role its Worker has: never a triage or a verdict.
  return stage.kind === "gate" || stage.scopeStart ? { ...a, kind: "stage" } : a;
}

/** The grading phase's state: a core phase between verification and the PR, never a stage of the blueprint. */
export const GRADE_STATE = "GRADE";

/** What a step in `state` runs with: the Grading phase's judge or the blueprint Stage of that ID. */
export function assignmentFor(
  cfg: Assignable & Pick<Config, "blueprint" | "scorerDefaults">,
  state: string,
  role?: string | null,
): StageAssignment {
  if (isTransitionRole(role) || role === RECORD_ROLE.followup) {
    const bp = cfg.blueprint;
    const name = bp?.format === "0.1" ? scopeWorker(bp, scopeForStep(bp, state, role)) : undefined;
    const driver = name === undefined ? undefined : cfg.workers.get(name);
    if (!driver) throw new Error("the Scope has no Worker to pick the Transition");
    return { ...assignment(cfg, state, driver, {}), kind: role === RECORD_ROLE.followup ? "followup" : "transition" };
  }
  if (state === GRADE_STATE) return assignGrader(cfg);
  if (cfg.blueprint === null) throw new Error("the definition declares no blueprint stages");
  return assignStage(cfg, stageOf(cfg.blueprint, state));
}

/** Grading uses scorerDefaults in OFS 0.1 and the definition's GRADER Worker in v1alpha2. */
export function assignGrader(cfg: Assignable & Pick<Config, "scorerDefaults">): StageAssignment {
  const scorer = cfg.scorerDefaults;
  if (scorer !== null) {
    return {
      stage: GRADE_STATE,
      worker: null,
      workerRole: "CUSTOM",
      kind: "grade",
      provider: "claude",
      ...scorer,
      skills: [],
      referencedSkills: [],
    };
  }
  const graders = [...cfg.workers.values()].filter((w) => w.workerRole === "GRADER");
  if (graders.length !== 1)
    throw new Error(`Grading needs exactly one GRADER Worker; the definition has ${graders.length}`);
  return assignment(cfg, GRADE_STATE, graders[0], {});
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
  const workerRole = worker?.workerRole ?? "CUSTOM";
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
