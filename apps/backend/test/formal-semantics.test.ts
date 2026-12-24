/**
 * Conformance of the Engine's pure routing and delivery helpers to the reference semantics in
 * src/transition-semantics.ts (docs/formal-semantics.md). Each check enumerates a bounded domain exhaustively, so a
 * failure names one concrete counterexample in its assertion label.
 */
import { describe, expect, test } from "vitest";

import { nextOf, selectRoute } from "../src/blueprint.js";
import type { Blueprint, FlatStage } from "../src/config.js";
import { deliveryDecision } from "../src/guardrails.js";
import {
  applySemanticRoute,
  deliveryObservation,
  resolveSemanticTarget,
  runSemanticTrace,
  selectSemanticRoute,
} from "../src/transition-semantics.js";
import type { SemanticBlueprint, SemanticRoute, SemanticRun, SemanticStage } from "../src/transition-semantics.js";

// ---- Bounded domains ------------------------------------------------------------------------------------------------

/** Route targets: two ordinary Stages, the three outcomes, a merge action and an undeclared name. */
const TARGETS = ["a", "b", "end", "escalated", "rejected", "m", "zz"] as const;
/** Worker choices: absent, null, every target, and two values of the wrong type. */
const CHOICES: ReadonlyArray<unknown> = [undefined, null, ...TARGETS, 1, {}];
/** Every ordered route list of length at most 2 over TARGETS, duplicates included: 1 + 7 + 49 lists. */
const ROUTE_LISTS: ReadonlyArray<ReadonlyArray<SemanticRoute>> = [
  [],
  ...TARGETS.map((to) => [{ to }]),
  ...TARGETS.flatMap((first) => TARGETS.map((second) => [{ to: first }, { to: second }])),
];
/** Where an optional Stage sits: absent, at the root, or inside Scope `a`. */
const PLACEMENTS = [undefined, null, "a"] as const;

/**
 * Every containment structure over Stage `a` (always at the root) and the optional Stages `b`, `rejected` and
 * `escalated`. Stages named like an outcome are legal (only `start`, `end` and `foreman` are reserved), so they exercise
 * sibling precedence.
 */
const STRUCTURES: ReadonlyArray<ReadonlyArray<{ id: string; parent: string | null }>> = PLACEMENTS.flatMap((bAt) =>
  PLACEMENTS.flatMap((rejected) =>
    PLACEMENTS.map((escalated) =>
      [
        { id: "a", parent: null },
        { id: "b", parent: bAt },
        { id: "rejected", parent: rejected },
        { id: "escalated", parent: escalated },
      ].flatMap(({ id, parent }) => (parent === undefined ? [] : [{ id, parent }])),
    ),
  ),
);

interface Case {
  label: string;
  model: SemanticBlueprint;
  production: Blueprint;
  stage: SemanticStage;
  productionStage: FlatStage;
  chosen: unknown;
}

function flatStage(stage: SemanticStage): FlatStage {
  return {
    id: stage.id,
    label: stage.id,
    parent: stage.parent,
    routes: stage.routes.map(({ to }) => ({ to, when: "" })),
    skills: [],
    goalRounds: false,
    reworkLimit: null,
  };
}

/**
 * The routing domain. Only the current Stage's routes vary: neither `selectRoute` nor `nextOf` reads another Stage's
 * routes (the frame lemma in docs/formal-semantics.md), so the other Stages declare none.
 */
