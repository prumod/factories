/**
 * The spec conformance corpus (ticket #340), at the loader: every definition of the pinned corpus loads, or is rejected
 * with the one reason `corpus/outcomes.ts` names. The corpus is the Open Factory Spec's eleven documentation snippets
 * (commit a2e08ab, wrapped into minimal trees) and Warp's 21 example factories (commit bcf817a, normalised by
 * `corpus/normalise-warp.ts`). `ofs-corpus-run.test.ts` runs the definitions that load. See `corpus/README.md`.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, test } from "vitest";

import { load } from "../src/config.js";
import { DOC_OUTCOMES, WARP_OUTCOMES } from "./corpus/outcomes.js";
import type { Outcome } from "./corpus/outcomes.js";
import { docSnippetsOf, docTree, docTreeNames } from "./corpus/doc-trees.js";
import { WARP_EXAMPLES } from "./corpus/normalise-warp.js";
import { WARP_EXAMPLES_DIR, warpExampleNames, warpTree } from "./corpus/warp-trees.js";
import { validate } from "./helpers.js";

/** SHA-256 of every vendored file's path and SHA-256, in path order: the same value for the same tree at any commit-equal checkout. */
function treeHash(directory: string): string {
  const files = (dir: string): Array<string> =>
    readdirSync(dir)
      .sort()
      .flatMap((name) => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]));
  const lines = files(directory).map(
    (file) => `${relative(directory, file)}\0${createHash("sha256").update(readFileSync(file)).digest("hex")}\n`,
  );
  return createHash("sha256").update(lines.join("")).digest("hex");
}

/** Load `root` and say what happened: `loads`, or the reason with the folder replaced by `<root>`. */
function outcomeOf(root: string): { loads: true } | { rejected: string } {
  try {
    load(root);
    return { loads: true };
  } catch (error) {
    return { rejected: (error instanceof Error ? error.message : String(error)).replaceAll(root, "<root>") };
  }
}

const expectedOf = (expected: Outcome | undefined, name: string): Outcome => {
  if (!expected) throw new Error(`Fixture failed: corpus/outcomes.ts has no outcome for '${name}'`);
  return expected;
};

/** The matrix runs once, through the public loader. `validate` agreement is checked below on representative trees. */
function expectOutcome(root: string, expected: Outcome): void {
  expect(outcomeOf(root)).toEqual("loads" in expected ? { loads: true } : { rejected: expected.rejected });
}

describe("the pinned sources", () => {
  test("Warp's examples are the files of warpdotdev/warp-factory-examples at the pinned commit", () => {
    expect(WARP_EXAMPLES.commit).toBe("bcf817ab410f8e418128fdf4bc7ba1213c4ab6a2");
    expect(warpExampleNames()).toHaveLength(21);
    expect(treeHash(WARP_EXAMPLES_DIR)).toBe("1268cdb7e39ecb9b5a56c51eeb8fc861ccaa29564cd700c771750d99a25e06d0");
  });

  test("the outcome tables name every corpus definition and no other", () => {
    expect(Object.keys(WARP_OUTCOMES).sort()).toEqual(warpExampleNames());
    expect(Object.keys(DOC_OUTCOMES).sort()).toEqual([...docTreeNames].sort());
  });

  test("the documentation trees carry all eleven snippets", () => {
    expect(docTreeNames.flatMap(docSnippetsOf)).toHaveLength(11);
  });
});

describe("Warp's example factories, normalised to 0.1", () => {
  test.each(warpExampleNames())("%s", (name) => {
    expectOutcome(warpTree(name), expectedOf(WARP_OUTCOMES[name], name));
  });
});

describe("the spec's documentation snippets, wrapped into minimal trees", () => {
  test.each(docTreeNames)("%s", (name) => {
    expectOutcome(docTree(name), expectedOf(DOC_OUTCOMES[name], name));
  });
});

describe("the validate command, which CI runs on definitions, agrees with the loader", () => {
  // One tree of each kind: it loads, or it is rejected by a limitation, a feature ban, a missing Blueprint.
  const REPRESENTATIVE: ReadonlyArray<readonly [string, () => string, Outcome]> = [
    ["warp: monorepo-product (loads)", () => warpTree("monorepo-product"), WARP_OUTCOMES["monorepo-product"]!],
    ["warp: code-review-only (no Blueprint)", () => warpTree("code-review-only"), WARP_OUTCOMES["code-review-only"]!],
    ["warp: multi-harness (harness type)", () => warpTree("multi-harness"), WARP_OUTCOMES["multi-harness"]!],
    ["doc: blueprint (loads)", () => docTree("blueprint"), DOC_OUTCOMES.blueprint!],
    ["doc: factory (no Blueprint)", () => docTree("factory"), DOC_OUTCOMES.factory!],
  ];

  test.each(REPRESENTATIVE)("%s", (_name, tree, expected) => {
    const root = tree();
    const checked = validate(root);
    expect(checked.returncode).toBe("loads" in expected ? 0 : 1);
    if ("rejected" in expected) expect(checked.stderr).toContain(expected.rejected.replaceAll("<root>", root));
  });
});
