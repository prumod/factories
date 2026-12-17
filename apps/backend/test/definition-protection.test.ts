/**
 * A run must not change the rules that run it (#305): the push guardrail refuses a change to the definition's own folder in
 * the target repository, whether or not the definition lists that folder in `protected_paths`.
 */
import { describe, expect, test } from "vitest";

import { load } from "../src/config.js";
import type { GitHubFolder } from "../src/config.js";
import { protectedPathViolations } from "../src/guardrails.js";
import { DEF } from "./helpers.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

/** The fixture definition (target prumod/factory-test, protected_paths without its own folder) fetched from `folder`. */
function fetchedFrom(folder: Omit<GitHubFolder, "sha">) {
  return load(DEF, undefined, { ...folder, sha: SHA });
}

/** The changed paths the push guardrail refuses for the definition fetched from `folder`. */
function refused(folder: Omit<GitHubFolder, "sha">, changed: Array<string>): Array<string> {
  return protectedPathViolations(changed, fetchedFrom(folder).protectedPaths);
}

describe("the definition's own folder in the target repository", () => {
  test("is refused to a run even though protected_paths leaves it out", () => {
    expect(load(DEF).protectedPaths).toEqual([".github/workflows/**", ".github/CODEOWNERS"]);
    expect(
      refused({ repo: "prumod/factory-test", path: ".acme-factory" }, [
        ".acme-factory/factory.yaml",
        ".acme-factory/workers/implementer/worker.md",
        ".acme-factory/skills/new/SKILL.md",
        "src/app.ts",
        ".acme-factory-notes.md",
      ]),
    ).toEqual([
      ".acme-factory/factory.yaml",
      ".acme-factory/skills/new/SKILL.md",
      ".acme-factory/workers/implementer/worker.md",
    ]);
  });

  test("keeps the paths protected_paths lists", () => {
    expect(
      refused({ repo: "prumod/factory-test", path: ".acme-factory" }, [".github/workflows/ci.yml", "src/app.ts"]),
    ).toEqual([".github/workflows/ci.yml"]);
  });

  test("matches the target repository whatever the letter case of its name", () => {
    expect(refused({ repo: "Prumod/Factory-Test", path: "defs" }, ["defs/factory.yaml"])).toEqual([
      "defs/factory.yaml",
    ]);
  });

  test("matches the target repository under its current name after a rename", () => {
    const config = fetchedFrom({ repo: "prumod/factory-renamed", path: "defs" });
    config.setCurrentTargetRepo("prumod/factory-renamed");
    expect(protectedPathViolations(["defs/factory.yaml"], config.protectedPaths)).toEqual(["defs/factory.yaml"]);
  });

  test("is one literal folder name, even when the name holds glob characters", () => {
    expect(
      refused({ repo: "prumod/factory-test", path: "defs[1]*?" }, ["defs[1]*?/factory.yaml", "defs1x/factory.yaml"]),
    ).toEqual(["defs[1]*?/factory.yaml"]);
  });

  test("at the repository root covers the definition's files and folders, not the rest of the repository", () => {
    expect(
      refused({ repo: "prumod/factory-test", path: "" }, [
        "factory.yaml",
        "workers/new/worker.md",
        "stages/triage.md",
        "scorers/quality/scorer.md",
        "src/app.ts",
        "README.md",
      ]),
    ).toEqual(["factory.yaml", "scorers/quality/scorer.md", "stages/triage.md", "workers/new/worker.md"]);
  });
});

describe("a definition that does not live in the target repository", () => {
  test("adds nothing when it was fetched from another repository", () => {
    expect(fetchedFrom({ repo: "acme/definitions", path: ".acme-factory" }).protectedPaths).toEqual([
      ".github/workflows/**",
      ".github/CODEOWNERS",
    ]);
  });

  test("adds nothing when it was loaded from a local folder", () => {
    expect(load(DEF).protectedPaths).toEqual([".github/workflows/**", ".github/CODEOWNERS"]);
  });
});