function* routingCases(): Generator<Case> {
  for (const structure of STRUCTURES) {
    for (const current of structure) {
      for (const routes of ROUTE_LISTS) {
        for (const merge of [false, true]) {
          const stages = structure.map((entry) =>
            entry.id === current.id ? { ...entry, routes } : { ...entry, routes: [] },
          );
          const model: SemanticBlueprint = {
            stages: new Map(stages.map((entry) => [entry.id, entry])),
            ...(merge ? { mergeActions: new Set(["m"]) } : {}),
          };
          const flat = new Map(stages.map((entry) => [entry.id, flatStage(entry)]));
          const production: Blueprint = {
            mergeActions: new Map(merge ? [["m", []]] : []),
            worker: "foreman",
            entry: "a",
            stages: flat,
            order: [...flat.keys()],
          };
          const stage = model.stages.get(current.id)!;
          for (const chosen of CHOICES) {
            const shape = structure.map((entry) => `${entry.id}@${entry.parent ?? "root"}`).join(",");
            yield {
              label: `[${shape}] merge=${merge} stage=${current.id} routes=[${routes.map((route) => route.to).join(",")}] chose=${JSON.stringify(chosen) ?? "undefined"}`,
              model,
              production,
              stage,
              productionStage: flat.get(current.id)!,
              chosen,
            };
          }
        }
      }
    }
  }
}

type Outcome = { ok: unknown } | { error: string };

