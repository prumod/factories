import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

import { assignmentFor } from "../src/blueprint.js";
import { load } from "../src/config.js";
import type { Dict } from "../src/config.js";
import { validate } from "./helpers.js";
import { flatOfs, flatOfsWithMeasures, writeOfsFile } from "./ofs-definition.js";

/** Spec features this factory cannot run (#331): a feature that changes what a run does or can access is rejected at load. */

function rejects(root: string, reason: RegExp): void {
  const checked = validate(root);
  expect(() => load(root)).toThrow(reason);
  expect(checked.returncode).toBe(1);
  expect(checked.stderr).toMatch(reason);
}

const editFactory = (edit: (factory: Dict) => void) => (): string => flatOfs(edit);

const writeFile = (file: string, contents: string) => (): string => {
  const root = flatOfs();
  writeOfsFile(root, file, contents);
  return root;
};

const worker = (front: string) =>
  writeFile("workers/builder/worker.md", `---\nworkerRole: implement\n${front}---\nBuild.\n`);

const automation = (front: string) => writeFile("automations/assigned/automation.md", `---\n${front}---\nStart.\n`);

const issueAssigned = "triggers:\n  - {provider: github, event: issue_assigned}\n";

const scorerFront =
  "name: Quality\nscopeMode: task\npassingScore: 0.5\nlabels: [{value: fail, score: 0}, {value: pass, score: 1}]\n";

const scorer = (extra: string) => writeFile("scorers/quality/scorer.md", `---\n${scorerFront}${extra}---\nCheck.\n`);

const docsServer = { docs: { url: "https://docs.example.com/mcp" } };

