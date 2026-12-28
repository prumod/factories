import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { load } from "../src/config.js";
import { repoRoot } from "../src/paths.js";
import { assessRisk, mergeRisk } from "../src/risk.js";

const factory = load(join(repoRoot(), ".prumod-factory"));
const policy = JSON.parse(readFileSync(join(repoRoot(), ".pr-risk.json"), "utf8"));
const low = { level: "low", why: "A spelling correction does not change the service." } as const;
const high = { level: "high", why: "A rule that decides delivery changes." } as const;
const ratings = { impact: low, alignment: low, verification: low, rollback: low, detection: low };
function assessment(paths: Array<string>, authors = ["Anthropic"], impact: typeof high | typeof low = low) {
  const evidence = {
    stats: paths.map((path) => `1\t1\t${path}\0`).join(""),
    diff: paths
      .map((path) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-Runnning\n+Running\n`)
      .join(""),
    policy,
    commits: "",
  };
  return assessRisk(
    factory,
    factory.riskReview!,
    "1".repeat(40),
    "2".repeat(40),
    evidence,
    { ...ratings, impact },
    authors,
  );
}

test("the base policy of the factory clears an independent low-risk docs fix only", () => {
  const docs = ["docs/running.md"];
  expect(factory.mergeEnabled).toBe(false);
  expect(assessment(docs)).toMatchObject({ method: "pr-risk", overall: "low", merger: "agent" });
  expect(assessment(docs, ["Google"]).merger).toBe("person");
  expect(assessment(docs, [], low).merger).toBe("person");
  expect(assessment(docs, ["Anthropic"], high).merger).toBe("person");
});

test.each([
  ".pr-risk.json",
  ".prumod-factory/workers/reviewer/worker.md",
  ".prumod-factory/policies/agent-permissions.yaml",
  "apps/backend/src/merge.ts",
  "apps/backend/src/risk.ts",
  "apps/backend/src/steps.ts",
  "deploy/docker-compose.yml",
  ".github/workflows/validate.yml",
  "AGENTS.md",
])("bundling %s with docs never authorizes an agent", (path) => {
  expect(assessment(["docs/running.md", path]).merger).toBe("person");
});

test("generic scoring preserves the upstream weights and bands", () => {
  expect(mergeRisk(ratings)).toBe("low");
  expect(mergeRisk({ ...ratings, alignment: high })).toBe("low");
  expect(mergeRisk({ ...ratings, impact: high })).toBe("medium");
  expect(mergeRisk({ ...ratings, impact: high, verification: high, rollback: high })).toBe("high");
});

test("mergeRisk satisfies totality, monotonicity, and weight-symmetry across all 243 rating combinations", () => {
  const levels = ["low", "medium", "high"] as const;
  const order = { low: 0, medium: 1, high: 2 } as const;
  const rank = (level: (typeof levels)[number]) => order[level];
  const make = (
    impact: (typeof levels)[number],
    verification: (typeof levels)[number],
    rollback: (typeof levels)[number],
    detection: (typeof levels)[number],
    alignment: (typeof levels)[number],
  ) => ({
    impact: { level: impact, why: "test" },
    verification: { level: verification, why: "test" },
    rollback: { level: rollback, why: "test" },
    detection: { level: detection, why: "test" },
    alignment: { level: alignment, why: "test" },
  });

  const combos = levels.flatMap((impact) =>
    levels.flatMap((verification) =>
      levels.flatMap((rollback) =>
        levels.flatMap((detection) =>
          levels.map((alignment) => ({ impact, verification, rollback, detection, alignment })),
        ),
      ),
    ),
  );
  const violations: Array<string> = [];
  for (const combo of combos) {
    const score = mergeRisk(make(combo.impact, combo.verification, combo.rollback, combo.detection, combo.alignment));
    if (!levels.includes(score)) violations.push(`non-level: ${JSON.stringify(combo)}`);
    // Equal-weight symmetry: (impact, verification) both have weight 2; (detection, alignment) both have weight 1.
    const swapIv = mergeRisk(make(combo.verification, combo.impact, combo.rollback, combo.detection, combo.alignment));
    const swapDa = mergeRisk(make(combo.impact, combo.verification, combo.rollback, combo.alignment, combo.detection));
    if (swapIv !== score) violations.push(`impact/verification asymmetry: ${JSON.stringify(combo)}`);
    if (swapDa !== score) violations.push(`detection/alignment asymmetry: ${JSON.stringify(combo)}`);
    // Monotonicity: raising any single factor never lowers overall risk.
    const factors = ["impact", "verification", "rollback", "detection", "alignment"] as const;
    for (const factor of factors) {
      const nextIndex = rank(combo[factor]) + 1;
      if (nextIndex >= levels.length) continue;
      const raised = { ...combo, [factor]: levels[nextIndex]! };
      const raisedScore = mergeRisk(
        make(raised.impact, raised.verification, raised.rollback, raised.detection, raised.alignment),
      );
      if (rank(raisedScore) < rank(score)) violations.push(`non-monotonic on ${factor}: ${JSON.stringify(combo)}`);
    }
  }

  expect(combos).toHaveLength(243);
  expect(violations).toEqual([]);
});
