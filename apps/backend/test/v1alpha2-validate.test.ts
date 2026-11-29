import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { load } from "../src/config.js";
import { REPO, ROOT, edit, tmpPath, validate, write } from "./helpers.js";

function makeValidV1Alpha2(root: string = tmpPath()): string {
  mkdirSync(join(root, "workers/foreman/skills/scoping"), { recursive: true });
  mkdirSync(join(root, "workers/implementer"), { recursive: true });
  mkdirSync(join(root, "workers/reviewer"), { recursive: true });
  mkdirSync(join(root, "stages"), { recursive: true });
  mkdirSync(join(root, "runners"), { recursive: true });
  mkdirSync(join(root, "skills/triage"), { recursive: true });
  mkdirSync(join(root, "skills/testing"), { recursive: true });
  mkdirSync(join(root, "automations/issue-assigned"), { recursive: true });
  mkdirSync(join(root, "automations/nightly"), { recursive: true });
  mkdirSync(join(root, "policies"), { recursive: true });

  write(
    join(root, "factory.yaml"),
    `schemaVersion: v1alpha2
name: acme-factory
description: Automated factory for Acme Corp.
alias: Acme
repositories:
  - owner: acme
    name: app
workerDefaults:
  model: example-sonnet-1
  runner: linux-small
blueprint:
  entry: triage
  stages:
    - id: triage
      worker: foreman
      skills: [triage, scoping]
      routes:
        - to: approve-plan
          when: issue needs approval
        - to: work.implement
          when: issue is ready
        - to: rejected
          when: issue is out of scope
    - id: approve-plan
      kind: gate
      label: Plan approval
      routes:
        - to: work.implement
          when: operator approves the plan
          label: Approve
        - to: triage
          when: operator requests changes
          label: Request changes
    - id: work
      label: Build and verify
      stages:
        - id: implement
          worker: implementer
          skills: [testing]
          goal_rounds: true
          routes:
            - to: work.verify
              when: implementation is committed
        - id: verify
          worker: reviewer
          routes:
            - to: done
              when: all checks pass
            - to: work.implement
              when: checks failed and fix is needed
            - to: escalated
              when: unrecoverable failure
max_fix_attempts: 2
max_goal_rounds: 3
max_concurrent_runs: 1
max_step_retries: 1
base_branch: main
protected_paths:
  - ".github/workflows/**"
poll_interval_seconds: 20
timeouts_minutes:
  triage: 15
  work.implement: 40
  work.verify: 30
gate_timeouts_minutes:
  approve-plan: 10080
sandbox_user:
  uid: 1000
  gid: 1000
notify:
  adapter: slack
  events: [ESCALATED, NEEDS_INFO]
git_author:
  name: acme-bot
  email: bot@acme.example
`,
  );

  write(
    join(root, "workers/foreman/worker.md"),
    `---
description: Triages incoming issues and coordinates runs.
workerRole: FOREMAN
---
# Foreman
`,
  );
  write(
    join(root, "workers/foreman/skills/scoping/SKILL.md"),
    `---
name: scoping
description: Scopes ambiguous issues into concrete deliverables.
---
# Scoping
`,
  );
  write(
    join(root, "workers/implementer/worker.md"),
    `---
description: Implements scoped changes in the target repository.
workerRole: IMPLEMENT
---
# Implementer
`,
  );
  write(
    join(root, "workers/reviewer/worker.md"),
    `---
description: Verifies committed changes against requirements.
workerRole: REVIEW
model: example-opus-1
---
# Reviewer
`,
  );

  write(join(root, "stages/triage.md"), "# Triage\nScope the issue.\n");
  write(join(root, "stages/work.implement.md"), "# Implement\nWrite code and tests.\n");
  write(join(root, "stages/work.verify.md"), "# Verify\nRun tests and review diff.\n");

  write(
    join(root, "runners/linux-small.yaml"),
    `description: Standard Linux sandbox
instanceShape:
  vcpus: 2
  memoryGb: 4
platform:
  os: linux
  linux:
    dockerImage: example/sandbox:latest
`,
  );

  write(
    join(root, "skills/triage/SKILL.md"),
    `---
name: triage
description: How to triage incoming issues accurately.
---
# Triage skill
`,
  );
  write(
    join(root, "skills/testing/SKILL.md"),
    `---
name: testing
description: How to write and run high-value tests.
---
# Testing skill
`,
  );

  write(
    join(root, "automations/issue-assigned/automation.md"),
    `---
entryStage: triage
triggers:
  - provider: github
    event: issue_assigned
    filter:
      repos: [acme/app]
      assignees: [acme-bot]
      labels: [ready]
  - provider: github
    event: issue_labeled
    filter:
      repos: [acme/app]
      labels: [urgent]
  - provider: github
    event: issue_comment
    filter:
      repos: [acme/app]
      authors: [alice]
  - provider: github
    event: pr_comment
    filter:
      repos: [acme/app]
---
# Issue assigned
`,
  );

  write(
    join(root, "automations/nightly/automation.md"),
    `---
entryStage: work.verify
triggers:
  - provider: schedule
    cron: "0 2 * * *"
---
# Nightly verification
`,
  );

  write(join(root, "policies/egress.yaml"), "kind: egress\ndefault_action: deny\nallow:\n  - api.github.com\n");
  write(join(root, "policies/redaction.yaml"), "kind: redaction\nenv_values: []\npatterns: []\n");

  return root;
}

