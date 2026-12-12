/**
 * What the Warp normaliser keeps and what it drops (ticket #340, `corpus/README.md`). It rewrites keys of Warp's dialect
 * and re-serialises the YAML it touches; these tests pin which values survive that, so the README's claim is checked.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "yaml";
import { describe, expect, test } from "vitest";

import { normaliseFactory, normaliseWorker } from "./corpus/normalise-warp.js";
import { WARP_EXAMPLES_DIR, warpExampleNames, warpTree } from "./corpus/warp-trees.js";

const filesOf = (directory: string): Array<string> =>
  readdirSync(directory)
    .sort()
    .flatMap((name) => {
      const path = join(directory, name);
      return statSync(path).isDirectory() ? filesOf(path) : [path];
    });

/** The Markdown after the front matter's closing `---` line. */
const bodyOf = (path: string): string => readFileSync(path, "utf8").replace(/^---\n[\s\S]*?\n?---\n/, "");

const isRewritten = (file: string): boolean => file === "factory.yaml" || /(^|\/)(worker|scorer)\.md$/.test(file);

describe("the harness auth rule drops only Warp's two source values", () => {
  test.each(["managed", "managedSecret"])("%s is dropped from a Worker's harness", (source) => {
    expect(normaliseWorker({ workerRole: "implement", harness: { type: "claude-code", auth: { source } } })).toEqual({
      workerRole: "implement",
      harness: { type: "claude-code" },
    });
  });

  test.each(["secret", "environment", "managedSecrett", "", "Managed"])(
    "%j reaches the schema in a Worker and in workerDefaults",
    (source) => {
      const harness = { type: "claude-code", auth: { source } };
      expect(normaliseWorker({ workerRole: "implement", harness }).harness).toEqual(harness);
      expect(normaliseFactory({ schemaVersion: "v1alpha1", workerDefaults: { harness } }).workerDefaults).toEqual({
        harness,
      });
    },
  );
});

describe("a normalised Warp tree keeps what the README says it keeps", () => {
  test.each(warpExampleNames())("%s", (name) => {
    const source = join(WARP_EXAMPLES_DIR, name);
    const root = warpTree(name);
    const sourceFiles = filesOf(source).map((file) => relative(source, file));
    const markdown = sourceFiles.filter((file) => isRewritten(file) && file.endsWith(".md"));
    const untouched = sourceFiles.filter((file) => !isRewritten(file));

    // The Blueprint (every route and every prompt) is the same parsed value.
    const blueprintOf = (dir: string): unknown => parse(readFileSync(join(dir, "factory.yaml"), "utf8")).blueprint;
    expect(blueprintOf(root)).toEqual(blueprintOf(source));
    // The Markdown of every Worker and scorer is intact, and every file the normaliser does not rewrite is copied byte for byte.
    expect(markdown.map((file) => bodyOf(join(root, file)))).toEqual(
      markdown.map((file) => bodyOf(join(source, file))),
    );
    expect(untouched.map((file) => readFileSync(join(root, file), "utf8"))).toEqual(
      untouched.map((file) => readFileSync(join(source, file), "utf8")),
    );
    expect(filesOf(root).map((file) => relative(root, file))).toEqual(sourceFiles);
  });
});
