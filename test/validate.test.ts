import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { main } from "../src/validate.js";
import { AUTOMATION, ROOT, copyDefinition, edit, read, tmpPath, validate, write } from "./helpers.js";

/** Each invalid-definition case of tests/test_validate.py: a name, the mutation, and what stderr must show. */
interface Case {
  name: string;
  mutate: (d: string) => void;
  stderr?: string;
}

const SPEC_AGENT =
  "---\ndescription: Writes the implementation plan for the scoped deliverable.\nagentType: SPEC\n---\n# Spec\n";

const INVALID: Case[] = [
  {
    name: "test_malformed_factory_yaml_fails",
    mutate: (d) => write(join(d, "factory.yaml"), "schemaVersion: v1alpha1\nrepositories: [unclosed\n"),
  },
  {
    name: "test_schema_failing_factory_yaml_fails",
    mutate: (d) => edit(join(d, "factory.yaml"), "max_fix_attempts: 2", "max_fix_attempts: many"),
    stderr: "max_fix_attempts",
  },
  {
    name: "test_wrong_schema_version_fails",
    mutate: (d) => edit(join(d, "factory.yaml"), "schemaVersion: v1alpha1", "schemaVersion: v2"),
  },
  {
    name: "test_reviewer_on_the_implementer_model_fails",
    mutate: (d) => edit(join(d, "agents/reviewer/agent.md"), "model: claude-opus-5-5\n", ""),
    stderr: "different model",
  },
  {
    name: "test_two_foremen_fail",
    mutate: (d) => cpSync(join(d, "agents/foreman"), join(d, "agents/foreman-two"), { recursive: true }),
    stderr: "FOREMAN",
  },
  {
    name: "test_unknown_agent_type_fails",
    mutate: (d) => edit(join(d, "agents/foreman/agent.md"), "agentType: FOREMAN", "agentType: PLANNER"),
  },
  {
    name: "test_agent_without_front_matter_fails",
    mutate: (d) => write(join(d, "agents/implementer/agent.md"), "# Implementer\nNo front matter.\n"),
  },
  {
    name: "test_missing_runner_fails",
    mutate: (d) => renameSync(join(d, "runners/linux-small.yaml"), join(d, "runners/other.yaml")),
    stderr: "linux-small",
  },
  {
    name: "test_runner_without_image_fails",
    mutate: (d) => edit(join(d, "runners/linux-small.yaml"), "dockerImage:", "image:"),
  },
  {
    name: "test_automation_with_unknown_event_fails",
    mutate: (d) => edit(join(d, AUTOMATION), "event: issue_assigned", "event: issue_labeled"),
  },
  {
    name: "test_automation_repo_outside_repositories_fails",
    mutate: (d) => {
      const text = read(join(d, AUTOMATION));
      const repo = text.split("repos: [")[1]!.split("]")[0]!;
      edit(join(d, AUTOMATION), `repos: [${repo}]`, "repos: [someone/elsewhere]");
    },
    stderr: "someone/elsewhere",
  },
  {
    name: "test_skill_name_must_match_directory",
    mutate: (d) => edit(join(d, "skills/triage/SKILL.md"), "name: triage", "name: other"),
  },
  {
    name: "test_automation_without_assignees_fails",
    mutate: (d) => {
      const f = join(d, AUTOMATION);
      write(f, read(f).split(/(?<=\n)/).filter((l) => !l.includes("assignees:")).join(""));
    },
    stderr: "assignees",
  },
  {
    name: "test_missing_step_skill_fails",
    mutate: (d) => rmSync(join(d, "skills/verify"), { recursive: true }),
    stderr: "verify",
  },
];

