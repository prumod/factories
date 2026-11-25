/**
 * The blueprint graph and what a stage resolves to (src/blueprint.ts): the stage a route names, the route a Worker
 * chose, and the Worker, Runner and Skills a stage runs with. Each rule is checked against a definition loaded from
 * disk; a copy of the v1alpha2 test definition is rewritten where a case needs another blueprint.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse, stringify } from "yaml";

import { assignStage, chosenRoute, nextOf, stageOf } from "../src/blueprint.js";
import { load, type Config } from "../src/config.js";
import { copyDefinition } from "./helpers.js";

/** Load a copy of the test definition after `edit` rewrites its factory.yaml (and any other files). */
function definitionWith(edit: (raw: Record<string, any>, dir: string) => void): Config {
  const dir = copyDefinition();
  const raw = parse(readFileSync(join(dir, "factory.yaml"), "utf-8"));
  edit(raw, dir);
  writeFileSync(join(dir, "factory.yaml"), stringify(raw));
  return load(dir);
}

/** The v1alpha2 test definition with the nested blueprint of the validator tests: work.implement and work.verify. */
function nestedConfig(extra: (dir: string) => void = () => {}): Config {
  return definitionWith((raw, dir) => {
    raw.blueprint = {
      entry: "triage",
      stages: [
        {
          id: "triage",
          worker: "foreman",
          skills: ["triage"],
          routes: [
            { to: "work.implement", when: "the issue is ready" },
            { to: "rejected", when: "the issue is out of scope" },
          ],
        },
        {
          id: "work",
          label: "Build and verify",
          stages: [
            {
              id: "implement",
              worker: "implementer",
              skills: ["implement"],
              goal_rounds: true,
              routes: [{ to: "work.verify", when: "the change is committed" }],
            },
            {
              id: "verify",
              worker: "reviewer",
              routes: [
                { to: "done", when: "every check passes" },
                { to: "work.implement", when: "a check failed and a fix is needed" },
                { to: "escalated", when: "the failure cannot be fixed" },
              ],
            },
          ],
        },
      ],
    };
    extra(dir);
  });
}

describe("stage IDs", () => {
  test("a flat blueprint's entry is its first stage, addressed by its own ID", () => {
    const bp = load(copyDefinition()).blueprint!;
    expect(bp.entry).toBe("triage");
    expect(stageOf(bp, bp.entry)).toMatchObject({ id: "triage", leafId: "triage", parent: null });
  });

  test("a nested leaf is addressed by its dot path, and remembers its parent", () => {
    const bp = nestedConfig().blueprint!;
    expect(bp.order).toEqual(["triage", "work.implement", "work.verify"]);
    expect(stageOf(bp, "work.implement")).toMatchObject({ id: "work.implement", leafId: "implement", parent: "work" });
  });

  test("a stage ID that is not a declared leaf is refused, a parent group included", () => {
    const bp = nestedConfig().blueprint!;
    expect(() => stageOf(bp, "work")).toThrow(/work/);
    expect(() => stageOf(bp, "implement")).toThrow(/implement/);
  });
});

describe("routes", () => {
  const bp = nestedConfig().blueprint!;
  const verify = stageOf(bp, "work.verify");

  test("the route a Worker chose must be one the stage declares", () => {
    expect(chosenRoute(verify, "done")).toEqual({ to: "done", when: "every check passes" });
    expect(chosenRoute(verify, "work.implement")?.when).toBe("a check failed and a fix is needed");
  });

  test("a route the stage does not declare, or a value that is no route, chooses nothing", () => {
    expect(chosenRoute(verify, "rejected")).toBeNull();
    expect(chosenRoute(verify, "verify")).toBeNull();
    expect(chosenRoute(verify, "")).toBeNull();
    expect(chosenRoute(verify, undefined)).toBeNull();
    expect(chosenRoute(verify, null)).toBeNull();
    expect(chosenRoute(verify, ["done"])).toBeNull();
    expect(chosenRoute(verify, { to: "done" })).toBeNull();
  });

  test("a route leads to a declared leaf stage or to a terminal outcome", () => {
    expect(nextOf(bp, { to: "work.verify", when: "x" })).toEqual({ kind: "stage", id: "work.verify" });
    expect(nextOf(bp, { to: "done", when: "x" })).toEqual({ kind: "terminal", outcome: "done" });
    expect(nextOf(bp, { to: "escalated", when: "x" })).toEqual({ kind: "terminal", outcome: "escalated" });
    expect(nextOf(bp, { to: "rejected", when: "x" })).toEqual({ kind: "terminal", outcome: "rejected" });
  });

  test("a route to a parent group or an unknown stage is refused, never followed", () => {
    expect(() => nextOf(bp, { to: "work", when: "x" })).toThrow(/work/);
    expect(() => nextOf(bp, { to: "nowhere", when: "x" })).toThrow(/nowhere/);
  });
});

describe("what a stage runs with", () => {
  test("the stage's Worker, runner and skills come from the blueprint and the Worker's own folder", () => {
    const cfg = nestedConfig((dir) => {
      mkdirSync(join(dir, "workers", "implementer", "skills", "style"), { recursive: true });
      writeFileSync(join(dir, "workers", "implementer", "skills", "style", "SKILL.md"), "---\ndescription: house style\n---\n");
    });
    const a = assignStage(cfg, stageOf(cfg.blueprint!, "work.implement"));
    expect(a.worker).toBe("implementer");
    expect(a.runner).toBe("linux-small");
    // Repo-wide skills, then the Worker's own, then the stage's reference (which is already repo-wide, so it adds nothing).
    expect(a.skills).toEqual(["implement", "triage", "verify", "style"]);
  });

  test("a stage with no Worker of its own runs on workerDefaults, and a gate has no Worker at all", () => {
    const cfg = definitionWith((raw) => {
      raw.blueprint.stages[0].worker = undefined;
    });
    const triage = assignStage(cfg, stageOf(cfg.blueprint!, "triage"));
    expect(triage.worker).toBeNull();
    expect(triage.runner).toBe("linux-small");
    const gate = assignStage(cfg, stageOf(cfg.blueprint!, "approve-plan"));
    expect(gate).toMatchObject({ worker: null, runner: "linux-small" });
  });

  test("the stage's own runner wins over its Worker's, which wins over workerDefaults", () => {
    const cfg = definitionWith((raw, dir) => {
      writeFileSync(join(dir, "runners", "big.yaml"), readFileSync(join(dir, "runners", "linux-small.yaml"), "utf-8"));
      raw.blueprint.stages[2].runner = "big";
    });
    expect(assignStage(cfg, stageOf(cfg.blueprint!, "implement")).runner).toBe("big");
    expect(assignStage(cfg, stageOf(cfg.blueprint!, "verify")).runner).toBe("linux-small");
  });

  test("a stage that names a Worker which does not exist fails closed", () => {
    const cfg = definitionWith((raw) => {
      raw.blueprint.stages[2].worker = "ghost";
    });
    expect(() => assignStage(cfg, stageOf(cfg.blueprint!, "implement"))).toThrow(/ghost/);
  });

  test("a stage that references a skill no folder holds fails closed", () => {
    const cfg = definitionWith((raw) => {
      raw.blueprint.stages[2].skills = ["no-such-skill"];
    });
    expect(() => assignStage(cfg, stageOf(cfg.blueprint!, "implement"))).toThrow(/no-such-skill/);
  });
});
