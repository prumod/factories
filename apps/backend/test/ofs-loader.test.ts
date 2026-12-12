import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { canStopRunState } from "@factory/api/run-states";

import { assignmentFor } from "../src/blueprint.js";
import { load } from "../src/config.js";
import type { Dict } from "../src/config.js";
import { Redactor } from "../src/redact.js";
import { ROOT, copyDefinition, read, tmpPath, validate, write } from "./helpers.js";
import { flatOfs, nestedOfs, writeOfsFile } from "./ofs-definition.js";

test("loads a flat OFS definition and validates it through the CLI entry point", () => {
  const root = flatOfs();
  const checked = validate(root);
  const factory = load(root);
  expect(checked.stderr).toBe("");
  expect(checked.returncode).toBe(0);
  expect(factory.entryStage(null)).toBe("implement");
  expect(factory.blueprint?.stages.get("verify")).toMatchObject({
    label: "Verify the change",
    prompt: "Run the checks and report a verdict.",
    inputs: "The changed repository",
    outputs: "A verdict",
    routes: [{ to: "end" }],
  });
  expect(assignmentFor(factory, "verify")).toMatchObject({ worker: "checker", kind: "verify", model: "test-model" });
  expect(factory.runner("linux").image).toBe("factory-test:1");
});

function rejects(root: string, reason: RegExp): void {
  const checked = validate(root);
  expect(() => load(root)).toThrow(reason);
  expect(checked.returncode).toBe(1);
  expect(checked.stderr).toMatch(reason);
}

test.each<[string, (factory: Dict) => void, RegExp]>([
  [
    "M4: defaults without a model or harness",
    (definition) => delete definition.workerDefaults.model,
    /workerDefaults.*model/,
  ],
  [
    "M4: defaults with both model and harness",
    (definition) => {
      definition.workerDefaults.harness = { type: "claude-code", model: "test" };
    },
    /workerDefaults.*model or harness/,
  ],
  [
    "M13: a missing default Runner",
    (definition) => {
      definition.workerDefaults.runner = "absent";
    },
    /runner 'absent'.*runners/,
  ],
  [
    "M13: a missing scorer default Runner",
    (definition) => {
      definition.scorerDefaults = { runner: "absent" };
    },
    /scorerDefaults.runner.*absent/,
  ],
  [
    "M14: a root worker other than the Foreman",
    (definition) => {
      definition.blueprint.worker = "builder";
    },
    /blueprint.worker.*Foreman/,
  ],
  [
    "M17: start points to end",
    (definition) => {
      definition.blueprint.start.to = "end";
    },
    /start.to.*'end'.*sibling/,
  ],
  [
    "M17: a single start target points outside the scope",
    (definition) => {
      definition.blueprint.start.to = [{ stage: "missing", when: "always" }];
    },
    /start.to.*'missing'.*sibling/,
  ],
  [
    "M17: a later conditional start target points outside the scope",
    (definition) => {
      definition.blueprint.start.to = [
        { stage: "implement", when: "code changes" },
        { stage: "missing", when: "docs only" },
      ];
    },
    /start.to.*'missing'.*sibling/,
  ],
  [
    "M18: a loop without an exit to end",
    (definition) => {
      definition.blueprint.stages.verify.to = "implement";
    },
    /end.*not reachable from start/,
  ],
  [
    "unknown stage worker",
    (definition) => {
      definition.blueprint.stages.implement.worker = "missing";
    },
    /stage 'implement'.*unknown worker 'missing'/,
  ],
  [
    "unknown stage target",
    (definition) => {
      definition.blueprint.stages.verify.to = "missing";
    },
    /stage 'verify'.*target 'missing'/,
  ],
  [
    "legacy done target",
    (definition) => {
      definition.blueprint.stages.verify.to = "done";
    },
    /stage 'verify'.*target 'done'/,
  ],
  [
    "missing prompt file",
    (definition) => {
      definition.blueprint.stages.verify.prompt.file = "missing.md";
    },
    /verify.*prompt.file.*missing.md/,
  ],
  [
    "prompt path outside the root",
    (definition) => {
      definition.blueprint.stages.verify.prompt.file = "../other.md";
    },
    /verify.*prompt.file.*inside/,
  ],
  [
    "integer-like Gate name",
    (definition) => {
      definition.blueprint.stages.implement.gates = { "12": { prompt: "Approve?", outputs: "Yes or no" } };
    },
    /Gate name '12' is not supported yet/,
  ],
  [
    "an empty Stage comment",
    (definition) => {
      definition.blueprint.stages.implement.comment = "";
    },
    /comment.*fewer than 1 characters/,
  ],
  [
    "a misspelled Stage comment key",
    (definition) => {
      definition.blueprint.stages.implement.coment = "summary";
    },
    /coment.*additional propert/,
  ],
  [
    "plan_approval, which Gates replace",
    (definition) => {
      definition.plan_approval = { required_for_risk: ["high"] };
    },
    /plan_approval.*additional propert/,
  ],
  [
    "Gate without outputs",
    (definition) => {
      definition.blueprint.stages.implement.gates = { approval: { prompt: "Approve?" } };
    },
    /required property 'outputs'/,
  ],
  ["missing Blueprint", (definition) => delete definition.blueprint, /without a blueprint are not supported yet/],
  [
    "misspelled root key",
    (definition) => {
      definition.protected_path = [];
    },
    /protected_path.*additional propert/,
  ],
  [
    "misspelled Stage key",
    (definition) => {
      definition.blueprint.stages.verify.rework_limt = 1;
    },
    /verify.*rework_limt.*additional propert/,
  ],
  [
    "misspelled prompt key",
    (definition) => {
      definition.blueprint.stages.verify.prompt.fiel = "stages/verify.md";
    },
    /verify\/prompt.*fiel.*additional propert/,
  ],
  [
    "reserved Stage name",
    (definition) => {
      definition.blueprint.stages.end = definition.blueprint.stages.verify;
    },
    /blueprint\/stages.*end/,
  ],
])("rejects %s", (_name, edit, reason) => rejects(flatOfs(edit), reason));

