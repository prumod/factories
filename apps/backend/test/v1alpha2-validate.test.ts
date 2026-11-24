import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
  approve-plan: 10080
  work.implement: 40
  work.verify: 30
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

  test.each(["scorers", "benchmarks", "hooks", "mcp"])("rejects unsupported out-of-scope key '%s' in factory.yaml", (key) => {
    const dir = makeValidV1Alpha2();
    edit(join(dir, "factory.yaml"), "base_branch: main", `base_branch: main\n${key}: []`);
    const r = validate(dir);
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain(key);
  });

  test.each(["webhook", "slack", "linear", "jira", "gitlab"])("rejects unimplemented trigger provider '%s'", (provider) => {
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
  });

  test("no third-party factory product references remain in schemas or layout docs", () => {
    const schemasDir = join(ROOT, "schemas");
    for (const file of readdirSync(schemasDir).filter((f) => f.endsWith(".json"))) {
      const content = readFileSync(join(schemasDir, file), "utf-8");
      expect(content.toLowerCase(), `schemas/${file} should not mention third-party factory products`).not.toContain("warp");
    }
    const layout = readFileSync(join(REPO, "docs/layout.md"), "utf-8");
    expect(layout.toLowerCase(), "docs/layout.md should not mention third-party factory products").not.toContain("warp");
  });
});