test.each<[string, () => string, RegExp]>([
  [
    "secrets on the factory",
    editFactory((factory) => (factory.secrets = ["TOKEN"])),
    /factory.yaml.*'secrets' is not supported yet/,
  ],
  [
    "secrets on workerDefaults",
    editFactory((factory) => (factory.workerDefaults.secrets = ["TOKEN"])),
    /workerDefaults.*'secrets' is not supported yet/,
  ],
  ["secrets on a Worker", worker("secrets: [TOKEN]\n"), /builder\/worker.md.*'secrets' is not supported yet/],
  [
    "secrets on an automation",
    automation(`${issueAssigned}secrets: [TOKEN]\n`),
    /assigned\/automation.md.*'secrets' is not supported yet/,
  ],
  [
    "mcpServers on the factory",
    editFactory((factory) => (factory.mcpServers = { docs: { url: "https://docs.example.com/mcp" } })),
    /factory.yaml.*'mcpServers' is not supported yet/,
  ],
  [
    "mcpServers on workerDefaults",
    editFactory((factory) => (factory.workerDefaults.mcpServers = { docs: { url: "https://docs.example.com/mcp" } })),
    /workerDefaults.*'mcpServers' is not supported yet/,
  ],
  [
    "mcpServers on a Worker",
    worker("mcpServers:\n  docs: {url: 'https://docs.example.com/mcp'}\n"),
    /builder\/worker.md.*'mcpServers' is not supported yet/,
  ],
  [
    "mcpServers on an automation",
    automation(`${issueAssigned}mcpServers:\n  docs: {url: 'https://docs.example.com/mcp'}\n`),
    /assigned\/automation.md.*'mcpServers' is not supported yet/,
  ],
  [
    "requiredRepos on a Worker",
    worker("requiredRepos: [{owner: example, name: api}]\n"),
    /builder\/worker.md.*'requiredRepos' is not supported yet/,
  ],
  [
    "requiredRepos on an automation",
    automation(`${issueAssigned}requiredRepos: [{owner: example, name: api}]\n`),
    /assigned\/automation.md.*'requiredRepos' is not supported yet/,
  ],
  [
    "spawnableBy on a Worker",
    worker("spawnableBy: [driver]\n"),
    /builder\/worker.md.*'spawnableBy' is not supported yet/,
  ],
  [
    "cloudProviders",
    editFactory((factory) => (factory.cloudProviders = { aws: { roleArn: "arn:aws:iam::1:role/x" } })),
    /factory.yaml.*'cloudProviders' is not supported yet/,
  ],
  [
    "a macOS Runner",
    writeFile("runners/mac.yaml", "platform: {os: macos, mac: {}}\n"),
    /runners\/mac.yaml.*runner platform 'macos' is not supported yet/,
  ],
  [
    "a Windows Runner",
    writeFile("runners/windows.yaml", "platform: {os: windows}\n"),
    /runners\/windows.yaml.*runner platform 'windows' is not supported yet/,
  ],
  [
    "computerUse on a Runner",
    writeFile(
      "runners/linux.yaml",
      "capabilities: {computerUse: true}\nplatform: {linux: {dockerImage: factory-test:1}}\n",
    ),
    /runners\/linux.yaml.*runner computerUse is not supported yet/,
  ],
  [
    "registryCredentialSecretName on a Runner",
    writeFile(
      "runners/linux.yaml",
      "platform: {linux: {dockerImage: factory-test:1, registryCredentialSecretName: REGISTRY}}\n",
    ),
    /runners\/linux.yaml.*'registryCredentialSecretName' is not supported yet/,
  ],
  [
    "a trigger provider the factory does not run",
    automation("triggers:\n  - {provider: linear, event: issue_created}\n"),
    /assigned\/automation.md.*trigger 'linear\/issue_created' is not supported yet/,
  ],
  [
    "a github trigger event the factory does not run",
    automation("triggers:\n  - {provider: github, event: pull_request_opened}\n"),
    /assigned\/automation.md.*trigger 'github\/pull_request_opened' is not supported yet/,
  ],
  [
    "a webhook trigger",
    automation("triggers:\n  - {provider: webhook, event: received}\n"),
    /assigned\/automation.md.*trigger 'webhook\/received' is not supported yet/,
  ],
  [
    "harness auth.source secret on workerDefaults",
    editFactory((factory) => {
      factory.workerDefaults = {
        harness: { type: "claude-code", model: "m", auth: { source: "secret", secretName: "KEY" } },
        runner: "linux",
      };
    }),
    /workerDefaults.*harness auth.source 'secret' is not supported yet/,
  ],
  [
    "harness auth.source secret on a Worker",
    worker("harness:\n  type: claude-code\n  auth: {source: secret, secretName: KEY}\n"),
    /builder\/worker.md.*harness auth.source 'secret' is not supported yet/,
  ],
  [
    "a harness type other than claude-code or agy on workerDefaults",
    editFactory((factory) => {
      factory.workerDefaults = { harness: { type: "codex", model: "m" }, runner: "linux" };
    }),
    /workerDefaults.*harness type 'codex' is not supported yet/,
  ],
  [
    "a harness type other than claude-code or agy on a Worker",
    worker("harness:\n  type: gemini\n  model: m\n"),
    /builder\/worker.md.*harness type 'gemini' is not supported yet/,
  ],
  [
    "a reasoningLevel the Harnesses cannot run on workerDefaults",
    editFactory((factory) => {
      factory.workerDefaults = {
        harness: { type: "claude-code", model: "m", reasoningLevel: "ultra" },
        runner: "linux",
      };
    }),
    /workerDefaults.*reasoningLevel 'ultra' is not supported yet/,
  ],
  [
    "a reasoningLevel the Harnesses cannot run on a Worker",
    worker("harness:\n  reasoningLevel: extreme\n"),
    /builder\/worker.md.*reasoningLevel 'extreme' is not supported yet/,
  ],
  [
    "secrets on scorerDefaults",
    editFactory((factory) => (factory.scorerDefaults = { secrets: ["TOKEN"] })),
    /factory.yaml scorerDefaults.*'secrets' is not supported yet/,
  ],
  [
    "mcpServers on scorerDefaults",
    editFactory((factory) => (factory.scorerDefaults = { mcpServers: docsServer })),
    /factory.yaml scorerDefaults.*'mcpServers' is not supported yet/,
  ],
  [
    "secrets in a scorer's front matter",
    scorer("secrets: [TOKEN]\n"),
    /quality\/scorer.md.*'secrets' is not supported yet/,
  ],
  [
    "mcpServers in a scorer's front matter",
    scorer("mcpServers:\n  docs: {url: 'https://docs.example.com/mcp'}\n"),
    /quality\/scorer.md.*'mcpServers' is not supported yet/,
  ],
  [
    "a harness type other than claude-code or agy on an automation",
    automation(`${issueAssigned}harness:\n  type: codex\n  model: m\n`),
    /assigned\/automation.md.*harness type 'codex' is not supported yet/,
  ],
  [
    "harness auth.source secret on an automation",
    automation(`${issueAssigned}harness:\n  auth: {source: secret, secretName: TOKEN}\n`),
    /assigned\/automation.md.*harness auth.source 'secret' is not supported yet/,
  ],
  [
    "a reasoningLevel the Harnesses cannot run on an automation",
    automation(`${issueAssigned}harness:\n  reasoningLevel: extreme\n`),
    /assigned\/automation.md.*reasoningLevel 'extreme' is not supported yet/,
  ],
  [
    "a harness override on an automation the factory can run in other respects",
    automation(`${issueAssigned}harness:\n  type: claude-code\n  model: m\n`),
    /assigned\/automation.md.*'harness' is not supported yet/,
  ],
  [
    "a definition without a Blueprint",
    editFactory((factory) => delete factory.blueprint),
    /without a blueprint are not supported yet/,
  ],
  [
    "an approvals map on the Blueprint",
    editFactory((factory) => (factory.blueprint.approvals = { content: { approve: "implement" } })),
    /blueprint\.approvals.*a 0\.1 definition has no approvals map: ask a Question with the choices "approve" and "decline"/,
  ],
  [
    "a definition without a Runner",
    () => {
      const root = flatOfs((factory: Dict) => delete factory.workerDefaults.runner);
      rmSync(join(root, "runners"), { recursive: true });
      return root;
    },
    /a definition without a Runner is not supported yet/,
  ],
])("rejects %s", (_name, build, reason) => rejects(build(), reason));

