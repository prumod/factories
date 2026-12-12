import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { load } from "../src/config.js";
import type { Run } from "../src/db.js";
import type { StageContext } from "../src/templates.js";
import { golden } from "./fixtures.js";
import { tmpPath, write } from "./helpers.js";

function makeMinimalV1Alpha2(root: string = tmpPath()): string {
  mkdirSync(join(root, "workers/foreman"), { recursive: true });
  mkdirSync(join(root, "workers/implementer"), { recursive: true });
  mkdirSync(join(root, "stages"), { recursive: true });
  mkdirSync(join(root, "runners"), { recursive: true });
  mkdirSync(join(root, "skills/triage"), { recursive: true });
  mkdirSync(join(root, "automations/issue-assigned"), { recursive: true });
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
      routes:
        - to: implement
          when: issue is ready
        - to: rejected
          when: issue is out of scope
    - id: implement
      worker: implementer
      routes:
        - to: done
          when: implementation complete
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
  implement: 40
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
    join(root, "workers/implementer/worker.md"),
    `---
description: Implements scoped changes in the target repository.
workerRole: IMPLEMENT
---
# Implementer
`,
  );

  write(join(root, "stages/triage.md"), "# Triage\nScope the issue.\n");
  write(join(root, "stages/implement.md"), "# Implement\nBuild the feature.\n");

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
    join(root, "automations/issue-assigned/automation.md"),
    `---
triggers:
  - provider: github
    event: issue_assigned
    filter:
      repos: [acme/app]
      assignees: [acme-bot]
      labels: [ready]
---
# Issue assigned
`,
  );

  write(join(root, "policies/egress.yaml"), "kind: egress\ndefault_action: deny\nallow:\n  - api.github.com\n");
  write(join(root, "policies/redaction.yaml"), "kind: redaction\nenv_values: []\npatterns: []\n");

  return root;
}

const SAMPLE_RUN = {
  id: "run-42",
  factory: "acme-factory",
  issue_ref: "acme/app#7",
  state: "IMPLEMENT",
  ticket: {
    number: 7,
    title: "Fix login",
    body: "",
    url: "https://github.com/acme/app/issues/7",
    labels: [],
    author: "alice",
    repo: "acme/app",
    ref: "acme/app#7",
    source: "github",
    state: "open",
    created_at: "2026-01-01T00:00:00Z",
    comments: [],
  },
  plan: {
    summary: "Update auth handler",
    steps: ["Edit auth.ts"],
    files_to_touch: ["src/auth.ts"],
    tests_to_add: ["test/auth.test.ts"],
    risk: "medium",
    risk_reason: "Touches auth",
  },
  verdict: {
    verdict: "pass",
    commit_sha: "abc1234",
    model: "example-opus-1",
    tamper_check: "clean",
    summary: "All checks passed",
    checks: [{ name: "tests", result: "pass", detail: "12 passed" }],
  },
  pr: { number: 12, url: "https://github.com/acme/app/pull/12" },
} as unknown as Run;

describe("core-owned .tsx templates", () => {
  test("renders Code host comments, PR body, dashboard chat prompt, and Run Thread prompt without per-repo messages/ or prompts/", () => {
    const dir = makeMinimalV1Alpha2();
    const cfg = load(dir);

    const deliverable = cfg.emit("deliverable", SAMPLE_RUN, {
      deliverable: "Fix login",
      verification: { run: "npm test" },
    });
    expect(deliverable).toContain("Fix login");
    expect(deliverable).toContain("npm test");
    expect(deliverable).toContain("run-42");

    const needsInfo = cfg.emit("needs-info", SAMPLE_RUN, { questions: ["Which OAuth provider?"] });
    expect(needsInfo).toContain("Which OAuth provider?");
    expect(needsInfo).toContain("run-42");

    const opAnswer = cfg.emit("operator-answer", SAMPLE_RUN, { answer: "Use GitHub OAuth." });
    expect(opAnswer).toContain("Use GitHub OAuth.");

    const opRetry = cfg.emit("operator-retry", SAMPLE_RUN, { note: "Retry after flaky CI." });
    expect(opRetry).toContain("Retry after flaky CI.");

    const planApproval = cfg.emit("plan-approval", SAMPLE_RUN, {});
    expect(planApproval).toContain("medium");
    expect(planApproval).toContain("/factory approve");

    const prOpened = cfg.emit("pr-opened", SAMPLE_RUN, {});
    expect(prOpened).toContain("https://github.com/acme/app/pull/12");

    const escalated = cfg.emit("escalated", SAMPLE_RUN, { reason: "CI failed twice" });
    expect(escalated).toContain("CI failed twice");

    const rejected = cfg.emit("rejected", SAMPLE_RUN, { reason: "Out of scope" });
    expect(rejected).toContain("Out of scope");

    const prBody = cfg.emit("pr-body", SAMPLE_RUN, {
      evidenceBranch: "factory/evidence/run-42",
      evidenceNames: ["test.log"],
      testOutput: "ok 12",
      lapses: [],
    });
    expect(prBody).toContain("Closes #7");
    expect(prBody).toContain("Verifier verdict");
    expect(prBody).toContain("The factory never merges.");

    const chatPrompt = cfg.chatPrompt([cfg]);
    expect(chatPrompt).toContain("acme-factory");
    expect(chatPrompt).toContain("acme/app");

    const runThreadPrompt = cfg.emit("run-thread-prompt", SAMPLE_RUN, {});
    expect(runThreadPrompt).toContain("run-42");
    expect(runThreadPrompt).toContain("acme-factory");
    expect(runThreadPrompt).toContain("acme/app#7");
  });
});