function attempt(fn: () => unknown): Outcome {
  try {
    return { ok: fn() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** The production step's pure part: `Engine.pick` without its escalation effect. */
function productionPick(kase: Case): Outcome {
  return attempt(() => {
    const route = selectRoute(kase.productionStage, kase.chosen);
    return { to: route.to, next: nextOf(kase.production, route, kase.productionStage.parent) };
  });
}

function modelPick(kase: Case): Outcome {
  const route = selectSemanticRoute(kase.stage, kase.chosen);
  if ("kind" in route) return { error: route.reason };
  const next = resolveSemanticTarget(kase.model, route, kase.stage.parent);
  return next.kind === "error" ? { error: next.reason } : { ok: { to: route.to, next } };
}

// The delivery domain. The guardrail compares SHAs only by equality and a format test, so two well-formed SHAs, one
// malformed value and null cover every equality pattern among head, base and verdict commit (data independence).
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const BAD = "not-a-sha";
const HEADS = [null, H1, H2, BAD] as const;
const BASES = [undefined, null, H1, H2, BAD] as const;
const VERDICTS: ReadonlyArray<{ verdict: unknown; commitSha: unknown } | null> = [
  null,
  ...["pass", "fail", "PASS", undefined].flatMap((verdict) =>
    [H1, H2, BAD, undefined, 1].map((commitSha) => ({ verdict, commitSha })),
  ),
];

interface DeliveryCase {
  label: string;
  run: Pick<SemanticRun, "headSha" | "baseSha" | "verdict" | "unaided">;
}

function* deliveryCases(): Generator<DeliveryCase> {
  for (const headSha of HEADS)
    for (const baseSha of BASES)
      for (const verdict of VERDICTS)
        for (const unaided of [false, true])
          yield {
            label: JSON.stringify({ headSha, baseSha: baseSha ?? `${baseSha}`, verdict, unaided }),
            run: { headSha, baseSha, verdict, unaided },
          };
}

function productionRun(run: DeliveryCase["run"], extra: Record<string, unknown> = {}) {
  return {
    ...extra,
    head_sha: run.headSha,
    ...(run.baseSha === undefined ? {} : { base_sha: run.baseSha }),
    verdict: run.verdict === null ? null : { verdict: run.verdict.verdict, commit_sha: run.verdict.commitSha },
  };
}

// ---- Conformance (H1, H3) -------------------------------------------------------------------------------------------

describe("the Engine's pure routing helpers conform to the reference semantics", () => {
  test("route selection and Scope-local resolution agree on every bounded case, error text included", () => {
    const cases = [...routingCases()];
    const mismatches = cases.flatMap((kase) => {
      const production = JSON.stringify(productionPick(kase));
      const model = JSON.stringify(modelPick(kase));
      return production === model ? [] : [`${kase.label}: production ${production}, model ${model}`];
    });
    // 27 structures hold 81 Stages in all (`a` in each, every optional Stage in 18).
    expect(cases.length).toBe(81 * ROUTE_LISTS.length * 2 * CHOICES.length);
    expect(mismatches.slice(0, 5)).toEqual([]);
  });

  test("the delivery guardrail agrees with the reference conjunction on every bounded case", () => {
    const cases = [...deliveryCases()];
    const mismatches = cases.filter(
      (kase) =>
        (deliveryDecision(productionRun(kase.run)).kind === "deliver") !==
        (deliveryObservation(kase.run) !== "ESCALATED"),
    );
    expect(cases.length).toBe(4 * 5 * 21 * 2);
    expect(mismatches.map((kase) => kase.label)).toEqual([]);
  });

  test("H3: the production guardrail never delivers without a change and a passing verdict on exactly its head", () => {
    const violations = [...deliveryCases()].filter(({ run }) => {
      if (deliveryDecision(productionRun(run)).kind !== "deliver") return false;
      return !(
        run.headSha !== null &&
        run.headSha !== run.baseSha &&
        run.verdict?.verdict === "pass" &&
        run.verdict.commitSha === run.headSha
      );
    });
    expect(violations).toEqual([]);
  });
});

// ---- Laws of the relation -------------------------------------------------------------------------------------------

describe("the reference semantics satisfies its laws", () => {
  test("singleton identity: a one-route Stage selects the same route with no choice and with its only target", () => {
    const failures = [...routingCases()]
      .filter((kase) => kase.stage.routes.length === 1 && kase.chosen === undefined)
      .filter(
        (kase) =>
          selectSemanticRoute(kase.stage, undefined) !== selectSemanticRoute(kase.stage, kase.stage.routes[0]!.to),
      );
    expect(failures.map((kase) => kase.label)).toEqual([]);
  });

  test("no guessing: several routes and no choice is always an error", () => {
    const guesses = [...routingCases()]
      .filter((kase) => kase.stage.routes.length > 1 && (kase.chosen === undefined || kase.chosen === null))
      .filter((kase) => !("kind" in selectSemanticRoute(kase.stage, kase.chosen)));
    expect(guesses.map((kase) => kase.label)).toEqual([]);
  });

  test("Scope locality: a resolved Stage always shares the current Stage's parent", () => {
    const leaks = [...routingCases()].filter((kase) => {
      const result = applySemanticRoute(kase.model, runAt(kase.stage), kase.chosen);
      return result.kind === "stage" && kase.model.stages.get(result.id)?.parent !== kase.stage.parent;
    });
    expect(leaks.map((kase) => kase.label)).toEqual([]);
  });

  test("delivery gating: every merge and root end route reaches delivery only through the guardrail", () => {
    const ungated = [...routingCases()].filter((kase) => {
      const result = applySemanticRoute(kase.model, runAt(kase.stage, { verdict: null }), kase.chosen);
      return result.kind === "deliver";
    });
    expect(ungated.map((kase) => kase.label)).toEqual([]);
  });

  test("terminal absorption: choices after a terminal observation change nothing", () => {
    const stages = new Map<string, SemanticStage>([
      ["plan", { id: "plan", parent: null, routes: [{ to: "verify" }] }],
      ["verify", { id: "verify", parent: null, routes: [{ to: "end" }, { to: "plan" }, { to: "rejected" }] }],
    ]);
    const bp: SemanticBlueprint = { stages };
    const start = runAt(stages.get("plan")!);
    const prefix = [undefined, "rejected"];
    const expected = runSemanticTrace(bp, start, prefix);
    const suffixes = CHOICES.flatMap((first) => CHOICES.map((second) => [first, second]));
    expect(expected).toEqual({ kind: "terminal", outcome: "REJECTED" });
    expect(
      suffixes.filter((suffix) => runSemanticTrace(bp, start, [...prefix, ...suffix]).kind !== "terminal"),
    ).toEqual([]);
  });
});

// ---- Hyperproperty (H2) ---------------------------------------------------------------------------------------------

describe("noninterference of unobserved run fields (self-composition)", () => {
  test("two runs equal on head, base and verdict get the same delivery decision whatever else differs", () => {
    const left = { state: "verify", fix_attempts: 0, feedback: null, issue_ref: "o/r#1" };
    const right = { state: "implement", fix_attempts: 7, feedback: { reason: "x" }, issue_ref: "o/r#2" };
    const differing = [...deliveryCases()].filter(({ run }) => {
      const leftDecision = deliveryDecision(productionRun(run, left));
      const verdict =
        run.verdict === null
          ? null
          : { verdict: run.verdict.verdict, commit_sha: run.verdict.commitSha, tamper_check: "dirty", summary: "s" };
      const rightDecision = deliveryDecision({ ...productionRun(run, right), verdict });
      return JSON.stringify(leftDecision) !== JSON.stringify(rightDecision);
    });
    expect(differing.map((kase) => kase.label)).toEqual([]);
  });
});

// ---- Experiments: competing models (H5) -----------------------------------------------------------------------------

/**
 * Plausible alternative semantics a reader might assume. Each is refuted by the production helpers on at least one
 * bounded case, and the test reports the first such case: the smallest experiment that eliminates the family.
 */
const COMPETITORS: ReadonlyArray<{ name: string; pick: (kase: Case) => Outcome }> = [
  {
    name: "a missing choice takes the first route",
    pick: (kase) =>
      (kase.chosen === undefined || kase.chosen === null) && kase.stage.routes.length > 1
        ? modelPick({ ...kase, chosen: kase.stage.routes[0]!.to })
        : modelPick(kase),
  },
  {
    name: "outcomes take precedence over sibling Stages of the same name",
    pick: (kase) => {
      const route = selectSemanticRoute(kase.stage, kase.chosen);
      if ("kind" in route) return { error: route.reason };
      if (route.to === "escalated" || route.to === "rejected")
        return { ok: { to: route.to, next: { kind: "terminal", outcome: route.to } } };
      return modelPick(kase);
    },
  },
  {
    name: "a target resolves to any Stage of the Blueprint, not only a sibling",
    pick: (kase) => {
      const route = selectSemanticRoute(kase.stage, kase.chosen);
      if ("kind" in route) return { error: route.reason };
      const outcome = modelPick(kase);
      if ("error" in outcome && kase.model.stages.has(route.to))
        return { ok: { to: route.to, next: { kind: "stage", id: route.to } } };
      return outcome;
    },
  },
  {
    name: "merge actions resolve inside nested Scopes too",
    pick: (kase) => {
      const route = selectSemanticRoute(kase.stage, kase.chosen);
      if ("kind" in route) return { error: route.reason };
      if (kase.model.mergeActions?.has(route.to) === true)
        return { ok: { to: route.to, next: { kind: "terminal", outcome: "merge" } } };
      return modelPick(kase);
    },
  },
];

describe("experiments eliminate competing routing models", () => {
  test.each(COMPETITORS)("refuted: $name", ({ pick }) => {
    const witness = [...routingCases()].find(
      (kase) => JSON.stringify(pick(kase)) !== JSON.stringify(productionPick(kase)),
    );
    expect(witness?.label).toBeDefined();
  });

  test("refuted: a passing verdict on any commit delivers (the verdict is not bound to the head)", () => {
    const witness = [...deliveryCases()].find(
      ({ run }) =>
        run.headSha === H1 &&
        run.baseSha === H2 &&
        run.verdict?.verdict === "pass" &&
        deliveryDecision(productionRun(run)).kind !== "deliver",
    );
    expect(witness?.run.verdict?.commitSha).not.toBe(H1);
  });
});

function runAt(stage: SemanticStage, fields: Partial<SemanticRun> = {}): SemanticRun {
  return {
    stage,
    headSha: H1,
    baseSha: H2,
    verdict: { verdict: "pass", commitSha: H1 },
    unaided: false,
    ...fields,
  };
}
