/**
 * A small executable semantics for Open Factory Spec routing, written independently of the Engine as a test oracle.
 *
 * This module has no database, clock, sandbox, Harness or Code host dependency, and nothing in the core imports it. It
 * specifies the observable routing contract in docs/formal-semantics.md; test/formal-semantics.test.ts checks the
 * Engine's pure helpers against it over bounded exhaustive domains.
 */

export interface SemanticRoute {
  to: string;
}

export interface SemanticStage {
  id: string;
  parent: string | null;
  routes: ReadonlyArray<SemanticRoute>;
}

export interface SemanticBlueprint {
  stages: ReadonlyMap<string, SemanticStage>;
  mergeActions?: ReadonlySet<string>;
}

/** The run fields the routing contract observes. Every other run field is outside the quotient. */
export interface SemanticRun {
  stage: SemanticStage;
  headSha: string | null;
  baseSha: string | null | undefined;
  verdict: { verdict: unknown; commitSha: unknown } | null;
  /** Whether the run holds an unaided attachment, which sends a delivered run to Grading before OPEN_PR. */
  unaided: boolean;
}

export type SemanticError = { kind: "error"; reason: string };

export type SemanticTarget =
  | { kind: "stage"; id: string }
  | { kind: "terminal"; outcome: "done" | "merge" | "escalated" | "rejected" };

export type Delivery = "OPEN_PR" | "GRADE" | "ESCALATED";

export type SemanticResult =
  | { kind: "stage"; id: string }
  | { kind: "scope-return"; parent: string }
  | { kind: "terminal"; outcome: "ESCALATED" | "REJECTED" }
  | { kind: "deliver"; next: "OPEN_PR" | "GRADE"; mergeAction: string | null }
  | SemanticError;

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** Select exactly one declared route. A singleton route is the only implicit choice. */
export function selectSemanticRoute(
  stage: Pick<SemanticStage, "id" | "routes">,
  chosen: unknown,
): SemanticRoute | SemanticError {
  const declared = stage.routes.map((route) => route.to).join(", ");
  if (stage.routes.length === 0)
    return { kind: "error", reason: `stage ${stage.id} declares no route, so the run has nowhere to go` };
  if (chosen === undefined || chosen === null) {
    const [only] = stage.routes;
    if (stage.routes.length === 1 && only !== undefined) return only;
    return {
      kind: "error",
      reason: `stage ${stage.id} declares several routes (${declared}) and its Worker chose none`,
    };
  }
  const shown = typeof chosen === "string" ? chosen : JSON.stringify(chosen);
  const route = typeof chosen === "string" ? stage.routes.find((candidate) => candidate.to === chosen) : undefined;
  return route ?? { kind: "error", reason: `route ${shown} is not a route of stage ${stage.id} (${declared})` };
}

/** Resolve a route target in the current Scope. Resolution is Scope-local and fails closed. */
export function resolveSemanticTarget(
  blueprint: SemanticBlueprint,
  route: SemanticRoute,
  parent: string | null,
): SemanticTarget | SemanticError {
  if (parent === null && blueprint.mergeActions?.has(route.to) === true) return { kind: "terminal", outcome: "merge" };
  if (route.to === "end") return { kind: "terminal", outcome: "done" };
  if (blueprint.stages.get(route.to)?.parent === parent) return { kind: "stage", id: route.to };
  if (route.to === "escalated" || route.to === "rejected") return { kind: "terminal", outcome: route.to };
  return { kind: "error", reason: `route to ${route.to} leads to no leaf stage or terminal outcome` };
}

/**
 * The root delivery guardrail as one conjunction: a head commit that differs from the base, a well-formed head, and a
 * passing verdict that names exactly that head.
 */
export function deliveryObservation(run: Pick<SemanticRun, "headSha" | "baseSha" | "verdict" | "unaided">): Delivery {
  const deliverable =
    run.headSha !== null &&
    run.headSha !== run.baseSha &&
    COMMIT_SHA.test(run.headSha) &&
    run.verdict?.verdict === "pass" &&
    run.verdict.commitSha === run.headSha;
  if (!deliverable) return "ESCALATED";
  return run.unaided ? "GRADE" : "OPEN_PR";
}

/** One routing step: select, resolve, then apply the terminal rules. This is the relation without its effects. */
export function applySemanticRoute(blueprint: SemanticBlueprint, run: SemanticRun, chosen: unknown): SemanticResult {
  const route = selectSemanticRoute(run.stage, chosen);
  if ("kind" in route) return route;
  const target = resolveSemanticTarget(blueprint, route, run.stage.parent);
  if (target.kind === "error" || target.kind === "stage") return target;
  if (target.outcome === "rejected") return { kind: "terminal", outcome: "REJECTED" };
  if (target.outcome === "escalated") return { kind: "terminal", outcome: "ESCALATED" };
  if (run.stage.parent !== null) return { kind: "scope-return", parent: run.stage.parent };
  const delivery = deliveryObservation(run);
  if (delivery === "ESCALATED") return { kind: "terminal", outcome: "ESCALATED" };
  return { kind: "deliver", next: delivery, mergeAction: target.outcome === "merge" ? route.to : null };
}

/**
 * Run a finite choice trace. Terminal, scope-return and error observations absorb the rest of the trace: the routing
 * relation is not defined past them, so the result is the first such observation, or the Stage the trace ends on.
 */
export function runSemanticTrace(
  blueprint: SemanticBlueprint,
  run: SemanticRun,
  choices: ReadonlyArray<unknown>,
): SemanticResult {
  return choices.reduce<SemanticResult>(
    (observation, chosen) => {
      if (observation.kind !== "stage") return observation;
      const stage = blueprint.stages.get(observation.id);
      if (stage === undefined) return { kind: "error", reason: `no stage ${observation.id}` };
      return applySemanticRoute(blueprint, { ...run, stage }, chosen);
    },
    { kind: "stage", id: run.stage.id },
  );
}
