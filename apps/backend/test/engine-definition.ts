/** The engine test definition extends the shared fixture with a planning Stage. */
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";

import { DEF, DEFINITION, tmpPath } from "./helpers.js";

type Dict = Record<string, any>;

function write(dir: string, path: string, text: string): void {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** A fresh copy of DEF with the engine scenarios' Stages, Workers and Skills. */
export function engineDefinition(): string {
  const dir = tmpPath();
  for (const name of DEFINITION) cpSync(join(DEF, name), join(dir, name), { recursive: true });
  const factory = parse(readFileSync(join(dir, "factory.yaml"), "utf8")) as Dict;
  const stages = factory.blueprint.stages;
  stages.triage.to = "plan";
  stages.plan = {
    displayName: "Plan",
    worker: "planner",
    prompt: { file: "stages/plan.md" },
    skills: ["plan"],
    to: "implement",
  };
  factory.scorerDefaults = { model: "claude-opus-5-5" };
  factory.timeouts_minutes = {
    triage: 15,
    plan: 20,
    implement: 40,
    verify: 30,
    GRADE: 30,
    OPEN_PR: 30,
  };
  factory.code_review = {
    enabled: true,
    mode: "shadow",
    provider: "agy-ocr",
    model: "gemini-4-neon-medium",
    max_files_per_batch: 4,
    max_lines_per_batch: 400,
    batch_concurrency: 3,
    batch_timeout_seconds: 180,
  };
  writeFileSync(join(dir, "factory.yaml"), stringify(factory));
  write(dir, "stages/plan.md", "# Plan\nPlan the change before it is written.\n");
  write(
    dir,
    "skills/plan/SKILL.md",
    "---\nname: plan\ndescription: How to run the plan stage.\n---\n# plan\nFollow the stage instructions.\n\n## Inputs\n\n- `/workspace/.factory/ticket.json`: the ticket. Use the ticket's comments as context.\n",
  );
  write(
    dir,
    "skills/grade/SKILL.md",
    "---\nname: grade\ndescription: Grade each unaided stake attachment of a run.\n---\n# grade\nGrade each unaided attachment Again, Hard, Good or Easy from the change.\n",
  );
  write(
    dir,
    "workers/planner/worker.md",
    "---\ndescription: Plans the scoped change before it is implemented.\nworkerRole: spec\n---\n# Planner\nWrite the plan: steps, files, tests and risk.\n",
  );
  write(
    dir,
    "workers/implementer/skills/local-check/SKILL.md",
    "---\nname: local-check\ndescription: A skill only the implementer carries.\n---\n# local-check\nRun the repository's own checks before you finish.\n",
  );
  return dir;
}

/** The engine definition, built once for the test file that imports it: load it, copy it, never write to it. */
export const ENGINE_DEF = engineDefinition();

/** A copy of ENGINE_DEF (into `dest`, a fresh directory unless given). */
export function copyEngineDefinition(dest: string = tmpPath()): string {
  cpSync(ENGINE_DEF, dest, { recursive: true });
  return dest;
}

/** A copy of ENGINE_DEF after `edit` rewrites its parsed factory.yaml and its files. */
export function variant(edit: (factory: Dict, dir: string) => void = () => undefined): string {
  const dir = tmpPath();
  cpSync(ENGINE_DEF, dir, { recursive: true });
  const factory = parse(readFileSync(join(dir, "factory.yaml"), "utf8")) as Dict;
  edit(factory, dir);
  writeFileSync(join(dir, "factory.yaml"), stringify(factory));
  return dir;
}

export function stageOf(factory: Dict, id: string): Dict {
  return factory.blueprint.stages[id];
}

/** Place implement and verify in a Scope driven by the implementer. */
export function nested(factory: Dict): void {
  const stages = factory.blueprint.stages;
  const { implement, verify } = stages;
  stages.plan.to = "work";
  delete stages.implement;
  delete stages.verify;
  stages.work = {
    worker: "implementer",
    displayName: "Build and verify",
    start: { to: "implement" },
    stages: { implement, verify },
    to: "end",
  };
}