// Cases beyond tests/test_validate.py. Each one is also compared with the Python validator.
const EXTRA_INVALID: Case[] = [
  { name: "empty factory.yaml", mutate: (d) => write(join(d, "factory.yaml"), ""), stderr: "empty document" },
  { name: "missing factory.yaml", mutate: (d) => rmSync(join(d, "factory.yaml")), stderr: "factory.yaml: missing" },
  { name: "factory.yaml is a list", mutate: (d) => write(join(d, "factory.yaml"), "- a\n- b\n") },
  { name: "no runners", mutate: (d) => rmSync(join(d, "runners"), { recursive: true }), stderr: "no runners/<name>.yaml found" },
  { name: "no agents", mutate: (d) => rmSync(join(d, "agents"), { recursive: true }), stderr: "no agents/<name>/agent.md found" },
  { name: "no foreman", mutate: (d) => rmSync(join(d, "agents/foreman"), { recursive: true }), stderr: "exactly one agent with agentType FOREMAN" },
  {
    name: "two SPEC agents",
    mutate: (d) => {
      for (const n of ["spec", "spec-two"]) {
        mkdirSync(join(d, "agents", n));
        write(join(d, "agents", n, "agent.md"), SPEC_AGENT);
      }
    },
    stderr: "at most one agent with agentType SPEC",
  },
  {
    name: "agent runner has no runner file",
    mutate: (d) => edit(join(d, "agents/foreman/agent.md"), "agentType: FOREMAN", "agentType: FOREMAN\nrunner: nowhere"),
    stderr: "runner 'nowhere' has no runners/nowhere.yaml",
  },
  {
    name: "agent front matter is not YAML",
    mutate: (d) => write(join(d, "agents/foreman/agent.md"), "---\nagentType: [unclosed\n---\nbody\n"),
    stderr: "front matter is not valid YAML",
  },
  {
    name: "agent body is empty after front matter",
    mutate: (d) => write(join(d, "agents/foreman/agent.md"), "---\nagentType: FOREMAN\ndescription: A foreman that triages every incoming issue.\n---\n   \n"),
    stderr: "body is empty",
  },
  {
    name: "no automations",
    mutate: (d) => rmSync(join(d, "automations"), { recursive: true }),
    stderr: "no automations/<name>/automation.md found",
  },
  {
    name: "automation filter lacks the target repository",
    mutate: (d) => {
      const f = join(d, "factory.yaml");
      edit(f, "repositories:\n  - owner: prumod\n    name: factory-test\n", "repositories:\n  - owner: prumod\n    name: factory-test\n  - owner: other\n    name: repo\n");
      const a = join(d, AUTOMATION);
      const repo = read(a).split("repos: [")[1]!.split("]")[0]!;
      edit(a, `repos: [${repo}]`, "repos: [other/repo]");
    },
    stderr: "filter repos must include the target",
  },
  { name: "no skills", mutate: (d) => rmSync(join(d, "skills"), { recursive: true }), stderr: "no skills found" },
  {
    name: "skill directory without SKILL.md",
    mutate: (d) => mkdirSync(join(d, "skills/extra")),
    stderr: "missing SKILL.md",
  },
  {
    name: "agent-local skill with the wrong name",
    mutate: (d) => {
      mkdirSync(join(d, "agents/foreman/skills/local"), { recursive: true });
      write(join(d, "agents/foreman/skills/local/SKILL.md"), "---\nname: other\ndescription: A local skill.\n---\nbody\n");
    },
  },
  { name: "missing egress policy", mutate: (d) => rmSync(join(d, "policies/egress.yaml")), stderr: "missing (the egress policy)" },
  { name: "missing redaction policy", mutate: (d) => rmSync(join(d, "policies/redaction.yaml")), stderr: "missing (the redaction policy)" },
  { name: "policy is not YAML", mutate: (d) => write(join(d, "policies/egress.yaml"), "allow: [unclosed\n"), stderr: "not valid YAML" },
  { name: "unknown message file", mutate: (d) => write(join(d, "messages/surprise.md"), "hello\n"), stderr: "unknown message" },
  { name: "empty message file", mutate: (d) => write(join(d, "messages/escalated.md"), "  \n"), stderr: "escalated.md: empty" },
  {
    name: "unknown placeholder in an HTML comment",
    mutate: (d) => write(join(d, "messages/escalated.md"), "<!-- {{nope}} -->\nStopped\n"),
    stderr: "unknown placeholders ['nope']",
  },
  {
    name: "a placeholder another message offers",
    mutate: (d) => write(join(d, "messages/escalated.md"), "Stopped {{pr_url}}\n"),
    stderr: "allowed: ['run_id', 'reason']",
  },
];

interface Verdict {
  code: number;
  /** the INVALID lines, with the library-specific part of schema errors removed */
  invalid: string[];
  /** the files that have a problem */
  files: string[];
}