test.each(["Code Review", "DONE", "gate:review", "code.review"])("rejects unsupported Stage name %s", (name) => {
  const root = flatOfs((definition: Dict) => {
    definition.blueprint.stages[name] = definition.blueprint.stages.verify;
  });
  rejects(root, new RegExp(`Stage name '${name}' is not supported yet`));
});

test("loads code_review as a stoppable Stage", () => {
  const root = flatOfs((definition: Dict) => {
    const stages = definition.blueprint.stages;
    stages.implement.to = "code_review";
    stages.code_review = stages.verify;
    delete stages.verify;
    definition.timeouts_minutes = { code_review: 3, OPEN_PR: 20, AWAIT_ANSWER: 30 };
  });
  const checked = validate(root);
  const factory = load(root);
  expect(checked.stderr).toBe("");
  expect(checked.returncode).toBe(0);
  expect(factory.blueprint?.stages.has("code_review")).toBe(true);
  expect(canStopRunState("code_review")).toBe(true);
  expect(factory.timeoutS("code_review")).toBe(180);
  expect(factory.timeoutS("OPEN_PR")).toBe(1200);
  expect(factory.timeoutS("AWAIT_ANSWER")).toBe(1800);
});

test("v1alpha2 validation still rejects underscores in Stage IDs", () => {
  const root = copyDefinition();
  const file = join(root, "factory.yaml");
  write(file, read(file).replace("id: implement", "id: code_review"));
  const checked = validate(root);
  expect(checked.returncode).toBe(1);
  expect(checked.stderr).toMatch(/code_review|must match pattern/);
});

test("M2: rejects duplicate YAML Stage names", () => {
  const root = flatOfs();
  const file = "factory.yaml";
  writeOfsFile(root, file, read(join(root, file)).replace("    verify:", "    verify: {}\n    verify:"));
  rejects(root, /factory.yaml.*invalid YAML.*keys must be unique/);
});