describe("v1alpha2 definition loader and strict validator", () => {
  test("accepts a valid v1alpha2 definition with nested stages, gates, workers, skills, and automations", () => {
    const dir = makeValidV1Alpha2();
    const r = validate(dir);
    expect(r.returncode, r.stderr).toBe(0);

    const cfg = load(dir);
    expect(cfg.name).toBe("acme-factory");
    expect(cfg.defaultModel).toBe("example-sonnet-1");
    expect(cfg.defaultRunner).toBe("linux-small");
    expect(cfg.workers.size).toBe(3);
    expect(cfg.workers.get("foreman")?.workerRole).toBe("FOREMAN");
    expect(cfg.workers.get("foreman")?.skills.map((s) => s.name)).toEqual(["scoping"]);
    expect(cfg.blueprint?.entry).toBe("triage");
    expect(cfg.blueprint?.stages.has("work.implement")).toBe(true);
    expect(cfg.blueprint?.stages.get("approve-plan")?.kind).toBe("gate");
    expect(cfg.blueprint?.stages.get("work.implement")?.parent).toBe("work");
  });

  test("rejects schemaVersion: v1alpha1 with a clear migration error", () => {
    const dir = makeValidV1Alpha2();
    edit(join(dir, "factory.yaml"), "schemaVersion: v1alpha2", "schemaVersion: v1alpha1");
    const r = validate(dir);
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("v1alpha1");
    expect(r.stderr).toContain("v1alpha2");
  });

  test("rejects legacy agent* keys (agentDefaults, agents/ dir, agentType)", () => {
    const d1 = makeValidV1Alpha2();
    edit(join(d1, "factory.yaml"), "workerDefaults:", "agentDefaults:");
    const r1 = validate(d1);
    expect(r1.returncode).toBe(1);
    expect(r1.stderr).toContain("agentDefaults");

    const d2 = makeValidV1Alpha2();
    mkdirSync(join(d2, "agents/legacy"), { recursive: true });
    write(join(d2, "agents/legacy/agent.md"), "---\ndescription: Legacy agent.\nagentType: FOREMAN\n---\nBody\n");
    const r2 = validate(d2);
    expect(r2.returncode).toBe(1);
    expect(r2.stderr).toContain("agents/");

    const d3 = makeValidV1Alpha2();
    edit(join(d3, "workers/foreman/worker.md"), "workerRole: FOREMAN", "agentType: FOREMAN");
    const r3 = validate(d3);
    expect(r3.returncode).toBe(1);
    expect(r3.stderr).toContain("agentType");
  });

  test("rejects broken stage, worker, runner, skill, and route references", () => {
    // Missing worker
    const d1 = makeValidV1Alpha2();
    edit(join(d1, "factory.yaml"), "worker: implementer", "worker: ghost-worker");
    const r1 = validate(d1);
    expect(r1.returncode).toBe(1);
    expect(r1.stderr).toContain("ghost-worker");

    // Missing runner
    const d2 = makeValidV1Alpha2();
    edit(join(d2, "workers/foreman/worker.md"), "workerRole: FOREMAN", "workerRole: FOREMAN\nrunner: missing-runner");
    const r2 = validate(d2);
    expect(r2.returncode).toBe(1);
    expect(r2.stderr).toContain("missing-runner");

    // Missing skill referenced by stage
    const d3 = makeValidV1Alpha2();
    edit(join(d3, "factory.yaml"), "skills: [testing]", "skills: [nonexistent-skill]");
    const r3 = validate(d3);
    expect(r3.returncode).toBe(1);
    expect(r3.stderr).toContain("nonexistent-skill");

    // Broken route target
    const d4 = makeValidV1Alpha2();
    edit(join(d4, "factory.yaml"), "to: work.verify", "to: work.nowhere");
    const r4 = validate(d4);
    expect(r4.returncode).toBe(1);
    expect(r4.stderr).toContain("work.nowhere");

    // Missing stage markdown prompt
    const d5 = makeValidV1Alpha2();
    rmSync(join(d5, "stages/triage.md"));
    const r5 = validate(d5);
    expect(r5.returncode).toBe(1);
    expect(r5.stderr).toContain("triage");

    // Gate stage without routes
    const d6 = makeValidV1Alpha2();
    edit(
      join(d6, "factory.yaml"),
      `    - id: approve-plan
      kind: gate
      label: Plan approval
      routes:
        - to: work.implement
          when: operator approves the plan
          label: Approve
        - to: triage
          when: operator requests changes
          label: Request changes`,
      `    - id: approve-plan
      kind: gate
      label: Plan approval`,
    );
    const r6 = validate(d6);
    expect(r6.returncode).toBe(1);
    expect(r6.stderr).toContain("approve-plan");
  });

  test("rejects a gate's timeout under timeouts_minutes and a step's timeout under gate_timeouts_minutes, and names the key to use", () => {
    // A gate's limit under timeouts_minutes is never read: the gate would wait without a limit.
    const gateUnderSteps = makeValidV1Alpha2();
    edit(
      join(gateUnderSteps, "factory.yaml"),
      "timeouts_minutes:\n  triage: 15\n",
      "timeouts_minutes:\n  triage: 15\n  approve-plan: 30\n",
    );
    const r1 = validate(gateUnderSteps);
    expect(r1.returncode).toBe(1);
    expect(r1.stderr).toContain("blueprint stage 'approve-plan' is a gate");
    expect(r1.stderr).toContain("move 'approve-plan' to gate_timeouts_minutes");

    // A step's limit under gate_timeouts_minutes is never read: the step would get the 60-minute default.
    const stepUnderGates = makeValidV1Alpha2();
    edit(
      join(stepUnderGates, "factory.yaml"),
      "gate_timeouts_minutes:\n  approve-plan: 10080\n",
      "gate_timeouts_minutes:\n  approve-plan: 10080\n  work.implement: 40\n",
    );
    const r2 = validate(stepUnderGates);
    expect(r2.returncode).toBe(1);
    expect(r2.stderr).toContain("blueprint stage 'work.implement' is a step");
    expect(r2.stderr).toContain("move 'work.implement' to timeouts_minutes");
  });

  test("rejects a stage kind the blueprint does not know, so a gate can never be mistaken for a work stage", () => {
    const dir = makeValidV1Alpha2();
    edit(join(dir, "factory.yaml"), "      kind: gate", "      kind: approval");
    const r = validate(dir);
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("blueprint/stages");
    expect(r.stderr).toContain("kind");
  });

  test.each([
    ["worker: ghost-worker", "ghost-worker"],
    ["runner: missing-runner", "missing-runner"],
    ["skills: [nonexistent-skill]", "nonexistent-skill"],
  ])("rejects a gate Stage that names a %s the definition does not have", (line, name) => {
    const dir = makeValidV1Alpha2();
    edit(join(dir, "factory.yaml"), "      kind: gate\n", `      kind: gate\n      ${line}\n`);
    const r = validate(dir);
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("blueprint stage 'approve-plan' references unknown");
    expect(r.stderr).toContain(name);
  });

  test("accepts a gate Stage whose Worker the definition has, since the Stage runs that Worker when a person replies", () => {
    const dir = makeValidV1Alpha2();
    edit(join(dir, "factory.yaml"), "      kind: gate\n", "      kind: gate\n      worker: foreman\n");
    expect(validate(dir).returncode).toBe(0);
  });

  test.each(["scorers", "benchmarks", "hooks", "mcp"])(
    "rejects unsupported out-of-scope key '%s' in factory.yaml",
    (key) => {
      const dir = makeValidV1Alpha2();
      edit(join(dir, "factory.yaml"), "base_branch: main", `base_branch: main\n${key}: []`);
      const r = validate(dir);
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain(key);
    },
  );

  test.each(["webhook", "slack", "linear", "jira", "gitlab"])(
    "rejects unimplemented trigger provider '%s'",
    (provider) => {
      const dir = makeValidV1Alpha2();
      write(
        join(dir, "automations/nightly/automation.md"),
        `---
triggers:
  - provider: ${provider}
    event: something
---
# Unsupported
`,
      );
      const r = validate(dir);
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain(provider);
    },
  );

  test("rejects a factory.yaml without a blueprint", () => {
    const dir = makeValidV1Alpha2();
    const yaml = readFileSync(join(dir, "factory.yaml"), "utf8");
    write(join(dir, "factory.yaml"), yaml.replace(/^blueprint:[\s\S]*?(?=^max_fix_attempts:)/m, ""));
    const r = validate(dir);
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("INVALID factory.yaml: (root): 'blueprint' is a required property");
  });

  test("rejects a factory.yaml without workerDefaults", () => {
    const dir = makeValidV1Alpha2();
    edit(join(dir, "factory.yaml"), "workerDefaults:\n  model: example-sonnet-1\n  runner: linux-small\n", "");
    const r = validate(dir);
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("INVALID factory.yaml: (root): 'workerDefaults' is a required property");
  });

  test("rejects a definition without workers/ and one whose workers/ is empty", () => {
    const missing = makeValidV1Alpha2();
    rmSync(join(missing, "workers"), { recursive: true });
    const r1 = validate(missing);
    expect(r1.returncode).toBe(1);
    expect(r1.stderr).toContain("INVALID workers: no workers/<name>/worker.md found");

    const empty = makeValidV1Alpha2();
    rmSync(join(empty, "workers"), { recursive: true });
    mkdirSync(join(empty, "workers"));
    const r2 = validate(empty);
    expect(r2.returncode).toBe(1);
    expect(r2.stderr).toContain("INVALID workers: no workers/<name>/worker.md found");
  });

  test("rejects a top-level agents key in factory.yaml", () => {
    const dir = makeValidV1Alpha2();
    edit(join(dir, "factory.yaml"), "base_branch: main", "base_branch: main\nagents: []");
    const r = validate(dir);
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain(
      "INVALID factory.yaml: legacy key 'agents' is not supported in v1alpha2; use 'workers/<name>/worker.md'",
    );
  });

  describe("unsupported keys outside factory.yaml", () => {
    test("in a worker's front matter", () => {
      const dir = makeValidV1Alpha2();
      edit(join(dir, "workers/foreman/worker.md"), "workerRole: FOREMAN", "workerRole: FOREMAN\nhooks: []");
      const r = validate(dir);
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain(
        "INVALID workers/foreman/worker.md: unsupported key 'hooks' is out of scope for v1alpha2",
      );
    });

    test("in a stage Markdown file's front matter", () => {
      const dir = makeValidV1Alpha2();
      write(join(dir, "stages/triage.md"), "---\nmcp: []\n---\n# Triage\nScope the issue.\n");
      const r = validate(dir);
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain("INVALID stages/triage.md: unsupported key 'mcp' is out of scope for v1alpha2");
    });

    test("on a blueprint stage", () => {
      const dir = makeValidV1Alpha2();
      edit(
        join(dir, "factory.yaml"),
        "    - id: triage\n      worker: foreman\n",
        "    - id: triage\n      scorers: []\n      worker: foreman\n",
      );
      const r = validate(dir);
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain("INVALID factory.yaml: unsupported key 'scorers' is out of scope for v1alpha2");
    });

    test("in an automation's front matter", () => {
      const dir = makeValidV1Alpha2();
      edit(
        join(dir, "automations/nightly/automation.md"),
        "entryStage: work.verify",
        "entryStage: work.verify\nbenchmarks: []",
      );
      const r = validate(dir);
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain(
        "INVALID automations/nightly/automation.md: unsupported key 'benchmarks' is out of scope for v1alpha2",
      );
    });
  });

  test("rejects a blueprint entry or an automation entryStage that names no stage", () => {
    const entry = makeValidV1Alpha2();
    edit(join(entry, "factory.yaml"), "entry: triage", "entry: nowhere");
    const r1 = validate(entry);
    expect(r1.returncode).toBe(1);
    expect(r1.stderr).toContain(
      "INVALID factory.yaml: blueprint.entry 'nowhere' does not match any declared leaf stage",
    );

    const entryStage = makeValidV1Alpha2();
    edit(join(entryStage, "automations/nightly/automation.md"), "entryStage: work.verify", "entryStage: work.nowhere");
    const r2 = validate(entryStage);
    expect(r2.returncode).toBe(1);
    expect(r2.stderr).toContain(
      "INVALID automations/nightly/automation.md: entryStage 'work.nowhere' does not match any declared blueprint stage",
    );
  });

  test("rejects duplicate stage ids, top-level and nested", () => {
    const top = makeValidV1Alpha2();
    edit(
      join(top, "factory.yaml"),
      "    - id: approve-plan\n",
      "    - id: triage\n      worker: foreman\n      routes:\n        - to: done\n          when: nothing to do\n    - id: approve-plan\n",
    );
    const r1 = validate(top);
    expect(r1.returncode).toBe(1);
    expect(r1.stderr).toContain("INVALID factory.yaml: blueprint: duplicate stage id 'triage'");

    const nested = makeValidV1Alpha2();
    edit(
      join(nested, "factory.yaml"),
      "        - id: verify\n",
      "        - id: implement\n          worker: implementer\n          routes:\n            - to: work.verify\n              when: implementation is committed\n        - id: verify\n",
    );
    const r2 = validate(nested);
    expect(r2.returncode).toBe(1);
    expect(r2.stderr).toContain("INVALID factory.yaml: blueprint: duplicate stage id 'work.implement'");
  });

  test.each([
    ["worker", "      worker: foreman\n"],
    ["skills", "      skills: [triage]\n"],
    ["routes", "      routes:\n        - to: done\n          when: nothing to do\n"],
  ])(
    "rejects a group Stage that sets '%s': its child Stages hold the settings, so the key would be silently dropped",
    (key, text) => {
      const dir = makeValidV1Alpha2();
      edit(join(dir, "factory.yaml"), "      label: Build and verify\n", `      label: Build and verify\n${text}`);
      const r = validate(dir);
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain(
        `INVALID factory.yaml: blueprint stage 'work' holds child stages, so it cannot set '${key}'`,
      );
    },
  );

  test("rejects a work stage with no outgoing route, since the run would have no next Stage", () => {
    const dir = makeValidV1Alpha2();
    edit(
      join(dir, "factory.yaml"),
      "    - id: approve-plan\n",
      "    - id: review-notes\n      worker: foreman\n      prompt: Summarize the open questions.\n    - id: approve-plan\n",
    );
    const r = validate(dir);
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain(
      "INVALID factory.yaml: blueprint stage 'review-notes' (work) must declare at least one outgoing route",
    );
  });

  test.each(["done", "escalated", "rejected"])(
    "rejects a stage whose ID is the terminal outcome '%s': a route to that name always ends the run",
    (name) => {
      const dir = makeValidV1Alpha2();
      edit(
        join(dir, "factory.yaml"),
        "    - id: approve-plan\n",
        `    - id: ${name}\n      worker: foreman\n      routes:\n        - to: rejected\n          when: nothing to do\n    - id: approve-plan\n`,
      );
      const r = validate(dir);
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain(`blueprint: stage id '${name}' is reserved for a terminal outcome`);
    },
  );

  test("rejects a worker-local skill reference that names no skill", () => {
    const dir = makeValidV1Alpha2();
    edit(join(dir, "workers/foreman/worker.md"), "workerRole: FOREMAN", "workerRole: FOREMAN\nskills: [ghost-skill]");
    const r = validate(dir);
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain(
      "INVALID workers/foreman/worker.md: skill 'ghost-skill' not found in skills/ or workers/foreman/skills/",
    );
  });

  test("accepts a worker-local skill reference that names a worker-local skill", () => {
    const dir = makeValidV1Alpha2();
    edit(join(dir, "workers/foreman/worker.md"), "workerRole: FOREMAN", "workerRole: FOREMAN\nskills: [scoping]");
    const r = validate(dir);
    expect(r.returncode, r.stderr).toBe(0);
  });

  test("rejects a stage Markdown file that names an unknown worker or runner", () => {
    const worker = makeValidV1Alpha2();
    write(join(worker, "stages/triage.md"), "---\nworker: ghost-worker\n---\n# Triage\nScope the issue.\n");
    const r1 = validate(worker);
    expect(r1.returncode).toBe(1);
    expect(r1.stderr).toContain(
      "INVALID stages/triage.md: worker 'ghost-worker' has no workers/ghost-worker/worker.md",
    );

    const runner = makeValidV1Alpha2();
    write(join(runner, "stages/triage.md"), "---\nrunner: ghost-runner\n---\n# Triage\nScope the issue.\n");
    const r2 = validate(runner);
    expect(r2.returncode).toBe(1);
    expect(r2.stderr).toContain("INVALID stages/triage.md: runner 'ghost-runner' has no runners/ghost-runner.yaml");
  });

  describe("schedule cron expressions", () => {
    function withCron(cron: string): string {
      const dir = makeValidV1Alpha2();
      edit(join(dir, "automations/nightly/automation.md"), 'cron: "0 2 * * *"', `cron: "${cron}"`);
      return dir;
    }

    test.each([
      ["a b c d e", "minute 'a' is not valid cron syntax"],
      ["0 2 * *", "must have 5 fields, found 4"],
      ["60 2 * * *", "minute '60' is outside 0-59"],
      ["0 24 * * *", "hour '24' is outside 0-23"],
      ["0 2 0 * *", "day of month '0' is outside 1-31"],
      ["0 2 32 * *", "day of month '32' is outside 1-31"],
      ["0 2 * 13 *", "month '13' is outside 1-12"],
      ["0 2 * * 8", "day of week '8' is outside 0-7"],
      ["*/0 2 * * *", "minute '*/0' has a step below 1"],
      ["30-10 2 * * *", "minute '30-10' is a range that runs backwards"],
      ["1,,2 2 * * *", "minute '1,,2' is not valid cron syntax"],
    ])("rejects '%s'", (cron, reason) => {
      const r = validate(withCron(cron));
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain(`INVALID automations/nightly/automation.md: schedule cron '${cron}': ${reason}`);
    });

    test.each(["0 2 * * *", "*/15 0-6,12 1-31/2 1,6,12 0-7", "0 0 1 1 7", "59 23 31 12 0"])("accepts '%s'", (cron) => {
      const r = validate(withCron(cron));
      expect(r.returncode, r.stderr).toBe(0);
    });
  });

  describe("schedule automation names", () => {
    test("an automation with a schedule trigger is named with letters, digits, '.', '_' and '-' only", () => {
      const bad = makeValidV1Alpha2();
      renameSync(join(bad, "automations/nightly"), join(bad, "automations/night ly"));
      const r = validate(bad);
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain(
        "INVALID automations/night ly/automation.md: an automation with a schedule trigger must be named with letters, digits, '.', '_' and '-' only: its runs' keys carry the name",
      );

      const good = makeValidV1Alpha2();
      renameSync(join(good, "automations/nightly"), join(good, "automations/night.ly_2-x"));
      const ok = validate(good);
      expect(ok.returncode, ok.stderr).toBe(0);
    });
  });

  describe("schedule timezones and issue_labeled filters", () => {
    test("accepts an IANA timezone and rejects an unknown one", () => {
      const good = makeValidV1Alpha2();
      edit(
        join(good, "automations/nightly/automation.md"),
        'cron: "0 2 * * *"',
        'cron: "0 2 * * *"\n    timezone: Europe/Lisbon',
      );
      const ok = validate(good);
      expect(ok.returncode, ok.stderr).toBe(0);

      const bad = makeValidV1Alpha2();
      edit(
        join(bad, "automations/nightly/automation.md"),
        'cron: "0 2 * * *"',
        'cron: "0 2 * * *"\n    timezone: Mars/Olympus',
      );
      const r = validate(bad);
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain(
        "INVALID automations/nightly/automation.md: schedule timezone 'Mars/Olympus' is not an IANA timezone name",
      );
    });

    test("an issue_labeled trigger must name the labels whose addition starts a run", () => {
      const dir = makeValidV1Alpha2();
      edit(
        join(dir, "automations/issue-assigned/automation.md"),
        "      labels: [urgent]\n",
        "      assignees: [acme-bot]\n",
      );
      const r = validate(dir);
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain(
        "INVALID automations/issue-assigned/automation.md: an issue_labeled trigger needs filter.labels",
      );
    });
  });

  describe("issue_assigned filters", () => {
    const REJECTED =
      "INVALID automations/issue-assigned/automation.md: an issue_assigned trigger needs filter.assignees and filter.labels";

    test("an issue_assigned trigger must name its assignees and its labels", () => {
      const noAssignees = makeValidV1Alpha2();
      edit(join(noAssignees, "automations/issue-assigned/automation.md"), "      assignees: [acme-bot]\n", "");
      const r1 = validate(noAssignees);
      expect(r1.returncode).toBe(1);
      expect(r1.stderr).toContain(REJECTED);

      const noLabels = makeValidV1Alpha2();
      edit(join(noLabels, "automations/issue-assigned/automation.md"), "      labels: [ready]\n", "");
      const r2 = validate(noLabels);
      expect(r2.returncode).toBe(1);
      expect(r2.stderr).toContain(REJECTED);
    });
  });

  test("no third-party factory product references remain in schemas or layout docs", () => {
    const schemasDir = join(ROOT, "schemas");
    for (const file of readdirSync(schemasDir).filter((f) => f.endsWith(".json"))) {
      const content = readFileSync(join(schemasDir, file), "utf8");
      expect(content.toLowerCase(), `schemas/${file} should not mention third-party factory products`).not.toContain(
        "warp",
      );
    }
    for (const doc of ["docs/layout.md", "docs/running.md"]) {
      const text = readFileSync(join(REPO, doc), "utf8");
      expect(text.toLowerCase(), `${doc} should not mention third-party factory products`).not.toContain("warp");
    }
  });
});
