/**
 * The v1alpha2 definition the engine tests run: the test definition (DEF) with the Stages and Workers the engine's
 * scenarios need on top of it. It is built from DEF, so DEF stays the one fixture of the validator tests.
 *
 *   triage (foreman) -> plan (planner) -> [approve-plan gate] -> implement (implementer) -> verify (reviewer) -> done
 *
 * plus a grader Worker, which the core's Grading phase uses, and a Skill only the implementer carries.
 */
import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";

import { DEF, DEFINITION, tmpPath } from "./helpers.js";

type Dict = Record<string, any>;

const BLUEPRINT = {
  entry: "triage",
  stages: [
    {
      id: "triage",
      label: "Triage",
      worker: "foreman",
      skills: ["triage"],
      routes: [
        { to: "plan", when: "the issue is actionable" },
        { to: "rejected", when: "the issue is out of scope" },
      ],
    },
    {
      id: "plan",
      label: "Plan",
      worker: "planner",
      skills: ["plan"],
      routes: [
        { to: "implement", when: "the plan is ready to implement" },
        { to: "approve-plan", when: "the plan needs a person's approval first" },
      ],
    },
    {
      id: "approve-plan",
      kind: "gate",
      label: "Plan approval",
      routes: [
        { to: "implement", when: "the operator approves the plan", label: "Approve" },
        { to: "plan", when: "the operator requests changes", label: "Request changes" },
      ],
    },
    {
      id: "implement",
      label: "Implement",
      worker: "implementer",
      skills: ["implement"],
      goal_rounds: true,
      routes: [{ to: "verify", when: "the change is committed" }],
    },
    {
      id: "verify",
      label: "Verify",
      worker: "reviewer",
      skills: ["verify"],
      routes: [
        { to: "done", when: "every check passes" },
        { to: "implement", when: "a check failed and a fix is needed" },
        { to: "escalated", when: "the failure cannot be fixed" },
      ],
    },
  ],
};

function write(dir: string, path: string, text: string): void {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** A fresh copy of DEF with the engine scenarios' Stages, Workers and Skills. */
export function engineDefinition(): string {
  const dir = tmpPath();
  for (const name of DEFINITION) cpSync(join(DEF, name), join(dir, name), { recursive: true });
  const factory = parse(readFileSync(join(dir, "factory.yaml"), "utf8")) as Dict;
  factory.blueprint = structuredClone(BLUEPRINT);
  factory.timeouts_minutes = {
    RECEIVED: 1440,
    triage: 15,
    plan: 20,
    implement: 40,
    verify: 30,
    GRADE: 30,
    OPEN_PR: 30,
    NEEDS_INFO: 10_080,
    AWAIT_PLAN_APPROVAL: 10_080,
  };
  factory.gate_timeouts_minutes = { "approve-plan": 10_080 };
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
    "---\nname: plan\ndescription: How to run the plan stage.\n---\n# plan\nFollow the stage instructions.\n\n## Inputs\n\n- `/workspace/.factory/ticket.json`: the ticket. A comment with `from_factory` false and `author` `operator` is the operator's: when you already wrote a plan for this run, it is their feedback on that plan, and your new plan must address it. Say in `summary` what you changed because of it.\n",
  );
  write(
    dir,
    "skills/grade/SKILL.md",
    "---\nname: grade\ndescription: Grade each unaided stake attachment of a run.\n---\n# grade\nGrade each unaided attachment Again, Hard, Good or Easy from the change.\n",
  );
  write(
    dir,
    "workers/planner/worker.md",
    "---\ndescription: Plans the scoped change before it is implemented.\nworkerRole: SPEC\n---\n# Planner\nWrite the plan: steps, files, tests and risk.\n",
  );
  write(
    dir,
    "workers/grader/worker.md",
    "---\ndescription: Grades a run's unaided stake attachments against the change.\nworkerRole: GRADER\nmodel: claude-opus-5-5\n---\n# Grader\nJudge, rule by rule, whether the change kept each rule and how much effort that took.\n",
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
  return (factory.blueprint.stages as Array<Dict>).find((s) => s.id === id)!;
}

/** Nest implement and verify in a `work` group: their IDs become work.implement and work.verify. */
export function nested(factory: Dict, dir: string): void {
  const stages = factory.blueprint.stages as Array<Dict>;
  const [implement, verify] = [stageOf(factory, "implement"), stageOf(factory, "verify")];
  stageOf(factory, "plan").routes[0].to = "work.implement";
  stageOf(factory, "approve-plan").routes[0].to = "work.implement";
  implement.routes[0].to = "work.verify";
  verify.routes[1].to = "work.implement";
  factory.blueprint.stages = [
    ...stages.filter((s) => !["implement", "verify"].includes(s.id)),
    { id: "work", label: "Build and verify", stages: [implement, verify] },
  ];
  for (const id of ["implement", "verify"]) {
    renameSync(join(dir, `stages/${id}.md`), join(dir, `stages/work.${id}.md`));
    factory.timeouts_minutes[`work.${id}`] = factory.timeouts_minutes[id];
    delete factory.timeouts_minutes[id];
  }
}