test("M3: rejects a Worker without closing front matter", () => {
  const root = flatOfs();
  writeOfsFile(root, "workers/driver/worker.md", "---\nworkerRole: foreman\n");
  rejects(root, /driver\/worker.md.*missing YAML front matter/);
});

test("M9: rejects a tree without Workers", () => {
  const root = flatOfs();
  rmSync(join(root, "workers"), { recursive: true });
  rejects(root, /at least one worker/);
});

test.each(["zero", "two"])("M10: rejects %s Foremen", (count) => {
  const root = flatOfs();
  const name = count === "zero" ? "driver" : "builder";
  const role = count === "zero" ? "custom" : "foreman";
  writeOfsFile(root, `workers/${name}/worker.md`, `---\nworkerRole: ${role}\n---\nDo the work.\n`);
  rejects(root, /exactly one.*foreman/);
});

test("rejects the grader role, which 0.1 replaces with core Grading", () => {
  const root = flatOfs();
  writeOfsFile(root, "workers/judge/worker.md", "---\nworkerRole: grader\n---\nGrade.\n");
  rejects(root, /judge\/worker\.md.*workerRole/);
});

test("M13: rejects a Worker's missing Runner", () => {
  const root = flatOfs();
  writeOfsFile(root, "workers/builder/worker.md", "---\nrunner: absent\n---\nBuild.\n");
  rejects(root, /builder\/worker.md.*runner 'absent'/);
});

test.each([
  ["M1: missing schemaVersion", ""],
  ["M1: a numeric schemaVersion", "schemaVersion: 0.1\n"],
])("%s", (_name, version) => {
  const root = flatOfs();
  const file = "factory.yaml";
  writeOfsFile(root, file, read(join(root, file)).replace(/^schemaVersion:.*\n/m, version));
  rejects(root, /schemaVersion/);
});

test("rejects a definition egress policy and names networkPolicy", () => {
  const root = flatOfs();
  writeOfsFile(root, "policies/egress.yaml", "kind: egress\ndefault_action: deny\nallow: [legacy.example]\n");
  rejects(root, /policies\/egress\.yaml.*networkPolicy\.allowedHosts/);
});

test.each([
  [
    "rejects legacy Runner egress as an unknown key",
    "platform: {linux: {dockerImage: image}}\negress: [legacy.example]\n",
    /linux\.yaml.*'egress'.*additional properties/,
  ],
  ["M25: a missing Linux image", "platform: {linux: {}}", /platform\/linux.*dockerImage/],
  ["M26: a Linux runner with macOS settings", "platform: {linux: {dockerImage: image}, mac: {}}", /Linux.*mac/],
  ["M27: a macOS runner with Linux settings", "platform: {os: macos, linux: {dockerImage: image}}", /macOS.*linux/],
  [
    "M28: a Windows runner with Linux settings",
    "platform: {os: windows, linux: {dockerImage: image}}",
    /Windows.*linux/,
  ],
  ["M28: a Windows runner with macOS settings", "platform: {os: windows, mac: {}}", /Windows.*mac/],
] as const)("%s", (_name, runner, reason) => {
  const root = flatOfs();
  writeOfsFile(root, "runners/linux.yaml", runner);
  rejects(root, reason);
});

test("resolves sparse Harness settings, preserving empty model and cleared reasoning", () => {
  const root = flatOfs((definition: Dict) => {
    definition.workerDefaults = {
      harness: { type: "agy", model: "default-model", reasoningLevel: "high", auth: { source: "environment" } },
      runner: "linux",
    };
  });
  writeOfsFile(
    root,
    "workers/builder/worker.md",
    `---
workerRole: implement
runner: null
harness:
  type: null
  model: ""
  reasoningLevel: null
  auth: null
---
Build.
`,
  );
  writeOfsFile(root, "workers/checker/worker.md", "---\nworkerRole: verify\nmodel: shorthand\n---\nCheck.\n");
  const factory = load(root);
  expect(factory.workerDefaults).toMatchObject({ provider: "agy", model: "default-model", effort: "high" });
  expect(assignmentFor(factory, "implement")).toMatchObject({ runner: "linux", provider: "agy", model: "" });
  expect(assignmentFor(factory, "implement").effort).toBeUndefined();
  expect(factory.workers.get("builder")).not.toHaveProperty("auth");
  expect(assignmentFor(factory, "verify")).toMatchObject({ provider: "claude", model: "shorthand" });
});