function summarize(code: number, stderr: string): Verdict {
  const invalid = stderr.split("\n").filter((l) => l.startsWith("INVALID "));
  const files = [...new Set(invalid.map((l) => l.slice("INVALID ".length).split(": ")[0]!))].sort();
  // Schema errors differ in wording and count between ajv and jsonschema; every other error is the same text.
  // YAML parse errors differ in wording between the libraries too.
  const own = invalid
    .filter((l) => !l.includes(" [schema "))
    .map((l) => l.replace(/(not valid YAML:).*$/, "$1"))
    .sort();
  return { code, invalid: own, files };
}

function viaTypeScript(dir: string): Verdict {
  const r = validate(dir);
  return summarize(r.returncode, r.stderr);
}

function viaPython(dir: string): Verdict {
  const r = spawnSync("python3", ["-I", join(ROOT, "scripts", "validate.py"), dir], { encoding: "utf-8" });
  expect(r.error).toBeUndefined();
  return summarize(r.status ?? -1, r.stderr);
}

describe("validate", () => {
  test("test_repo_definition_is_valid", () => {
    const r = validate(ROOT);
    expect(r.returncode, r.stderr).toBe(0);
  });

  test("test_definition_copy_is_valid", () => {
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

  test("test_optional_spec_agent_is_valid", () => {
    const d = copyDefinition();
    mkdirSync(join(d, "agents/spec"));
    write(join(d, "agents/spec/agent.md"), SPEC_AGENT);
    const r = validate(d);
    expect(r.returncode, r.stderr).toBe(0);
  });
});

describe("validate: gaps the Python tests do not cover", () => {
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
    const err: string[] = [];
    const io = { out: () => {}, err: (l: string) => err.push(l) };
    expect(main([], io)).toBe(2);
    expect(main([join(tmpPath(), "nope")], io)).toBe(2);
    expect(main(["a", "b"], io)).toBe(2);
    expect(err).toHaveLength(3);
    expect(err[0]).toContain("usage");
  });

  test("the summary line counts checked files and problems", () => {
    const ok = validate(ROOT);
    expect(ok.stdout).toMatch(/\n32 files checked, 0 problems\n$/);
    const d = copyDefinition();
    rmSync(join(d, "messages/rejected.md"));
    const bad = validate(d);
    expect(bad.stdout).toMatch(/\n31 files checked, 1 problems\n$/);
    expect(bad.stderr).toContain("INVALID messages: missing rejected.md");
  });

  test("a front matter that is empty is skipped without a message, like the Python validator", () => {
    const d = copyDefinition();
    write(join(d, "skills/extra.md"), "");
    mkdirSync(join(d, "skills/extra"));
    write(join(d, "skills/extra/SKILL.md"), "---\n\n---\nbody\n");
    const ts = viaTypeScript(d);
    const py = viaPython(d);
    expect(ts).toEqual(py);
  });

  test("duplicate YAML keys are accepted (the last wins), like PyYAML", () => {
    const d = copyDefinition();
    edit(join(d, "factory.yaml"), "max_fix_attempts: 2", "max_fix_attempts: 2\nmax_fix_attempts: 3");
    const ts = viaTypeScript(d);
    expect(ts.code).toBe(0);
    expect(viaPython(d)).toEqual(ts);
  });

  test("output lines match the Python validator on the repo", () => {
    const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf-8" });
    const py = run("python3", ["-I", join(ROOT, "scripts", "validate.py"), ROOT]);
    const ts = validate(ROOT);
    expect(ts.stdout).toBe(py.stdout);
    expect(ts.stderr).toBe(py.stderr);
    expect(ts.returncode).toBe(py.status);
  });
});

describe("validate: same verdict as scripts/validate.py", () => {
  test("on the repo definition", () => {
    expect(viaTypeScript(ROOT)).toEqual(viaPython(ROOT));
    expect(viaTypeScript(ROOT).code).toBe(0);
  });

  for (const c of [...INVALID, ...EXTRA_INVALID]) {
    test(`exit code and problem files agree: ${c.name}`, () => {
      const d = copyDefinition();
      c.mutate(d);
      const ts = viaTypeScript(d);
      const py = viaPython(d);
      expect(py.code).toBe(1);
      expect(ts.code).toBe(py.code);
      expect(ts.files).toEqual(py.files);
      expect(ts.invalid).toEqual(py.invalid);
    });
  }
});