test.each(["low", "medium", "high", "xhigh", "max"])("accepts the reasoningLevel %s", (level) => {
  const root = flatOfs((factory: Dict) => {
    factory.workerDefaults = { harness: { type: "claude-code", model: "m", reasoningLevel: level }, runner: "linux" };
  });
  expect(load(root).workerDefaults.effort).toBe(level);
});

test("a Worker's empty reasoningLevel clears the effort it inherits", () => {
  const root = flatOfs((factory: Dict) => {
    factory.workerDefaults = { harness: { type: "claude-code", model: "m", reasoningLevel: "high" }, runner: "linux" };
  });
  writeOfsFile(
    root,
    "workers/builder/worker.md",
    '---\nworkerRole: implement\nharness:\n  reasoningLevel: ""\n---\nBuild.\n',
  );
  const factory = load(root);
  expect(factory.workerDefaults.effort).toBe("high");
  expect(assignmentFor(factory, "implement").effort).toBeUndefined();
  expect(assignmentFor(factory, "verify").effort).toBe("high");
});

test.each<[string, string, RegExp]>([
  ["a Worker folder without worker.md", "workers/orphan/notes.md", /workers\/orphan.*worker.md.*missing/],
  ["a scorer folder without scorer.md", "scorers/orphan/notes.md", /scorers\/orphan.*scorer.md.*missing/],
  [
    "an automation folder without automation.md",
    "automations/orphan/notes.md",
    /automations\/orphan.*automation.md.*missing/,
  ],
])("rejects %s", (_name, file, reason) => {
  const root = flatOfs();
  writeOfsFile(root, file, "Notes.\n");
  rejects(root, reason);
});

test("a Worker's skills folder alone is not a Worker folder without worker.md", () => {
  const root = flatOfs();
  writeOfsFile(root, "workers/builder/skills/local/SKILL.md", "---\nname: local\ndescription: Local.\n---\nLocal.\n");
  expect(load(root).workers.has("builder")).toBe(true);
});

test("loads scorers, benchmarks, webhooks and integrations and lists each as not running yet", () => {
  const root = flatOfsWithMeasures();
  const checked = validate(root);
  const factory = load(root);
  expect(checked.stderr).toBe("");
  expect(checked.returncode).toBe(0);
  expect(Object.fromEntries(factory.notRunningYet)).toEqual({
    "factory.yaml": "integrations",
    "scorers/quality/scorer.md": "scorer",
    "benchmarks/bench/suite.yaml": "benchmark",
    "benchmarks/bench/tasks/first.yaml": "benchmark",
    "webhooks/sentry.yaml": "webhook",
  });
  expect(factory.files).toEqual(expect.arrayContaining([...factory.notRunningYet.keys()]));
});

test("lists nothing as not running yet when a definition has none of these features", () => {
  expect(load(flatOfs()).notRunningYet.size).toBe(0);
});

test.each<[string, string, string, RegExp]>([
  ["a webhook without secretName", "webhooks/bad.yaml", "authMode: token\n", /webhooks\/bad.yaml.*secretName/],
  [
    "a webhook with an unknown key",
    "webhooks/bad.yaml",
    "secretName: S\nsecret: x\n",
    /webhooks\/bad.yaml.*secret.*additional propert/,
  ],
  ["a webhook that is not YAML", "webhooks/bad.yaml", "secretName: [\n", /webhooks\/bad.yaml.*invalid YAML/],
  ["a suite without a target", "benchmarks/bench/suite.yaml", "name: Bench\n", /benchmarks\/bench\/suite.yaml/],
  [
    "a suite naming a missing task file",
    "benchmarks/bench/suite.yaml",
    "name: Bench\nstage: implement\ntasks: [absent]\n",
    /benchmarks\/bench\/suite.yaml.*task 'absent'.*tasks\/absent.yaml/,
  ],
  [
    "a task file the suite does not list",
    "benchmarks/bench/suite.yaml",
    "name: Bench\nstage: implement\ntasks: []\n",
    /benchmarks\/bench\/suite.yaml.*task 'first'.*not listed/,
  ],
  [
    "a task without a prompt",
    "benchmarks/bench/tasks/first.yaml",
    "title: First\nsuccessCriteria: Done.\n",
    /benchmarks\/bench\/tasks\/first.yaml.*prompt/,
  ],
  [
    "a scorer without front matter",
    "scorers/quality/scorer.md",
    "no front matter\n",
    /scorers\/quality\/scorer.md.*front matter/,
  ],
])("rejects %s", (_name, file, contents, reason) => {
  const root = flatOfsWithMeasures();
  writeOfsFile(root, file, contents);
  rejects(root, reason);
});

test("rejects a benchmark folder without suite.yaml", () => {
  const root = flatOfsWithMeasures();
  rmSync(join(root, "benchmarks/bench/suite.yaml"));
  rejects(root, /benchmarks\/bench.*suite.yaml.*missing/);
});

test("loads a disabled automation as one that starts no run", () => {
  const root = flatOfs();
  writeOfsFile(root, "automations/paused/automation.md", `---\nenabled: false\n${issueAssigned}---\nStart.\n`);
  const factory = load(root);
  expect(factory.automations.get("paused")?.triggers).toEqual([]);
});