test("scorers inherit only from scorerDefaults and can override the model", () => {
  const root = flatOfs((definition: Dict) => {
    definition.scorerDefaults = { model: "judge", runner: "linux" };
  });
  const scorer = (name: string, extra: string) => `---
name: ${name}
scopeMode: task
passingScore: 0.5
labels: [{value: fail, score: 0}, {value: pass, score: 1}]
${extra}---
Check the result.
`;
  writeOfsFile(root, "scorers/first/scorer.md", scorer("First", "runner: null\n"));
  writeOfsFile(root, "scorers/second/scorer.md", scorer("Second", "model: specialist\n"));
  const factory = load(root);
  expect(factory.scorers.get("first")?.front).toMatchObject({ model: "judge", runner: "linux" });
  expect(factory.scorers.get("second")?.front).toMatchObject({ model: "specialist", runner: "linux" });
});

test("allows x- keys alongside validated plain extensions", () => {
  const root = flatOfs((definition: Dict) => {
    definition["x-integration"] = { external: true };
    definition.protected_paths = ["src/private/**"];
    definition.blueprint.stages.implement.rework_limit = 2;
    definition.blueprint.stages.verify.prompt["x-editor"] = { language: "markdown" };
  });
  const checked = validate(root);
  const factory = load(root);
  expect(checked.stderr).toBe("");
  expect(factory.protectedPaths).toEqual(["src/private/**"]);
  expect(factory.blueprint?.stages.get("implement")?.reworkLimit).toBe(2);
});

test("accepts empty Worker front matter and assigns the custom role", () => {
  const root = flatOfs();
  writeOfsFile(root, "workers/custom/worker.md", "---\r\n---\r\nRead the result.\r\n");
  const factory = load(root);
  expect(factory.workers.get("custom")).toMatchObject({ workerRole: "custom", prompt: "Read the result." });
});

test.each(["provider: claude", "effort: high"])("rejects legacy 0.1 Worker setting %s", (option) => {
  const root = flatOfs();
  writeOfsFile(root, "workers/builder/worker.md", `---\nworkerRole: implement\n${option}\n---\nBuild.\n`);
  rejects(root, /builder\/worker.md.*additional propert/);
});

test("uses a declared Runner when workerDefaults.runner is omitted", () => {
  const root = flatOfs((definition: Dict) => {
    delete definition.workerDefaults.runner;
  });
  const factory = load(root);
  expect(factory.defaultRunner).toBe("linux");
  expect(assignmentFor(factory, "implement").runner).toBe("linux");
});

test("M12: rejects spawnableBy when a Blueprint defines spawning", () => {
  const root = flatOfs();
  writeOfsFile(root, "workers/builder/worker.md", "---\nspawnableBy: []\n---\nBuild.\n");
  rejects(root, /builder\/worker.md.*spawnableBy.*not supported yet/);
});

test("rejects a definition without any Runner", () => {
  const root = flatOfs((definition: Dict) => {
    delete definition.workerDefaults.runner;
  });
  rmSync(join(root, "runners"), { recursive: true });
  rejects(root, /a definition without a Runner is not supported yet/);
});

test("rejects several Runners when workerDefaults.runner is omitted", () => {
  const root = flatOfs((definition: Dict) => {
    delete definition.workerDefaults.runner;
  });
  writeOfsFile(root, "runners/another.yaml", read(join(root, "runners/linux.yaml")));
  rejects(root, /name a default runner in workerDefaults.runner/);
});

test("rejects an unknown Stage Skill", () => {
  const root = flatOfs((definition: Dict) => {
    definition.blueprint.stages.verify.skills = ["missing"];
  });
  rejects(root, /Stage 'verify'.*unknown skill 'missing'/);
});

