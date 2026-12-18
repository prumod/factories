import { describe, expect, test } from "vitest";
import { join } from "node:path";

import { load, loadFolders } from "../src/config.js";
import { definitionList, folderPageUrl } from "../src/dashboard-definition.js";
import { edit, tmpPath } from "./helpers.js";
import { ENGINE_DEF, copyEngineDefinition } from "./engine-definition.js";
import { flatOfsWithMeasures } from "./ofs-definition.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const WEB = "https://github.com";

describe("the definition's link to its GitHub folder", () => {
  test("a definition fetched from a repo's folder links to that folder at the commit the factory runs", () => {
    const [cfg] = loadFolders([
      { dir: ENGINE_DEF, githubFolder: { repo: "prumod/cairn", path: ".prumod-factory", sha: SHA } },
    ]);
    expect(definitionList(cfg!, WEB).folderUrl).toBe(`${WEB}/prumod/cairn/tree/${SHA}/.prumod-factory`);
  });

  test("each factory in a fetched folder links to its own subfolder, and a factory at the folder's own root keeps the folder", () => {
    const root = tmpPath();
    copyEngineDefinition(join(root, "alpha"));
    copyEngineDefinition(join(root, "beta"));
    edit(join(root, "alpha", "factory.yaml"), "name: factory-test", "name: factory-alpha");
    edit(join(root, "beta", "factory.yaml"), "name: factory-test", "name: factory-beta");
    const cfgs = loadFolders([{ dir: root, githubFolder: { repo: "acme/defs", path: "factories", sha: SHA } }]);
    const paths = new Map(cfgs.map((c) => [c.name, c.githubFolder?.path]));
    const registered = loadFolders([
      { dir: root, githubFolder: { repo: "prumod/factory-test", path: "factories", sha: SHA } },
    ]);
    expect(registered.map((factory) => factory.protectedPaths.includes("factories/**"))).toEqual([true, true]);
    expect(paths.get("factory-alpha")).toBe("factories/alpha");
    expect(paths.get("factory-beta")).toBe("factories/beta");

    const [own] = loadFolders([{ dir: ENGINE_DEF, githubFolder: { repo: "acme/defs", path: "factories", sha: SHA } }]);
    expect(own!.githubFolder?.path).toBe("factories");
  });

  test("a folder at the repo root links to the commit's root", () => {
    expect(folderPageUrl({ repo: "acme/definitions", path: "", sha: SHA }, WEB)).toBe(
      `${WEB}/acme/definitions/tree/${SHA}`,
    );
  });

  test("each segment of the folder path is encoded", () => {
    expect(folderPageUrl({ repo: "acme/definitions", path: "my factories/acme", sha: SHA }, WEB)).toBe(
      `${WEB}/acme/definitions/tree/${SHA}/my%20factories/acme`,
    );
  });

  test("a definition loaded from the image has no folder link", () => {
    const [cfg] = loadFolders([{ dir: ENGINE_DEF, githubFolder: null }]);
    expect(definitionList(cfg!, WEB).folderUrl).toBeNull();
  });
});

describe("the definition's files for features that do not run yet", () => {
  test("a scorer, a benchmark, a webhook and the integrations in factory.yaml each name their feature", () => {
    const { files } = definitionList(load(flatOfsWithMeasures()), WEB);
    const flagged = Object.fromEntries(
      files.flatMap(({ path, notRunningYet }) => (notRunningYet ? [[path, notRunningYet]] : [])),
    );
    expect(flagged).toEqual({
      "factory.yaml": "integrations",
      "scorers/quality/scorer.md": "scorer",
      "benchmarks/bench/suite.yaml": "benchmark",
      "benchmarks/bench/tasks/first.yaml": "benchmark",
      "webhooks/sentry.yaml": "webhook",
    });
    expect(
      files.filter(({ kind }) => ["scorers", "benchmarks", "webhooks"].includes(kind)).map(({ path }) => path),
    ).toEqual([
      "benchmarks/bench/suite.yaml",
      "benchmarks/bench/tasks/first.yaml",
      "scorers/quality/scorer.md",
      "webhooks/sentry.yaml",
    ]);
  });

  test("a definition with runnable features only flags nothing", () => {
    const [cfg] = loadFolders([{ dir: ENGINE_DEF, githubFolder: null }]);
    expect(definitionList(cfg!, WEB).files.filter((file) => "notRunningYet" in file)).toEqual([]);
  });
});
