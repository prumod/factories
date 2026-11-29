/**
 * The blueprint graph and what a stage resolves to (src/blueprint.ts): the stage a route names, the route a Worker
 * chose, and the Worker, Runner and Skills a stage runs with. Each rule is checked against a definition loaded from
 * disk; a copy of the v1alpha2 test definition is rewritten where a case needs another blueprint.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse, stringify } from "yaml";

import {
  assignGrader,
  assignStage,
  chosenRoute,
  gateOfWait,
  gateView,
  gateWaitOf,
  gateWaitStates,
  nextOf,
  selectRoute,
  stageOf,
  stateOfTarget,
} from "../src/blueprint.js";
import { load } from "../src/config.js";
import type { Config } from "../src/config.js";
import { copyDefinition } from "./helpers.js";

/** Load a copy of the test definition after `edit` rewrites its factory.yaml (and any other files). */
function definitionWith(edit: (raw: Record<string, any>, dir: string) => void): Config {
  const dir = copyDefinition();
  const raw = parse(readFileSync(join(dir, "factory.yaml"), "utf8"));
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
      writeFileSync(
        join(dir, "workers", "implementer", "skills", "style", "SKILL.md"),
        "---\ndescription: house style\n---\n",
      );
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
      writeFileSync(join(dir, "runners", "big.yaml"), readFileSync(join(dir, "runners", "linux-small.yaml"), "utf8"));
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

describe("stage setting precedence: blueprint entry > stage Markdown front matter > Worker > workerDefaults", () => {
  const stage = (cfg: Config, id: string) => stageOf(cfg.blueprint!, id);

  /** The test definition with an extra runner and an extra Worker, so each precedence level has its own value. */
  function layered(edit: (raw: Record<string, any>, dir: string) => void = () => {}): Config {
    return definitionWith((raw, dir) => {
      for (const name of ["entry-runner", "file-runner", "worker-runner"]) {
        writeFileSync(
          join(dir, "runners", `${name}.yaml`),
          readFileSync(join(dir, "runners", "linux-small.yaml"), "utf8"),
        );
      }
      mkdirSync(join(dir, "workers", "other"), { recursive: true });
      writeFileSync(
        join(dir, "workers", "other", "worker.md"),
        "---\ndescription: Another worker.\nworkerRole: IMPLEMENT\nrunner: worker-runner\nmodel: worker-model\nprovider: agy\neffort: high\n---\n# Other\n",
      );
      edit(raw, dir);
    });
  }

  test("the Worker a stage names in the blueprint wins over the one its Markdown front matter names", () => {
    const cfg = layered((_raw, dir) => {
      writeFileSync(join(dir, "stages", "implement.md"), "---\nworker: other\n---\n# Implement\n");
    });
    expect(assignStage(cfg, stage(cfg, "implement")).worker).toBe("implementer");
  });

  test("a stage that names no Worker in the blueprint takes the one its Markdown front matter names", () => {
    const cfg = layered((raw, dir) => {
      raw.blueprint.stages[2].worker = undefined;
      writeFileSync(join(dir, "stages", "implement.md"), "---\nworker: other\n---\n# Implement\n");
    });
    expect(assignStage(cfg, stage(cfg, "implement")).worker).toBe("other");
  });

  test("the runner comes from the blueprint entry, else the front matter, else the Worker, else workerDefaults", () => {
    const front = (dir: string) =>
      writeFileSync(join(dir, "stages", "implement.md"), "---\nrunner: file-runner\n---\n# Implement\n");
    const entry = layered((raw, dir) => {
      front(dir);
      raw.blueprint.stages[2].runner = "entry-runner";
      raw.blueprint.stages[2].worker = "other";
    });
    expect(assignStage(entry, stage(entry, "implement")).runner).toBe("entry-runner");
    const file = layered((raw, dir) => {
      front(dir);
      raw.blueprint.stages[2].worker = "other";
    });
    expect(assignStage(file, stage(file, "implement")).runner).toBe("file-runner");
    const worker = layered((raw) => {
      raw.blueprint.stages[2].worker = "other";
    });
    expect(assignStage(worker, stage(worker, "implement")).runner).toBe("worker-runner");
    const defaults = layered();
    expect(assignStage(defaults, stage(defaults, "implement")).runner).toBe("linux-small");
  });

  test("the model, Agent provider and effort come from the Worker, else workerDefaults", () => {
    const cfg = layered((raw) => {
      raw.blueprint.stages[2].worker = "other";
      raw.workerDefaults.effort = "low";
    });
    expect(assignStage(cfg, stage(cfg, "implement"))).toMatchObject({
      model: "worker-model",
      provider: "agy",
      effort: "high",
    });
    expect(assignStage(cfg, stage(cfg, "verify"))).toMatchObject({
      model: "claude-opus-5-5",
      provider: "claude",
      effort: "low",
    });
    expect(assignStage(cfg, stage(cfg, "triage"))).toMatchObject({
      model: "claude-sonnet-5-5",
      provider: "claude",
      effort: "low",
    });
  });
});

describe("what a stage's Worker does for the core", () => {
  test("the Worker's role decides the kind of result the stage writes", () => {
    const cfg = definitionWith((raw) => {
      raw.blueprint.stages[2].worker = undefined;
    });
    const kind = (id: string) => assignStage(cfg, stageOf(cfg.blueprint!, id)).kind;
    expect(kind("triage")).toBe("triage"); // foreman
    expect(kind("implement")).toBe("stage"); // no Worker: a plain stage
    expect(kind("verify")).toBe("verify"); // reviewer
  });

  test("an IMPLEMENT Worker writes code, a SPEC Worker plans, a TRIAGE Worker triages and a CUSTOM Worker just reports", () => {
    const roles = ["IMPLEMENT", "SPEC", "TRIAGE", "CUSTOM", "REVIEW", "FOREMAN"];
    const kinds = roles.map((role) => {
      const cfg = definitionWith((raw, dir) => {
        writeFileSync(
          join(dir, "workers", "implementer", "worker.md"),
          `---\ndescription: x\nworkerRole: ${role}\n---\n# x\n`,
        );
        raw.blueprint.stages[2].worker = "implementer";
      });
      return assignStage(cfg, stageOf(cfg.blueprint!, "implement")).kind;
    });
    expect(kinds).toEqual(["implement", "plan", "triage", "stage", "verify", "triage"]);
  });

  test("the core's grader is the definition's GRADER Worker, with the repo-wide skills", () => {
    const cfg = definitionWith((_raw, dir) => {
      mkdirSync(join(dir, "workers", "grader"), { recursive: true });
      writeFileSync(
        join(dir, "workers", "grader", "worker.md"),
        "---\ndescription: Grades.\nworkerRole: GRADER\nmodel: grader-model\n---\n# Grader\n",
      );
    });
    expect(assignGrader(cfg)).toMatchObject({
      worker: "grader",
      kind: "grade",
      model: "grader-model",
      runner: "linux-small",
      skills: ["implement", "triage", "verify"],
    });
  });

  test("a definition with no GRADER Worker, or with two, cannot grade: it fails closed", () => {
    expect(() => assignGrader(definitionWith(() => {}))).toThrow(/GRADER/);
    const two = definitionWith((_raw, dir) => {
      for (const name of ["g1", "g2"]) {
        mkdirSync(join(dir, "workers", name), { recursive: true });
        writeFileSync(
          join(dir, "workers", name, "worker.md"),
          "---\ndescription: Grades.\nworkerRole: GRADER\n---\n# Grader\n",
        );
      }
    });
    expect(() => assignGrader(two)).toThrow(/GRADER/);
  });
});

describe("selecting the route a Worker chose", () => {
  const bp = nestedConfig().blueprint!;

  test("a declared route is followed", () => {
    expect(selectRoute(stageOf(bp, "work.verify"), "done")).toEqual({ to: "done", when: "every check passes" });
  });

  test("a stage with one route needs no choice, and a choice of that route is as good", () => {
    const implement = stageOf(bp, "work.implement");
    expect(selectRoute(implement, undefined).to).toBe("work.verify");
    expect(selectRoute(implement, null).to).toBe("work.verify");
    expect(selectRoute(implement, "work.verify").to).toBe("work.verify");
  });

  test("a stage with several routes needs a choice: none is no route, and the error names the stage and its routes", () => {
    const verify = stageOf(bp, "work.verify");
    expect(() => selectRoute(verify, undefined)).toThrow(/work\.verify.*done.*work\.implement.*escalated/);
    expect(() => selectRoute(verify, "")).toThrow(/work\.verify/);
  });

  test("a route the stage does not declare is refused by name, even when it is a real stage", () => {
    const verify = stageOf(bp, "work.verify");
    expect(() => selectRoute(verify, "triage")).toThrow(/route triage.*work\.verify/);
    expect(() => selectRoute(verify, ["done"])).toThrow(/work\.verify/);
  });

  test("a stage that declares no route has nowhere to send the run", () => {
    expect(() => selectRoute({ ...stageOf(bp, "work.verify"), routes: [] }, "done")).toThrow(/declares no route/);
  });
});

describe("a gate Stage", () => {
  test("is always a stage result, whatever role its Worker has: the gate's route, not a triage or verdict, moves the run", () => {
    const cfg = definitionWith((raw) => {
      raw.blueprint.stages.find((s: Record<string, any>) => s.id === "approve-plan").worker = "reviewer";
    });
    const gate = assignStage(cfg, stageOf(cfg.blueprint!, "approve-plan"));
    expect(gate).toMatchObject({ worker: "reviewer", workerRole: "REVIEW", kind: "stage" });
  });

  test("waits at the state gate:<id>, which names the gate's own Stage and no other", () => {
    const bp = definitionWith(() => undefined).blueprint!;
    expect(gateWaitOf("approve-plan")).toBe("gate:approve-plan");
    expect(gateOfWait("gate:work.review")).toBe("work.review");
    expect(gateOfWait("approve-plan")).toBeNull();
    expect(gateOfWait("RECEIVED")).toBeNull();
    expect(stateOfTarget(bp, "approve-plan")).toBe("gate:approve-plan");
    expect(stateOfTarget(bp, "implement")).toBe("implement");
    expect(gateWaitStates(bp)).toEqual(["gate:approve-plan"]);
  });

  test("gateView gives the gate's label, its instructions and its routes; a Stage that is no gate has none", () => {
    const cfg = definitionWith(() => undefined);
    const view = gateView(cfg, "approve-plan");
    expect(view).toMatchObject({
      label: "Plan approval",
      routes: [{ to: "implement", label: "Approve" }, { to: "triage" }],
    });
    expect(gateView(cfg, "implement")).toBeNull();
    expect(gateView(cfg, "nowhere")).toBeNull();
  });
});
