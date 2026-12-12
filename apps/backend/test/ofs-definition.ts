/** The 0.1 test definitions. No vitest import here or in what it loads: the E2E server (test/e2e/factory-folder.ts) runs it under plain Node. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";

import { tmp } from "./fakes.js";

export function writeOfsFile(root: string, file: string, contents: string): void {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

export function flatOfs(
  edit: (factory: ReturnType<typeof flatFactory>) => void = () => undefined,
  root = tmp("factory-ofs-"),
): string {
  const factory = flatFactory();
  edit(factory);
  writeOfsFile(root, "factory.yaml", stringify(factory));
  writeOfsFile(root, "workers/driver/worker.md", "---\nworkerRole: foreman\n---\nDrive the run.\n");
  writeOfsFile(root, "workers/builder/worker.md", "---\nworkerRole: implement\n---\nImplement the change.\n");
  writeOfsFile(root, "workers/checker/worker.md", "---\nworkerRole: verify\n---\nVerify the change.\n");
  writeOfsFile(root, "stages/verify.md", "Run the checks and report a verdict.\n");
  writeOfsFile(root, "runners/linux.yaml", "platform:\n  arch: aarch64\n  linux:\n    dockerImage: factory-test:1\n");
  return root;
}

function withNestedScope(factory: Record<string, any>): void {
  const { implement, verify } = factory.blueprint.stages;
  factory.blueprint.start.to = "work";
  factory.blueprint.stages = {
    work: {
      worker: "builder",
      start: { to: "implement" },
      outputs: "The final review findings.",
      stages: {
        implement: { ...implement, to: "review", displayName: "Implement" },
        review: {
          worker: "reviewer",
          prompt: "Review the implementation.",
          outputs: "Review findings.",
          to: [
            { stage: "implement", when: "Changes remain" },
            { stage: "end", when: "Ready to verify" },
          ],
        },
      },
      to: [{ stage: "verify", when: "The nested scope is ready" }],
    },
    verify,
  };
}

export function nestedOfs(edit: (factory: Record<string, any>) => void = () => undefined, root?: string): string {
  const directory = flatOfs((factory) => {
    withNestedScope(factory);
    edit(factory);
  }, root);
  writeOfsFile(directory, "workers/reviewer/worker.md", "---\nworkerRole: review\nmodel: review-model\n---\nReview.\n");
  writeOfsFile(
    directory,
    "workers/builder/worker.md",
    "---\nworkerRole: implement\nmodel: builder-model\n---\nBuild.\n",
  );
  return directory;
}

function flatFactory() {
  return {
    schemaVersion: "0.1",
    name: "Flat factory",
    repositories: [{ owner: "example", name: "api" }],
    workerDefaults: { model: "test-model", runner: "linux" },
    blueprint: {
      worker: "driver",
      start: { to: "implement" },
      stages: {
        implement: { worker: "builder", prompt: "Make the change.", to: "verify" },
        verify: {
          worker: "checker",
          prompt: { file: "stages/verify.md" },
          displayName: "Verify the change",
          description: "Independent check",
          inputs: "The changed repository",
          outputs: "A verdict",
          to: "end",
        },
      },
    },
  };
}

const scorer =
  "---\nname: Quality\nscopeMode: task\npassingScore: 0.5\nlabels: [{value: fail, score: 0}, {value: pass, score: 1}]\n---\nCheck the result.\n";

/** A flat definition that also holds the features the factory loads but does not run yet: a scorer, a benchmark, a webhook and an integration. */
export function flatOfsWithMeasures(): string {
  const root = flatOfs((factory: Record<string, unknown>) => {
    factory.integrations = [{ type: "slack" }];
  });
  writeOfsFile(root, "scorers/quality/scorer.md", scorer);
  writeOfsFile(root, "benchmarks/bench/suite.yaml", "name: Bench\nstage: implement\ntasks: [first]\n");
  writeOfsFile(root, "benchmarks/bench/tasks/first.yaml", "title: First\nprompt: Do it.\nsuccessCriteria: Done.\n");
  writeOfsFile(root, "webhooks/sentry.yaml", "authMode: token\nsecretName: SENTRY\n");
  return root;
}