test("rejects an unknown Worker Skill", () => {
  const root = flatOfs();
  writeOfsFile(root, "workers/builder/worker.md", "---\nworkerRole: implement\nskills: [missing]\n---\nBuild.\n");
  rejects(root, /builder\/worker.md.*unknown skill 'missing'/);
});

test("rejects an unknown timeouts_minutes key", () => {
  const root = flatOfs((definition: Dict) => {
    definition.timeouts_minutes = { implemnt: 3 };
  });
  rejects(root, /timeouts_minutes.*unknown Stage or core state 'implemnt'/);
});

test.each(["factory", "repository"])("rejects an unsupported %s code forge", (source) => {
  const root = flatOfs((definition: Dict) => {
    if (source === "factory") {
      definition.codeForges = ["github", "gitlab"];
      definition.repositories[0].codeForge = "github";
    } else definition.repositories[0].codeForge = "gitlab";
  });
  rejects(root, /code forge 'gitlab' is not supported yet/);
});

test("lets authors clear secrets and MCP servers with empty collections", () => {
  const root = flatOfs((definition: Dict) => {
    definition.secrets = [];
    definition.mcpServers = {};
    definition.workerDefaults.secrets = [];
    definition.workerDefaults.mcpServers = {};
  });
  writeOfsFile(
    root,
    "workers/builder/worker.md",
    "---\nworkerRole: implement\nsecrets: []\nmcpServers: {}\n---\nBuild.\n",
  );
  const checked = validate(root);
  const factory = load(root);
  expect(checked.stderr).toBe("");
  expect(checked.returncode).toBe(0);
  expect(assignmentFor(factory, "implement").worker).toBe("builder");
  expect(factory.sandboxSecrets).toEqual([]);
});

test("reads omitted settings and policies from the core defaults", () => {
  const root = flatOfs((definition: Dict) => {
    definition.max_fix_attempts = 2;
  });
  const core = tmpPath();
  write(join(core, "bun.lock"), "");
  cpSync(join(ROOT, "schemas"), join(core, "schemas"), { recursive: true });
  writeOfsFile(core, "defaults/ofs-settings.yaml", "base_branch: trunk\nmax_fix_attempts: 9\n");
  writeOfsFile(core, "defaults/policies/egress.yaml", "kind: egress\ndefault_action: deny\nallow: [example.net]\n");
  writeOfsFile(
    core,
    "defaults/policies/redaction.yaml",
    "kind: redaction\nenv_values: []\npatterns: [private-value]\n",
  );
  const factory = load(root, core);
  const redactor = new Redactor(factory.redactionPolicyPath);
  expect(factory.baseBranch).toBe("trunk");
  expect(factory.limit("max_fix_attempts")).toBe(2);
  expect(factory.runner("linux").egress).toEqual(["example.net"]);
  expect(redactor.text("remove private-value")).toBe("remove [REDACTED]");
});

test("loads a nested Scope with globally named Stages and allows disconnected entry targets", () => {
  const root = nestedOfs((definition) => {
    definition.blueprint.stages.work.stages.inspect = { worker: "builder", prompt: "Inspect.", to: "end" };
    definition.timeouts_minutes = { inspect: 10 };
  });
  writeOfsFile(
    root,
    "automations/inspect/automation.md",
    `---
stage: inspect
triggers: [{ provider: schedule, event: cron_fired, schedule: { cron: "@daily" } }]
---
Inspect the work.
`,
  );
  const checked = validate(root);
  const factory = load(root);
  expect(checked.returncode, checked.stderr).toBe(0);
  expect(factory.entryStage("inspect")).toBe("inspect");
  expect(factory.blueprint?.stages.get("implement")).toMatchObject({ id: "implement", parent: "work" });
});