/** Every core template with the input its golden Markdown (test/golden/core-templates/<name>.md) was rendered from. */
const RENDERINGS: ReadonlyArray<readonly [string, (cfg: ReturnType<typeof load>) => string]> = [
  [
    "deliverable",
    (cfg) => cfg.emit("deliverable", SAMPLE_RUN, { deliverable: "Fix login", verification: { run: "npm test" } }),
  ],
  [
    "output-comment",
    (cfg) =>
      cfg.emit("output-comment", SAMPLE_RUN, {
        stage: "triage",
        output: "assessment",
        text: "Low risk; one file changes.",
      }),
  ],
  [
    "needs-info",
    (cfg) => cfg.emit("needs-info", SAMPLE_RUN, { questions: ["Which OAuth provider?", "Which scopes?"] }),
  ],
  ["operator-answer", (cfg) => cfg.emit("operator-answer", SAMPLE_RUN, { answer: "Use GitHub OAuth." })],
  ["operator-retry", (cfg) => cfg.emit("operator-retry", SAMPLE_RUN, { note: "Retry after flaky CI." })],
  ["plan-approval", (cfg) => cfg.emit("plan-approval", SAMPLE_RUN, {})],
  ["pr-opened", (cfg) => cfg.emit("pr-opened", SAMPLE_RUN, {})],
  ["escalated", (cfg) => cfg.emit("escalated", SAMPLE_RUN, { reason: "CI failed twice" })],
  ["rejected", (cfg) => cfg.emit("rejected", SAMPLE_RUN, { reason: "Out of scope" })],
  [
    "pr-body",
    (cfg) =>
      cfg.emit("pr-body", SAMPLE_RUN, {
        evidenceBranch: "factory/evidence/run-42",
        evidenceNames: ["test.log"],
        testOutput: "ok 12",
        lapses: [],
      }),
  ],
  ["chat-prompt", (cfg) => cfg.chatPrompt([cfg])],
  ["run-thread-prompt", (cfg) => cfg.emit("run-thread-prompt", SAMPLE_RUN, {})],
];

describe("core-owned .tsx templates: exact rendered output", () => {
  const cfg = load(makeMinimalV1Alpha2());

  test.each(RENDERINGS)("%s renders exactly its golden Markdown", (name, render) => {
    expect(render(cfg)).toBe(golden(`core-templates/${name}`));
  });
});

describe("core context around a Stage's Markdown, on a Stage of any kind", () => {
  test("a non-implement work Stage renders the enforced rules and the protected paths", () => {
    const cfg = load(makeMinimalV1Alpha2());
    const stage: StageContext = {
      id: "review",
      kind: "stage",
      label: "Review",
      workerPrompt: "",
      instructions: "# Review\nCheck the change.\n",
      verification: null,
      enforced: [{ stake: "no-secrets", rule: "Never commit credentials." }],
      routes: [],
      skills: [],
      goalRounds: false,
    };

    const out = cfg.emit("stage-prompt", { ...SAMPLE_RUN, fix_attempts: 0 }, { stage });

    expect(out).toContain("## Rules for this run");
    expect(out).toContain("Never commit credentials.");
    expect(out).toContain("## Do not edit");
    expect(out).toContain(".github/workflows/**");
  });
});
