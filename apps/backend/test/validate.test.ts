import { mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { load } from "../src/config.js";
import { main } from "../src/validate.js";
import { AUTOMATION, DEF, SHIPPED_DEF, copyDefinition, edit, tmpPath, validate, write } from "./helpers.js";

/** Each invalid-definition case: a name, the mutation, and what stderr must show. */
interface Case {
  name: string;
  mutate: (d: string) => void;
  stderr?: string;
}

const SPEC_WORKER =
  "---\ndescription: Writes the implementation plan for the scoped deliverable.\nworkerRole: spec\n---\n# Spec\n";

/** A 0.1 definition rejects each key of the earlier format at load, and the error names the key. */
const RETIRED_KEYS: Array<Case> = (() => {
  const factory = (d: string) => join(d, "factory.yaml");
  const worker = (d: string) => join(d, "workers/foreman/worker.md");
  return [
    {
      name: "rejects a retired top-level approvals map",
      mutate: (d) => edit(factory(d), 'schemaVersion: "0.1"', 'schemaVersion: "0.1"\napprovals: { plan: plan }'),
      stderr: "approvals",
    },
    {
      name: "rejects a retired blueprint approvals map",
      mutate: (d) =>
        edit(factory(d), "blueprint:\n  worker: foreman", "blueprint:\n  worker: foreman\n  approvals: { plan: plan }"),
      stderr: "approvals",
    },
    {
      name: "rejects the retired plan_approval key",
      mutate: (d) =>
        edit(factory(d), 'schemaVersion: "0.1"', 'schemaVersion: "0.1"\nplan_approval: { required_for_risk: [high] }'),
      stderr: "plan_approval",
    },
    {
      name: "rejects the retired blueprint entry key",
      mutate: (d) =>
        edit(factory(d), "blueprint:\n  worker: foreman", "blueprint:\n  worker: foreman\n  entry: triage"),
      stderr: "entry",
    },
    {
      name: "rejects the retired stage routes key",
      mutate: (d) => edit(factory(d), "      comment: deliverable\n", "      comment: deliverable\n      routes: []\n"),
      stderr: "routes",
    },
    {
      name: "rejects the retired worker provider key",
      mutate: (d) => edit(worker(d), "workerRole: foreman", "workerRole: foreman\nprovider: claude"),
      stderr: "provider",
    },
    {
      name: "rejects the retired worker effort key",
      mutate: (d) => edit(worker(d), "workerRole: foreman", "workerRole: foreman\neffort: high"),
      stderr: "effort",
    },
  ];
})();

const INVALID: Array<Case> = [
  {
    name: "test_malformed_factory_yaml_fails",
    mutate: (d) => write(join(d, "factory.yaml"), 'schemaVersion: "0.1"\nrepositories: [unclosed\n'),
  },
  {
    name: "test_schema_failing_factory_yaml_fails",
    mutate: (d) => edit(join(d, "factory.yaml"), "max_fix_attempts: 2", "max_fix_attempts: many"),
    stderr: "max_fix_attempts",
  },
  {
    name: "rejects the retired dashboard chat key",
    mutate: (dir) => edit(join(dir, "factory.yaml"), 'schemaVersion: "0.1"', 'schemaVersion: "0.1"\nchat: true'),
    stderr: "'chat' must NOT have additional properties",
  },
  ...RETIRED_KEYS,
  {
    name: "test_wrong_schema_version_fails",
    mutate: (d) => edit(join(d, "factory.yaml"), 'schemaVersion: "0.1"', "schemaVersion: v2"),
  },
  {
    name: "test_unknown_worker_role_fails",
    mutate: (d) => edit(join(d, "workers/foreman/worker.md"), "workerRole: foreman", "workerRole: PLANNER"),
    stderr: "workerRole",
  },
  {
    name: "test_worker_without_front_matter_fails",
    mutate: (d) => write(join(d, "workers/implementer/worker.md"), "# Implementer\nNo front matter.\n"),
    stderr: "missing YAML front matter",
  },
  {
    name: "test_missing_runner_fails",
    mutate: (d) => renameSync(join(d, "runners/linux-small.yaml"), join(d, "runners/other.yaml")),
    stderr: "linux-small",
  },
  {
    name: "runner workspace tools require a boolean",
    mutate: (d) => edit(join(d, "runners/linux-small.yaml"), "platform:", 'x-workspace-tools: "false"\nplatform:'),
    stderr: "x-workspace-tools",
  },
  {
    name: "test_runner_without_image_fails",
    mutate: (d) => edit(join(d, "runners/linux-small.yaml"), "dockerImage:", "image:"),
  },
  {
    name: "test_automation_with_unknown_event_fails",
    mutate: (d) => edit(join(d, AUTOMATION), "event: issue_assigned", "event: issue_closed"),
  },
  {
    name: "test_skill_name_must_match_directory",
    mutate: (d) => edit(join(d, "skills/triage/SKILL.md"), "name: triage", "name: other"),
  },
  {
    name: "test_missing_step_skill_fails",
    mutate: (d) => rmSync(join(d, "skills/verify"), { recursive: true }),
    stderr: "verify",
  },
];

// Further invalid cases.
const EXTRA_INVALID: Array<Case> = [
  { name: "empty factory.yaml", mutate: (d) => write(join(d, "factory.yaml"), ""), stderr: "must be object" },
  { name: "missing factory.yaml", mutate: (d) => rmSync(join(d, "factory.yaml")), stderr: "factory.yaml: missing" },
  { name: "factory.yaml is a list", mutate: (d) => write(join(d, "factory.yaml"), "- a\n- b\n") },
  {
    name: "no runners",
    mutate: (d) => rmSync(join(d, "runners"), { recursive: true }),
    stderr: "a definition without a Runner",
  },
  {
    name: "no workers",
    mutate: (d) => rmSync(join(d, "workers"), { recursive: true }),
    stderr: "must declare at least one worker",
  },
  {
    name: "no foreman",
    mutate: (d) => rmSync(join(d, "workers/foreman"), { recursive: true }),
    stderr: "foreman",
  },
  {
    name: "a stage names an unknown worker",
    mutate: (d) => edit(join(d, "factory.yaml"), "      worker: foreman", "      worker: ghost"),
    stderr: "ghost",
  },
  {
    name: "worker runner has no runner file",
    mutate: (d) =>
      edit(join(d, "workers/foreman/worker.md"), "workerRole: foreman", "workerRole: foreman\nrunner: nowhere"),
    stderr: "nowhere",
  },
  {
    name: "worker front matter is not YAML",
    mutate: (d) => write(join(d, "workers/foreman/worker.md"), "---\nworkerRole: [unclosed\n---\nbody\n"),
    stderr: "invalid YAML",
  },
  {
    name: "automation entry stage is not in the blueprint",
    mutate: (d) => edit(join(d, AUTOMATION), "triggers:", "stage: nowhere\ntriggers:"),
    stderr: "nowhere",
  },
  {
    name: "no skills",
    mutate: (d) => rmSync(join(d, "skills"), { recursive: true }),
    stderr: "skill",
  },
  {
    name: "skill directory without SKILL.md",
    mutate: (d) => mkdirSync(join(d, "skills/extra")),
    stderr: "missing SKILL.md",
  },
  {
    name: "worker-local skill with the wrong name",
    mutate: (d) => {
      mkdirSync(join(d, "workers/foreman/skills/local"), { recursive: true });
      write(
        join(d, "workers/foreman/skills/local/SKILL.md"),
        "---\nname: other\ndescription: A local skill.\n---\nbody\n",
      );
    },
    stderr: "does not match directory 'local'",
  },
  {
    name: "policy is not YAML",
    mutate: (d) => write(join(d, "policies/redaction.yaml"), "patterns: [unclosed\n"),
    stderr: "not valid YAML",
  },
];

describe("validate", () => {
  test("test_repo_definition_is_valid", () => {
    const r = validate(SHIPPED_DEF);
    expect(r.returncode, r.stderr).toBe(0);
  });

  test("test_definition_copy_is_valid", () => {
    const r = validate(copyDefinition(tmpPath(), SHIPPED_DEF));
    expect(r.returncode, r.stderr).toBe(0);
  });

  test("test_fixture_definition_is_valid", () => {
    const r = validate(DEF);
    expect(r.returncode, r.stderr).toBe(0);
  });

  test("test_fixture_definition_copy_is_valid", () => {
    const r = validate(copyDefinition());
    expect(r.returncode, r.stderr).toBe(0);
  });

  for (const c of INVALID) {
    test(c.name, () => {
      const d = copyDefinition();
      c.mutate(d);
      const r = validate(d);
      expect(r.returncode).not.toBe(0);
      if (c.stderr) expect(r.stderr).toContain(c.stderr);
    });
  }

  for (const c of RETIRED_KEYS) {
    test(`${c.name} when the factory loads`, () => {
      const d = copyDefinition();
      c.mutate(d);
      expect(() => load(d)).toThrow(c.stderr);
    });
  }

  test("test_unused_spec_worker_is_valid", () => {
    const d = copyDefinition();
    mkdirSync(join(d, "workers/spec"));
    write(join(d, "workers/spec/worker.md"), SPEC_WORKER);
    const r = validate(d);
    expect(r.returncode, r.stderr).toBe(0);
  });
});

describe("validate: further invalid and edge cases", () => {
  for (const c of EXTRA_INVALID) {
    test(`fails: ${c.name}`, () => {
      const d = copyDefinition();
      c.mutate(d);
      const r = validate(d);
      expect(r.returncode).toBe(1);
      if (c.stderr) expect(r.stderr).toContain(c.stderr);
    });
  }

  test("a missing directory or no argument is a usage error (exit 2)", () => {
    const err: Array<string> = [];
    const io = { out: () => {}, err: (l: string) => err.push(l) };
    expect(main([], io)).toBe(2);
    expect(main([join(tmpPath(), "nope")], io)).toBe(2);
    expect(main(["a", "b"], io)).toBe(2);
    expect(err).toHaveLength(3);
    expect(err[0]).toContain("usage");
  });

  test("a missing Stage prompt reports its name and file", () => {
    const d = copyDefinition();
    rmSync(join(d, "stages/verify.md"));
    const result = validate(d);
    expect(result.returncode).toBe(1);
    expect(result.stderr).toContain("blueprint stage 'verify' prompt.file 'stages/verify.md'");
  });

  test("rejects stale /workspace/.factory/plan.json references when no plan Stage exists", () => {
    const d = copyDefinition(tmpPath(), SHIPPED_DEF);
    edit(
      join(d, "factory.yaml"),
      `        - stage: plan
          when: Triage accepted the request and supplied a deliverable and verification.`,
      `        - stage: implement
          when: Triage accepted the request and supplied a deliverable and verification.`,
    );
    edit(
      join(d, "factory.yaml"),
      `    plan:
      worker: planner
      prompt:
        file: stages/plan.md
      skills: [plan]
      to: implement
`,
      "",
    );
    edit(join(d, "factory.yaml"), "  plan: 20\n", "");
    const result = validate(d);
    expect(result.returncode).toBe(1);
    expect(result.stderr).toContain("skills/implement/SKILL.md");
    expect(result.stderr).toContain("skills/verify/SKILL.md");
    expect(result.stderr).toContain("/workspace/.factory/plan.json");
    expect(result.stderr).toContain("producing 'plan'");
  });

  test("rejects stale /workspace/.factory/deliverable.json references when no triage Stage exists", () => {
    const d = copyDefinition(tmpPath(), SHIPPED_DEF);
    edit(join(d, "factory.yaml"), "  start:\n    to: triage", "  start:\n    to: plan");
    edit(
      join(d, "factory.yaml"),
      `    triage:
      worker: foreman
      prompt:
        file: stages/triage.md
      skills: [triage]
      comment: deliverable
      gates:
        clarification:
          when: The request is missing information needed to tell what change is wanted.
          prompt: What change should the factory make, and what observable result would show it is done?
          outputs: The missing requirements or a clarification that the request is out of scope.
      to:
        - stage: rejected
          when: Triage rejected the request. Use its reason.
        - stage: plan
          when: Triage accepted the request and supplied a deliverable and verification.
        - stage: escalated
          when: Triage returned needs_info. State what is missing.
`,
      "",
    );
    edit(join(d, "factory.yaml"), "  triage: 15\n", "");
    const result = validate(d);
    expect(result.returncode).toBe(1);
    expect(result.stderr).toContain("/workspace/.factory/deliverable.json");
    expect(result.stderr).toContain("producing 'triage'");
  });

  test("allows non-stage /workspace/.factory/*.json references", () => {
    const d = copyDefinition();
    edit(
      join(d, "stages/implement.md"),
      "# Implement",
      "# Implement\nRead /workspace/.factory/ticket.json and /workspace/.factory/feedback.json.",
    );
    const result = validate(d);
    expect(result.returncode, result.stderr).toBe(0);
  });

  test("rejects stale artifact reference in an active worker prompt and inline stage prompt", () => {
    const d = copyDefinition();
    edit(
      join(d, "workers/implementer/worker.md"),
      "# Implementer",
      "# Implementer\nFollow /workspace/.factory/plan.json.",
    );
    const workerResult = validate(d);
    expect(workerResult.returncode).toBe(1);
    expect(workerResult.stderr).toContain("workers/implementer/worker.md");
    expect(workerResult.stderr).toContain("/workspace/.factory/plan.json");

    const d2 = copyDefinition();
    edit(
      join(d2, "factory.yaml"),
      "      prompt: { file: stages/implement.md }",
      '      prompt: "Read /workspace/.factory/plan.json"',
    );
    const inlineResult = validate(d2);
    expect(inlineResult.returncode).toBe(1);
    expect(inlineResult.stderr).toContain("blueprint stage 'implement'");
    expect(inlineResult.stderr).toContain("/workspace/.factory/plan.json");
  });
});

describe("stakes: validation", () => {
  const RUN_STAKE = "---\ncheck:\n  run: ./scripts/no-any.sh\nsuspended: false\n---\nNever use `any`.\n";
  const CRITERION_STAKE =
    "---\ncheck: Every new function has a doc comment.\nsuspended: true\n---\nDocument every new function.\n";

  function withStakes(files: Record<string, string>): string {
    const d = copyDefinition();
    mkdirSync(join(d, "stakes"));
    for (const [name, text] of Object.entries(files)) write(join(d, "stakes", name), text);
    return d;
  }

  test("valid stakes pass", () => {
    const r = validate(withStakes({ "no-any.md": RUN_STAKE, "docs.md": CRITERION_STAKE }));
    expect(r.returncode, r.stderr).toBe(0);
    expect(r.stdout).toContain("stakes/no-any.md (stake.schema.json)");
  });

  const BAD: Array<[string, string, string]> = [
    ["no front matter", "Just a rule.\n", "missing YAML front matter"],
    ["empty front matter", "---\n---\nRule.\n", "missing YAML front matter"],
    ["empty YAML front matter", "---\n\n---\nRule.\n", "must be object"],
    ["comment-only front matter", "---\n# comment\n---\nRule.\n", "must be object"],
    ["invalid YAML front matter", "---\ncheck: [unclosed\n---\nRule.\n", "front matter is not valid YAML"],
    ["empty body", "---\ncheck: x\nsuspended: false\n---\n  \n", "body is empty"],
    ["missing check", "---\nsuspended: false\n---\nRule.\n", "'check' is a required property"],
    ["missing suspended", "---\ncheck: x\n---\nRule.\n", "'suspended' is a required property"],
    ["empty criterion", "---\ncheck: ''\nsuspended: false\n---\nRule.\n", "check"],
    ["empty command", "---\ncheck:\n  run: ''\nsuspended: false\n---\nRule.\n", "check"],
    ["wrong check type", "---\ncheck: 3\nsuspended: false\n---\nRule.\n", "check"],
    ["non-boolean suspended", "---\ncheck: x\nsuspended: soon\n---\nRule.\n", "suspended"],
    ["unknown key", "---\ncheck: x\nsuspended: false\nease: 2\n---\nRule.\n", "additional property 'ease'"],
  ];
  test.each(BAD)("%s fails and names the file", (_n, text, msg) => {
    const r = validate(withStakes({ "bad.md": text }));
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("INVALID stakes/bad.md: ");
    expect(r.stderr).toContain(msg);
  });

  test("a non-Markdown file in stakes/ fails", () => {
    const r = validate(withStakes({ "notes.txt": "x" }));
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("stakes/notes.txt: not a stake");
  });
});
