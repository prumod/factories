import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

import { tmp } from "../fakes.js";
import { writeOfsFile } from "../ofs-definition.js";

const DOCS = fileURLToPath(new URL("../open-factory-spec/", import.meta.url));

function snippets(file: string): Array<string> {
  const text = readFileSync(join(DOCS, file), "utf8");
  return [...text.matchAll(/```(?:yaml|markdown)\n([\s\S]*?)```/g)].map((match) => match[1] ?? "");
}

const only = (file: string, index = 0): string => {
  const snippet = snippets(file)[index];
  if (snippet === undefined) throw new Error(`Fixture failed: ${file} has no snippet ${index}`);
  return snippet;
};

const REPOSITORIES = [
  { owner: "acme-eng", name: "storefront" },
  { owner: "acme-eng", name: "payments-api" },
];

const worker = (role: string): string => `---\nworkerRole: ${role}\n---\nDo the work.\n`;

function baseFiles(blueprint: Blueprint): Record<string, string> {
  return {
    "factory.yaml": stringify({
      schemaVersion: "0.1",
      name: "wrapped-snippet",
      repositories: REPOSITORIES,
      workerDefaults: { model: "test-model", runner: "linux-standard" },
      blueprint,
    }),
    "runners/linux-standard.yaml": only("docs/runners.md"),
    "workers/foreman/worker.md": worker("foreman"),
    "workers/implementer/worker.md": worker("implement"),
    "workers/verifier/worker.md": worker("verify"),
    "automations/assigned/automation.md": `---\ntriggers:\n  - {provider: github, event: issue_assigned, filter: {assignees: [factory-bot], labels: [factory]}}\n---\nStart.\n`,
  };
}

type Blueprint = Record<string, unknown>;

const BASE_BLUEPRINT: Blueprint = {
  worker: "foreman",
  start: { to: "implement" },
  stages: {
    implement: { worker: "implementer", prompt: "Make the change.", to: "verify" },
    verify: { worker: "verifier", prompt: "Verify the change.", to: "end" },
  },
};

const fragment = (file: string): Blueprint => parse(only(file)).blueprint;

export interface DocTree {
  name: string;
  snippets: ReadonlyArray<string>;
  files: Record<string, string>;
}

const TREES: ReadonlyArray<DocTree> = [
  {
    name: "automation",
    snippets: ["docs/automations.md"],
    files: {
      ...Object.fromEntries(
        Object.entries(baseFiles(BASE_BLUEPRINT)).filter(([file]) => !file.startsWith("automations/")),
      ),
      "automations/ready-issue-intake/automation.md": only("docs/automations.md"),
    },
  },
  {
    name: "benchmark",
    snippets: ["docs/benchmarks.md#0", "docs/benchmarks.md#1"],
    files: {
      ...baseFiles(BASE_BLUEPRINT),
      "benchmarks/implementation-bench/suite.yaml": only("docs/benchmarks.md", 0),
      "benchmarks/implementation-bench/tasks/fix-webhook-idempotency.yaml": only("docs/benchmarks.md", 1),
    },
  },
  {
    name: "blueprint",
    snippets: ["docs/blueprints.md"],
    files: {
      ...baseFiles(fragment("docs/blueprints.md")),
      "workers/task-worker/worker.md": worker("implement"),
      "stages/spec.md": "Write the spec.\n",
    },
  },
  {
    name: "readme-blueprint",
    snippets: ["upstream-README.md"],
    files: {
      ...baseFiles(fragment("upstream-README.md")),
      "workers/task-worker/worker.md": worker("implement"),
    },
  },
  {
    name: "factory",
    snippets: ["docs/factory.md"],
    files: { ...baseFiles(BASE_BLUEPRINT), "factory.yaml": only("docs/factory.md") },
  },
  { name: "runner", snippets: ["docs/runners.md"], files: baseFiles(BASE_BLUEPRINT) },
  {
    name: "scorer",
    snippets: ["docs/scorers.md"],
    files: { ...baseFiles(BASE_BLUEPRINT), "scorers/implementation-code-quality/scorer.md": only("docs/scorers.md") },
  },
  {
    name: "skill",
    snippets: ["docs/skills.md"],
    files: {
      ...baseFiles(BASE_BLUEPRINT),
      "skills/crash-investigation/SKILL.md": only("docs/skills.md"),
      "workers/implementer/worker.md": "---\nworkerRole: implement\nskills: [crash-investigation]\n---\nDo the work.\n",
    },
  },
  {
    name: "webhook",
    snippets: ["docs/webhooks.md"],
    files: { ...baseFiles(BASE_BLUEPRINT), "webhooks/sentry.yaml": only("docs/webhooks.md") },
  },
  {
    name: "worker",
    snippets: ["docs/workers.md"],
    files: { ...baseFiles(BASE_BLUEPRINT), "workers/implementer/worker.md": only("docs/workers.md") },
  },
];

export const docTreeNames = TREES.map(({ name }) => name);

export function docTree(name: string): string {
  const tree = TREES.find((candidate) => candidate.name === name);
  if (!tree) throw new Error(`Fixture failed: no documentation tree '${name}'`);
  const root = tmp("factory-corpus-doc-");
  Object.entries(tree.files).forEach(([file, contents]) => writeOfsFile(root, file, contents));
  return root;
}

export const docSnippetsOf = (name: string): ReadonlyArray<string> =>
  TREES.find((tree) => tree.name === name)?.snippets ?? [];
