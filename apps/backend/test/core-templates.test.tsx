import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { load } from "../src/config.js";
import type { Run } from "../src/db.js";
import type { StageContext } from "../src/templates.js";
import { golden } from "./fixtures.js";
import { tmpPath, write } from "./helpers.js";

function makeDefinition(root: string = tmpPath()): string {
  mkdirSync(join(root, "workers/foreman"), { recursive: true });
  mkdirSync(join(root, "workers/implementer"), { recursive: true });
  mkdirSync(join(root, "stages"), { recursive: true });
  mkdirSync(join(root, "runners"), { recursive: true });
  mkdirSync(join(root, "skills/triage"), { recursive: true });
  mkdirSync(join(root, "automations/issue-assigned"), { recursive: true });
  mkdirSync(join(root, "policies"), { recursive: true });

  write(
    join(root, "factory.yaml"),
    `schemaVersion: "0.1"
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
  worker: foreman
  start: { to: triage }
  stages:
    triage: { worker: foreman, prompt: { file: stages/triage.md }, to: implement }
    implement: { worker: implementer, prompt: { file: stages/implement.md }, to: end }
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
  events: [ESCALATED, AWAIT_GATE]
git_author:
  name: acme-bot
  email: bot@acme.example
`,
  );

  write(
    join(root, "workers/foreman/worker.md"),
    `---
description: Triages incoming issues and coordinates runs.
workerRole: foreman
---
# Foreman
`,
  );

  write(
    join(root, "workers/implementer/worker.md"),
    `---
description: Implements scoped changes in the target repository.
workerRole: implement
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
  test("renders Code host comments and the PR body without per-repo messages/ or prompts/", () => {
    const dir = makeDefinition();
    const cfg = load(dir);

    const deliverable = cfg.emit("deliverable", SAMPLE_RUN, {
      deliverable: "Fix login",
      verification: { run: "npm test" },
    });
    expect(deliverable).toContain("Fix login");
    expect(deliverable).toContain("npm test");
    expect(deliverable).toContain("run-42");

    const opRetry = cfg.emit("operator-retry", SAMPLE_RUN, { note: "Retry after flaky CI." });
    expect(opRetry).toContain("Retry after flaky CI.");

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
  ["operator-retry", (cfg) => cfg.emit("operator-retry", SAMPLE_RUN, { note: "Retry after flaky CI." })],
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
];

describe("the Foreman's Run Thread prompt", () => {
  test.each([false, true])(
    "tells the Foreman to say it could not read the runs, never to guess, when the read tools are missing (question: %s)",
    (question) => {
      const cfg = load(makeDefinition());

      const prompt = cfg.emit("foreman-reply-prompt", SAMPLE_RUN, { workerPrompt: "Drive the run.", question });

      expect(prompt).toContain("If those tools are not available in this turn");
      expect(prompt).toContain("never guess run data");
    },
  );
});

describe("core-owned .tsx templates: exact rendered output", () => {
  const cfg = load(makeDefinition());

  test.each(RENDERINGS)("%s renders exactly its golden Markdown", (name, render) => {
    expect(render(cfg)).toBe(golden(`core-templates/${name}`));
  });
});

describe("core context around a Stage's Markdown, on a Stage of any kind", () => {
  test("a non-implement work Stage renders the enforced rules and the protected paths", () => {
    const cfg = load(makeDefinition());
    const stage: StageContext = {
      id: "review",
      kind: "stage",
      label: "Review",
      workerPrompt: "",
      instructions: "# Review\nCheck the change.\n",
      verification: null,
      enforced: [{ stake: "no-secrets", rule: "Never commit credentials." }],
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

describe("text a model wrote", () => {
  const mention = "ping @acme/security and @alice";
  const defused = "ping @‍acme/security and @‍alice";
  const cfg = () => load(makeDefinition());

  test.each([
    ["deliverable", () => cfg().emit("deliverable", SAMPLE_RUN, { deliverable: mention, verification: "run it" })],
    [
      "deliverable's verification",
      () => cfg().emit("deliverable", SAMPLE_RUN, { deliverable: "d", verification: mention }),
    ],
    [
      "output-comment",
      () => cfg().emit("output-comment", SAMPLE_RUN, { stage: "plan", output: "summary", text: mention }),
    ],
    ["escalated", () => cfg().emit("escalated", SAMPLE_RUN, { reason: mention })],
    ["rejected", () => cfg().emit("rejected", SAMPLE_RUN, { reason: mention })],
  ])("mentions no one in a %s comment", (_name, render) => {
    const body = render();

    expect(body).toContain(defused);
    expect(body).not.toMatch(/@(?!‍)/);
  });

  test("mentions no one in a pull request body's plan, verdict summary or checks", () => {
    const run = {
      ...SAMPLE_RUN,
      plan: { ...SAMPLE_RUN.plan, summary: mention, steps: [mention], risk_reason: mention },
      verdict: {
        ...SAMPLE_RUN.verdict,
        summary: mention,
        checks: [{ name: mention, result: "pass", detail: mention }],
      },
    } as Run;

    const body = cfg().emit("pr-body", run, { evidenceBranch: null, evidenceNames: [], testOutput: "", lapses: [] });

    expect(body.split(defused)).toHaveLength(7);
    expect(body).not.toMatch(/@(?!‍)/);
  });

  test("a gate reason's mention stays defused where Markdown escaping would unwrap its code", () => {
    const body = cfg().emit("gate-wait", SAMPLE_RUN, {
      name: "review",
      prompt: "ok?",
      reason: "see `@alice`",
      threadUrl: null,
    });

    expect(body).not.toMatch(/@(?!‍)/);
  });

  describe("keeps what is not a mention", () => {
    const render = (text: string) => cfg().emit("escalated", SAMPLE_RUN, { reason: text });

    test("an email address", () => {
      expect(render("write to dev@example.com")).toContain("write to dev@example.com");
      expect(render("write to dev&#64;example.com")).toContain("write to dev&#64;example.com");
    });

    test("an @ that no login follows", () => {
      expect(render("a lone @ and @-dash and trailing @")).toContain("a lone @ and @-dash and trailing @");
    });

    test("defuses a mention in plain text, at the start and after punctuation", () => {
      const body = render("@alice, (@bob) and @acme/security");

      expect(body).toContain("@‍alice, (@‍bob) and @‍acme/security");
    });
  });

  describe("defuses a mention wherever Markdown puts it", () => {
    const render = (text: string) => cfg().emit("escalated", SAMPLE_RUN, { reason: text });

    test.each([
      ["an inline code span", "run `bun add @scope/pkg` now"],
      ["a fenced code block", "before\n```ts\nimport x from '@scope/pkg';\n```\nafter"],
      ["emphasis", "_@alice_ and __@acme/security__ and *@bob*"],
      ["an unbalanced fence in a line", "hello ``` @alice"],
      ["an unbalanced tilde fence in a line", "hello ~~~ @alice"],
      ["a fence closed by a longer fence", "```\nx\n``````\n@alice"],
      ["a backtick in a fence's info string", "```a`b\n@alice"],
      ["an escaped backtick", "\\` @alice \\`"],
      ["a code span that a heading interrupts", "`start\n# @alice\n`"],
      ["a code span that a quote interrupts", "`start\n> @alice\n`"],
      ["a code span that a list interrupts", "`start\n- @alice\n`"],
      ["a backslash", String.raw`\@alice`],
      ["a decimal reference", "&#64;alice"],
      ["a padded decimal reference", "&#0064;alice"],
      ["a hexadecimal reference", "&#x40;alice and &#X40;bob"],
      ["a named reference", "&commat;alice"],
      ["a reference to the login", "@&#97;lice"],
    ])("in %s", (_name, text) => {
      const body = render(text);

      expect(body).not.toMatch(/(?<![A-Za-z0-9])(?:@|&#0*64;|&#x0*40;|&commat;)(?=[A-Za-z0-9&])/i);
      expect(body.match(/@|&#x?0*(?:64|40);|&commat;/gi)?.length ?? 0).toBe(
        body.match(/(?:@|&#x?0*(?:64|40);|&commat;)\u200d/gi)?.length ?? 0,
      );
    });
  });

  describe("in a pull request body or a comment", () => {
    const pr = (fields: Record<string, unknown>, data: Record<string, unknown> = {}) =>
      cfg().emit(
        "pr-body",
        { ...SAMPLE_RUN, ...fields },
        {
          evidenceBranch: null,
          evidenceNames: [],
          testOutput: "",
          lapses: [],
          ...data,
        },
      );
    const live = /(?<![A-Za-z0-9])@(?=[A-Za-z0-9])/;

    test("a lapse's reason", () => {
      const body = pr(
        {},
        { lapses: [{ stake: "no-secrets", violation_count: 1, reason: "see @judy and `@acme/sec`" }] },
      );

      expect(body).toContain("see @‍judy and `@‍acme/sec`");
      expect(body).not.toMatch(live);
    });

    test("a check's name and detail, cut before they are defused", () => {
      const detail = `${"x".repeat(197)} @grace`;
      const body = pr({
        verdict: { ...SAMPLE_RUN.verdict, checks: [{ name: "`a | @frank`", result: "pass", detail }] },
      });

      expect(body).toContain("| `a \\| @‍frank` | pass |");
      expect(body).not.toMatch(live);
      expect(body).toContain(`${"x".repeat(197)} @‍g |`);
    });

    test("test output that closes its fence", () => {
      const body = pr({}, { testOutput: "ok\n```\n@ivan\n```\n" });

      expect(body).not.toMatch(live);
      expect(body).toContain("````\nok\n```\n@‍ivan\n```\n\n````");
    });

    test("an evidence file name that closes its link label", () => {
      const body = pr({}, { evidenceBranch: "b", evidenceNames: ["a] @heidi [b.txt", "@x@y.png"] });

      expect(body).not.toMatch(live);
      expect(body).toContain(String.raw`[a\] @‍heidi \[b.txt](https://github.com/`);
      expect(body).toContain("blob/b/a%5D%20%40heidi%20%5Bb.txt)");
    });

    test("a verification command that closes its code span", () => {
      const body = cfg().emit("deliverable", SAMPLE_RUN, { deliverable: "d", verification: { run: "echo ` @kate `" } });

      expect(body).not.toMatch(live);
      expect(body).toContain("`` echo ` @‍kate ` ``");
    });

    test("an operator's note and a pull request's link", () => {
      expect(cfg().emit("operator-retry", SAMPLE_RUN, { note: "ask @alice" })).toContain("ask @‍alice");
    });
  });

  test("leaves the prompts for the workers as they are", () => {
    const out = cfg().emit("foreman-reply-prompt", SAMPLE_RUN, { workerPrompt: "Ask @alice.", question: false });

    expect(out).toContain("Ask @alice.");
    expect(out).not.toContain("\u200d");
  });
});