test.each<[string, (definition: Dict) => void, RegExp]>([
  [
    "a repeated Stage name across Scopes",
    (definition) => {
      const { work, verify } = definition.blueprint.stages;
      work.stages.verify = { ...verify };
    },
    /Stage name 'verify'.*unique/,
  ],
  [
    "the Foreman staffing a nested Scope",
    (definition) => {
      definition.blueprint.stages.work.worker = "driver";
    },
    /Foreman.*nested Scope/,
  ],
  [
    "the Foreman staffing a leaf inside a nested Scope",
    (definition) => {
      definition.blueprint.stages.work.stages.implement.worker = "driver";
    },
    /Foreman.*nested Scope stage 'implement'/,
  ],
  [
    "a Gate on a nested Scope",
    (definition) => {
      definition.blueprint.stages.work.gates = {
        signoff: { prompt: "Sign off the Scope?", outputs: "approve or revise" },
      };
    },
    /stage 'work'.*Gates on a nested Scope are not supported yet/,
  ],
  [
    "a comment on a nested Scope",
    (definition) => {
      definition.blueprint.stages.work.comment = "outputs";
    },
    /stage 'work'.*comment on a nested Scope is not supported yet/,
  ],
  [
    "a timeout on a Scope",
    (definition) => {
      definition.timeouts_minutes = { work: 30 };
    },
    /timeouts_minutes.*Scope 'work'.*not supported yet/,
  ],
  [
    "direct worker containment",
    (definition) => {
      definition.blueprint.stages.work.stages.inner = {
        worker: "builder",
        start: { to: "extra" },
        stages: {
          extra: { worker: "builder", prompt: "Work.", to: "end" },
        },
        to: "end",
      };
    },
    /worker containment cycle/i,
  ],
  [
    "indirect worker containment across branches",
    (definition) => {
      const { work } = definition.blueprint.stages;
      work.stages.inner = {
        worker: "reviewer",
        start: { to: "extra" },
        stages: {
          extra: { worker: "reviewer", prompt: "Work.", to: "end" },
        },
        to: "end",
      };
      definition.blueprint.stages.other = {
        worker: "reviewer",
        start: { to: "again" },
        stages: {
          again: {
            worker: "builder",
            start: { to: "last" },
            stages: {
              last: { worker: "builder", prompt: "Work.", to: "end" },
            },
            to: "end",
          },
        },
        to: "end",
      };
    },
    /worker containment cycle/i,
  ],
  [
    "a nested start targeting a parent's Stage",
    (definition) => {
      definition.blueprint.stages.work.start.to = [
        { stage: "implement", when: "First" },
        { stage: "verify", when: "Other" },
      ];
    },
    /work.*start.to.*'verify'.*sibling/,
  ],
  [
    "a nested start targeting end",
    (definition) => {
      definition.blueprint.stages.work.start.to = "end";
    },
    /work.*start.to.*'end'.*sibling/,
  ],
  [
    "a nested Transition targeting a parent's Stage",
    (definition) => {
      definition.blueprint.stages.work.stages.implement.to = "verify";
    },
    /implement.*'verify'.*sibling/,
  ],
  [
    "a root Transition targeting the inside of a Scope",
    (definition) => {
      definition.blueprint.stages.verify.to = "review";
    },
    /verify.*'review'.*sibling/,
  ],
  [
    "a nested end that is unreachable",
    (definition) => {
      definition.blueprint.stages.work.stages.review.to = "implement";
    },
    /work.*end is not reachable from start/,
  ],
  [
    "a nested Stage name containing a slash",
    (definition) => {
      definition.blueprint.stages.work.stages["a/b"] = definition.blueprint.stages.work.stages.review;
    },
    /work\/stages.*a\/b/,
  ],
  [
    "a reserved name inside a Scope",
    (definition) => {
      definition.blueprint.stages.work.stages.foreman = definition.blueprint.stages.work.stages.review;
    },
    /work\/stages.*foreman/,
  ],
  [
    "a nested Scope missing its start",
    (definition) => {
      delete definition.blueprint.stages.work.start;
    },
    /work.*start/,
  ],
  [
    "a nested Scope declaring a leaf prompt",
    (definition) => {
      definition.blueprint.stages.work.prompt = "Ambiguous.";
    },
    /work.*must NOT/,
  ],
])("rejects %s", (_name, edit, reason) => rejects(nestedOfs(edit), reason));
