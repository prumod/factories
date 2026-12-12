/**
 * Every MUST of the Open Factory Spec's section 5 (`SPEC.md` at a2e08ab) has a definition that breaks it, and this
 * factory rejects that definition with the one error asserted here (ticket #340). The ids M5 to M39 number the MUSTs in
 * the order of the section, as the spec spike did (`/mnt/nvme/.t3/notes/issue-326/spike/NOTES.md`, Q3). `<root>` stands
 * for the definition's folder.
 *
 * Some MUSTs are enforced by the OFS JSON Schemas alone (M19, M22, M24 to M28, ...), some by this loader (M5 to M7, M9 to
 * M18, M20, M23, M29 to M39), and some only by a feature this factory rejects as a whole (M8, M11, M12). Those three
 * rows are `deferred`: decision 13's rejection of `secrets` and `spawnableBy` fires before the rule can be exercised,
 * so each asserts the rejection a person gets today and proves nothing about the rule. The MUST count below says how
 * many MUSTs are exercised and how many are deferred.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { load } from "../src/config.js";
import type { Dict } from "../src/config.js";
import { validate } from "./helpers.js";
import { flatOfs, nestedOfs, writeOfsFile } from "./ofs-definition.js";

interface Must {
  /** The MUST's number in section 5, with the clause it states. */
  id: string;
  /** A short name for the definition that breaks it. */
  broken: string;
  /** Builds the definition: a valid flat tree (or a nested one) and the change that breaks the MUST. */
  build: () => string;
  error: string;
  /**
   * Set when decision 13's rejection of an unsupported feature (`secrets`, `spawnableBy`) fires before the rule can be
   * exercised: the row still asserts today's named rejection, and says here what it does not prove.
   */
  deferred?: string;
}

const SECRETS_BAN =
  "this factory rejects every `secrets` key (decision 13), so the rule on secret values is not exercised: the same error follows a legal secret name";
const SPAWNABLE_BAN =
  "this factory rejects every `spawnableBy` key (decision 13), so the rule on its names is not exercised: the same error follows a valid allowlist";

const edit = (change: (factory: Dict) => void) => (): string => flatOfs(change);

const withFiles =
  (files: Record<string, string>, change: (factory: Dict) => void = () => undefined, nested = false) =>
  (): string => {
    const root = nested ? nestedOfs(change) : flatOfs(change);
    Object.entries(files).forEach(([file, contents]) => writeOfsFile(root, file, contents));
    return root;
  };

const worker = (front: string): Record<string, string> => ({
  "workers/builder/worker.md": `---\nworkerRole: implement\n${front}---\nBuild.\n`,
});
const automation = (front: string): Record<string, string> => ({
  "automations/start/automation.md": `---\n${front}---\nStart.\n`,
});
const scorer = (front: string, body = "Check the result.\n", slug = "quality"): Record<string, string> => ({
  [`scorers/${slug}/scorer.md`]: `---\n${front}---\n${body}`,
});
const webhook = (front: string): Record<string, string> => ({ "webhooks/sentry.yaml": `secretName: SENTRY\n${front}` });

const LABELS = "labels: [{value: fail, score: 0}, {value: pass, score: 1}]\n";
const SCORER = `name: Quality\nscopeMode: task\npassingScore: 0.5\n${LABELS}`;
const ASSIGNED = "triggers:\n  - {provider: github, event: issue_assigned}\n";
const SUITE = "name: Bench\nstage: implement\ntasks: [first]\n";
const TASK = "title: First\nprompt: Do it.\nsuccessCriteria: Done.\n";
const suite = (front: string): Record<string, string> => ({
  "benchmarks/bench/suite.yaml": front,
  "benchmarks/bench/tasks/first.yaml": TASK,
});

/** A definition whose repository `example/api` lives on GitHub and on GitLab, for the forge rules. */
const twoForges = (factory: Dict): void => {
  factory.codeForges = ["github", "gitlab"];
  factory.repositories = [
    { owner: "example", name: "api", codeForge: "github" },
    { owner: "example", name: "api", codeForge: "gitlab" },
  ];
};

const MUSTS: ReadonlyArray<Must> = [
  // 5.1 Factory
  {
    id: "M5: with several codeForges every repository declares codeForge",
    broken: "two forges, a repository without codeForge",
    build: edit((factory) => (factory.codeForges = ["github", "gitlab"])),
    error: "<root>/factory.yaml: codeForges lists several forges, so repository 'example/api' must declare codeForge",
  },
  {
    id: "M6: a requiredRepos entry matches a declared repository",
    broken: "a Worker requires a repository the factory does not declare",
    build: withFiles(worker("requiredRepos: [{owner: example, name: ghost}]\n")),
    error: "<root>/workers/builder/worker.md: requiredRepos 'example/ghost' matches no repository in factory.yaml",
  },
  {
    id: "M6: a requiredRepos entry matches a declared repository",
    broken: "an automation requires a repository the factory does not declare",
    build: withFiles(automation(`${ASSIGNED}requiredRepos: [{owner: example, name: ghost}]\n`)),
    error:
      "<root>/automations/start/automation.md: requiredRepos 'example/ghost' matches no repository in factory.yaml",
  },
  {
    id: "M7: a requiredRepos entry names its codeForge when the repository is on several forges",
    broken: "example/api on GitHub and GitLab, required without codeForge",
    build: withFiles(worker("requiredRepos: [{owner: example, name: api}]\n"), twoForges),
    error:
      "<root>/workers/builder/worker.md: requiredRepos 'example/api' exists on several forges (github, gitlab): declare its codeForge",
  },
  {
    id: "M7: a requiredRepos entry names its codeForge when the repository is on several forges",
    broken: "an automation requires example/api, on GitHub and GitLab, without codeForge",
    build: withFiles(automation(`${ASSIGNED}requiredRepos: [{owner: example, name: api}]\n`), twoForges),
    error:
      "<root>/automations/start/automation.md: requiredRepos 'example/api' exists on several forges (github, gitlab): declare its codeForge",
  },
  {
    id: "M8: secret values never appear in Factory files",
    broken: "a token value where a secret name goes",
    build: edit((factory) => (factory.secrets = ["ghp_0123456789abcdefghijklmnopqrstuvwxyz"])),
    error: "<root>/factory.yaml: 'secrets' is not supported yet",
    deferred: SECRETS_BAN,
  },
  // 5.2 Workers
  {
    id: "M9: a tree declares at least one Worker",
    broken: "no workers/ folder",
    build: () => {
      const root = flatOfs();
      rmSync(join(root, "workers"), { recursive: true });
      return root;
    },
    error: "workers/: the definition must declare at least one worker",
  },
  {
    id: "M10: exactly one Worker is the foreman",
    broken: "no Worker is the foreman",
    build: withFiles({ "workers/driver/worker.md": "---\nworkerRole: custom\n---\nDrive.\n" }),
    error: "workers/: the definition must declare exactly one workerRole: foreman",
  },
  {
    id: "M10: exactly one Worker is the foreman",
    broken: "two Workers are the foreman",
    build: withFiles({ "workers/builder/worker.md": "---\nworkerRole: foreman\n---\nBuild.\n" }),
    error: "workers/: the definition must declare exactly one workerRole: foreman",
  },
  {
    id: "M11: every spawnableBy name exists in workers/",
    broken: "spawnableBy names a Worker that does not exist",
    build: withFiles(worker("spawnableBy: [ghost]\n")),
    error: "<root>/workers/builder/worker.md: 'spawnableBy' is not supported yet",
    deferred: SPAWNABLE_BAN,
  },
  {
    id: "M12: spawnableBy is not declared when factory.yaml has a blueprint",
    broken: "spawnableBy on a Worker of a Blueprint factory",
    build: withFiles(worker("spawnableBy: [driver]\n")),
    error: "<root>/workers/builder/worker.md: 'spawnableBy' is not supported yet",
    deferred: SPAWNABLE_BAN,
  },
  {
    id: "M13: a named runner has a runners/<runner>.yaml",
    broken: "a Worker names a Runner that has no file",
    build: withFiles(worker("runner: ghost\n")),
    error: "<root>/workers/builder/worker.md: runner 'ghost' has no runners/ghost.yaml",
  },
  // 5.3 Blueprint
  {
    id: "M14: blueprint.worker names the foreman",
    broken: "the root Worker is not the foreman",
    build: edit((factory) => (factory.blueprint.worker = "builder")),
    error: "blueprint.worker 'builder' must name the Foreman 'driver'",
  },
  {
    id: "M15: Worker containment across Scopes is acyclic",
    broken: "a Worker contains a Scope staffed by itself",
    build: withFiles(
      {},
      (factory) => {
        factory.blueprint.stages.work.stages.inner = {
          worker: "builder",
          start: { to: "extra" },
          stages: { extra: { worker: "builder", prompt: "Work.", to: "end" } },
          to: "end",
        };
      },
      true,
    ),
    error: "worker containment cycle through 'builder'",
  },
  {
    id: "M16: the root foreman is not staffed inside a nested Scope",
    broken: "the foreman staffs a Stage inside a Scope",
    build: withFiles({}, (factory) => (factory.blueprint.stages.work.stages.implement.worker = "driver"), true),
    error: "the Foreman cannot staff nested Scope stage 'implement'",
  },
  {
    id: "M17: start.to targets sibling Stages",
    broken: "start.to is end",
    build: edit((factory) => (factory.blueprint.start.to = "end")),
    error: "blueprint.start.to target 'end' must be a sibling stage",
  },
  {
    id: "M17: start.to targets sibling Stages",
    broken: "a nested start.to targets a Stage of the parent Scope",
    build: withFiles({}, (factory) => (factory.blueprint.stages.work.start.to = "verify"), true),
    error: "blueprint Scope 'work'.start.to target 'verify' must be a sibling stage",
  },
  {
    id: "M18: end is reachable from start in every Scope",
    broken: "the root Scope loops without an exit",
    build: edit((factory) => (factory.blueprint.stages.verify.to = "implement")),
    error: "blueprint end is not reachable from start",
  },
  {
    id: "M18: end is reachable from start in every Scope",
    broken: "a nested Scope loops without an exit",
    build: withFiles({}, (factory) => (factory.blueprint.stages.work.stages.review.to = "implement"), true),
    error: "blueprint Scope 'work' end is not reachable from start",
  },
  {
    id: "5.3: Stage names are unique across the Blueprint",
    broken: "a nested Stage repeats a root Stage's name",
    build: withFiles(
      {},
      (factory) => (factory.blueprint.stages.work.stages.verify = { ...factory.blueprint.stages.verify }),
      true,
    ),
    error: "Stage name 'verify' must be globally unique",
  },
  {
    id: "5.3: a Stage's prompt.file is an existing file inside the root",
    broken: "prompt.file names a missing file",
    build: edit((factory) => (factory.blueprint.stages.verify.prompt.file = "stages/missing.md")),
    error:
      "blueprint stage 'verify' prompt.file 'stages/missing.md' must name an existing file inside the definition root",
  },
  // 5.4 Automations
  {
    id: "M19: an automation declares at least one trigger",
    broken: "triggers is empty",
    build: withFiles(automation("triggers: []\n")),
    error:
      "<root>/automations/start/automation.md: /triggers: must NOT have fewer than 1 items [OFS automation.schema.json]",
  },
  {
    id: "M20: an automation's stage names an existing Stage",
    broken: "stage names a Stage the Blueprint lacks",
    build: withFiles(automation(`stage: ghost\n${ASSIGNED}`)),
    error: "<root>/automations/start/automation.md: stage 'ghost' is not a Stage of the Blueprint",
  },
  {
    id: "M21: an automation that targets a stage declares no per-run overrides",
    broken: "stage and model together",
    build: withFiles(automation(`stage: implement\nmodel: other\n${ASSIGNED}`)),
    error:
      '<root>/automations/start/automation.md: /: must NOT be valid; /: must match "then" schema [OFS automation.schema.json]',
  },
  {
    id: "M22: a scheduled trigger declares schedule.cron",
    broken: "a schedule trigger without cron",
    build: withFiles(automation("triggers:\n  - {provider: schedule, event: cron_fired, schedule: {name: nightly}}\n")),
    error:
      "<root>/automations/start/automation.md: /triggers/0/schedule: 'cron' must have required property 'cron' [OFS automation.schema.json]",
  },
  {
    id: "M23: at most one inline schedule omits schedule.name",
    broken: "two schedule triggers without a name",
    build: withFiles(
      automation(
        "triggers:\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@daily'}}\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@hourly'}}\n",
      ),
    ),
    error: "<root>/automations/start/automation.md: at most one schedule trigger may omit schedule.name",
  },
  {
    id: "M23: at most one inline schedule omits schedule.name",
    broken: "two schedule triggers with a null name",
    build: withFiles(
      automation(
        "triggers:\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@daily', name: null}}\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@hourly', name: null}}\n",
      ),
    ),
    error: "<root>/automations/start/automation.md: at most one schedule trigger may omit schedule.name",
  },
  {
    id: "M23: at most one inline schedule omits schedule.name",
    broken: "one schedule trigger with a null name and one without a name",
    build: withFiles(
      automation(
        "triggers:\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@daily', name: null}}\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@hourly'}}\n",
      ),
    ),
    error: "<root>/automations/start/automation.md: at most one schedule trigger may omit schedule.name",
  },
  {
    id: "M24: only a schedule trigger declares schedule",
    broken: "a GitHub trigger with a schedule",
    build: withFiles(
      automation("triggers:\n  - {provider: github, event: issue_assigned, schedule: {cron: '@daily'}}\n"),
    ),
    error:
      '<root>/automations/start/automation.md: /triggers/0: must NOT be valid; /triggers/0: must match "else" schema [OFS automation.schema.json]',
  },
  // 5.5 Runners
  {
    id: "M25: a Linux runner declares platform.linux.dockerImage",
    broken: "a Linux runner without an image",
    build: withFiles({ "runners/linux.yaml": "platform: {linux: {}}\n" }),
    error:
      "<root>/runners/linux.yaml: /platform/linux: 'dockerImage' must have required property 'dockerImage' [OFS runner.schema.json]",
  },
  {
    id: "M26: a Linux runner declares no platform.mac",
    broken: "a Linux runner with macOS settings",
    build: withFiles({ "runners/linux.yaml": "platform: {linux: {dockerImage: image}, mac: {}}\n" }),
    error:
      '<root>/runners/linux.yaml: /platform: Linux runners cannot declare mac settings; /: must match "then" schema [OFS runner.schema.json]',
  },
  {
    id: "M27: a macOS runner declares no platform.linux",
    broken: "a macOS runner with Linux settings",
    build: withFiles({ "runners/linux.yaml": "platform: {os: macos, linux: {dockerImage: image}}\n" }),
    error:
      '<root>/runners/linux.yaml: /platform: macOS runners cannot declare linux settings; /: must match "then" schema [OFS runner.schema.json]',
  },
  {
    id: "M28: a Windows runner declares no platform.linux or platform.mac",
    broken: "a Windows runner with Linux settings",
    build: withFiles({ "runners/linux.yaml": "platform: {os: windows, linux: {dockerImage: image}}\n" }),
    error:
      '<root>/runners/linux.yaml: /platform: Windows runners cannot declare linux or mac settings; /: must match "then" schema [OFS runner.schema.json]',
  },
  {
    id: "M28: a Windows runner declares no platform.linux or platform.mac",
    broken: "a Windows runner with macOS settings",
    build: withFiles({ "runners/linux.yaml": "platform: {os: windows, mac: {}}\n" }),
    error:
      '<root>/runners/linux.yaml: /platform: Windows runners cannot declare linux or mac settings; /: must match "then" schema [OFS runner.schema.json]',
  },
  // 5.6 Webhooks
  {
    id: "M29: deliveryIdHeader is a valid HTTP header name",
    broken: "a header name with a space",
    build: withFiles(webhook("deliveryIdHeader: Bad Header\n")),
    error: "<root>/webhooks/sentry.yaml: deliveryIdHeader 'Bad Header' is not a valid HTTP header name",
  },
  {
    id: "M30: deliveryIdHeader names no credential-bearing header",
    broken: "deliveryIdHeader is Authorization",
    build: withFiles(webhook("deliveryIdHeader: Authorization\n")),
    error: "<root>/webhooks/sentry.yaml: deliveryIdHeader 'Authorization' names a credential-bearing header",
  },
  {
    id: "M30: deliveryIdHeader names no credential-bearing header",
    broken: "deliveryIdHeader is Cookie, in another case",
    build: withFiles(webhook("deliveryIdHeader: cOOkie\n")),
    error: "<root>/webhooks/sentry.yaml: deliveryIdHeader 'cOOkie' names a credential-bearing header",
  },
  {
    id: "M30: deliveryIdHeader names no credential-bearing header",
    broken: "deliveryIdHeader is Proxy-Authorization",
    build: withFiles(webhook("deliveryIdHeader: proxy-authorization\n")),
    error: "<root>/webhooks/sentry.yaml: deliveryIdHeader 'proxy-authorization' names a credential-bearing header",
  },
  {
    id: "M30: deliveryIdHeader names no credential-bearing header",
    broken: "deliveryIdHeader is Set-Cookie",
    build: withFiles(webhook("deliveryIdHeader: SET-COOKIE\n")),
    error: "<root>/webhooks/sentry.yaml: deliveryIdHeader 'SET-COOKIE' names a credential-bearing header",
  },
  // 5.7 Scorers
  {
    id: "M31: a scorer's body (its rubric) is not empty",
    broken: "front matter and no rubric",
    build: withFiles(scorer(SCORER, "")),
    error: "<root>/scorers/quality/scorer.md: the rubric (the text after the front matter) must not be empty",
  },
  {
    id: "M31: a scorer's body (its rubric) is not empty",
    broken: "a rubric of blank lines",
    build: withFiles(scorer(SCORER, "\n  \n")),
    error: "<root>/scorers/quality/scorer.md: the rubric (the text after the front matter) must not be empty",
  },
  {
    id: "M32: a scorer targets exactly one of workers, stages, scopeMode",
    broken: "workers and stages together",
    build: withFiles(scorer(`name: Quality\nworkers: [builder]\nstages: [implement]\npassingScore: 0.5\n${LABELS}`)),
    error:
      "<root>/scorers/quality/scorer.md: /: must NOT be valid; /: must NOT be valid; /: must NOT be valid; /: 'scopeMode' must have required property 'scopeMode'; /: must match exactly one schema in oneOf [OFS scorer.schema.json]",
  },
  {
    id: "M32: a scorer targets exactly one of workers, stages, scopeMode",
    broken: "no target",
    build: withFiles(scorer(`name: Quality\npassingScore: 0.5\n${LABELS}`)),
    error:
      "<root>/scorers/quality/scorer.md: /: 'workers' must have required property 'workers'; /: 'stages' must have required property 'stages'; /: 'scopeMode' must have required property 'scopeMode'; /: must match exactly one schema in oneOf [OFS scorer.schema.json]",
  },
  {
    id: "M32: a scorer's workers exist",
    broken: "workers names a Worker that does not exist",
    build: withFiles(scorer(`name: Quality\nworkers: [ghost]\npassingScore: 0.5\n${LABELS}`)),
    error: "<root>/scorers/quality/scorer.md: workers names unknown worker 'ghost'",
  },
  {
    id: "M32: a scorer's stages exist",
    broken: "stages names a Stage the Blueprint lacks",
    build: withFiles(scorer(`name: Quality\nstages: [ghost]\npassingScore: 0.5\n${LABELS}`)),
    error: "<root>/scorers/quality/scorer.md: stages names unknown stage 'ghost'",
  },
  {
    id: "M33: a scorer's name is unique",
    broken: "two scorers named Quality",
    build: withFiles({ ...scorer(SCORER), ...scorer(SCORER, "Check again.\n", "another") }),
    // Folders are read in order, so `quality` is the second to claim the name.
    error: "<root>/scorers/quality/scorer.md: scorer name 'Quality' is already used by scorers/another/scorer.md",
  },
  {
    id: "M34: a scorer has at least two labels",
    broken: "one label",
    build: withFiles(scorer("name: Quality\nscopeMode: task\npassingScore: 0.5\nlabels: [{value: pass, score: 1}]\n")),
    error: "<root>/scorers/quality/scorer.md: /labels: must NOT have fewer than 2 items [OFS scorer.schema.json]",
  },
  {
    id: "M34: a scorer's label values are unique",
    broken: "two labels with one value",
    build: withFiles(
      scorer(
        "name: Quality\nscopeMode: task\npassingScore: 0.5\nlabels: [{value: pass, score: 1}, {value: pass, score: 0}]\n",
      ),
    ),
    error: "<root>/scorers/quality/scorer.md: labels must have unique values: 'pass' is repeated",
  },
  {
    id: "M34: a scorer has a label at or above passingScore",
    broken: "every label below passingScore",
    build: withFiles(
      scorer(
        "name: Quality\nscopeMode: task\npassingScore: 0.9\nlabels: [{value: low, score: 0}, {value: mid, score: 0.5}]\n",
      ),
    ),
    error: "<root>/scorers/quality/scorer.md: labels need one scoring at or above passingScore 0.9",
  },
  {
    id: "M34: a scorer has a label below passingScore",
    broken: "every label at or above passingScore",
    build: withFiles(
      scorer(
        "name: Quality\nscopeMode: task\npassingScore: 0.2\nlabels: [{value: ok, score: 0.5}, {value: good, score: 1}]\n",
      ),
    ),
    error: "<root>/scorers/quality/scorer.md: labels need one scoring below passingScore 0.2",
  },
  // 5.8 Benchmarks
  {
    id: "M35: a suite targets exactly one of worker, stage, scopeMode",
    broken: "worker and stage together",
    build: withFiles(suite("name: Bench\nworker: builder\nstage: implement\ntasks: [first]\n")),
    error:
      "<root>/benchmarks/bench/suite.yaml: /: must NOT be valid; /: must NOT be valid; /: must NOT be valid; /: 'scopeMode' must have required property 'scopeMode'; /: must match exactly one schema in oneOf [OFS benchmark-suite.schema.json]",
  },
  {
    id: "M35: a suite's stage exists",
    broken: "stage names a Stage the Blueprint lacks",
    build: withFiles(suite("name: Bench\nstage: ghost\ntasks: [first]\n")),
    error: "<root>/benchmarks/bench/suite.yaml: stage 'ghost' is not a Stage of the Blueprint",
  },
  {
    id: "M35: a suite's worker exists",
    broken: "worker names a Worker that does not exist",
    build: withFiles(suite("name: Bench\nworker: ghost\ntasks: [first]\n")),
    error: "<root>/benchmarks/bench/suite.yaml: worker 'ghost' is not a Worker of the definition",
  },
  {
    id: "M35: a suite's name is unique",
    broken: "two suites named Bench",
    build: withFiles({
      ...suite(SUITE),
      "benchmarks/aaa/suite.yaml": SUITE,
      "benchmarks/aaa/tasks/first.yaml": TASK,
    }),
    error: "<root>/benchmarks/bench/suite.yaml: suite name 'Bench' is already used by benchmarks/aaa/suite.yaml",
  },
  {
    id: "M36: every task slug has a task file",
    broken: "tasks lists a slug without a file",
    build: withFiles(suite("name: Bench\nstage: implement\ntasks: [first, absent]\n")),
    error: "<root>/benchmarks/bench/suite.yaml: task 'absent' has no benchmarks/bench/tasks/absent.yaml",
  },
  {
    id: "M37: every task file is listed in tasks",
    broken: "a task file the suite does not list",
    build: withFiles(suite("name: Bench\nstage: implement\ntasks: []\n")),
    error: "<root>/benchmarks/bench/suite.yaml: task 'first' (tasks/first.yaml) is not listed in tasks",
  },
  {
    id: "M37: every task file is listed in tasks exactly once",
    broken: "a slug listed twice",
    build: withFiles(suite("name: Bench\nstage: implement\ntasks: [first, first]\n")),
    error:
      "<root>/benchmarks/bench/suite.yaml: /tasks: must NOT have duplicate items (items ## 0 and 1 are identical) [OFS benchmark-suite.schema.json]",
  },
  {
    id: "M38: every Worker a configuration names exists",
    broken: "a configuration names a missing Worker",
    build: withFiles(
      suite(
        "name: Bench\nstage: implement\ntasks: [first]\nconfigurations:\n  - name: a\n    workers: [{worker: ghost, model: m}]\n",
      ),
    ),
    error: "<root>/benchmarks/bench/suite.yaml: configuration 'a' names unknown worker 'ghost'",
  },
  {
    id: "M39: configuration names are unique within a suite",
    broken: "two configurations named a",
    build: withFiles(
      suite(
        "name: Bench\nstage: implement\ntasks: [first]\nconfigurations:\n  - name: a\n    workers: [{worker: builder, model: m}]\n  - name: a\n    workers: [{worker: builder, model: n}]\n",
      ),
    ),
    error: "<root>/benchmarks/bench/suite.yaml: configuration name 'a' is used twice",
  },
];

/** The MUSTs of section 5 the loader or the schemas enforce, by number: every number from 5 to 39 has a row. */
const NUMBERED = (id: string): number | null => {
  const match = /^M(\d+):/.exec(id);
  return match ? Number(match[1]) : null;
};

function messageOf(root: string): string | null {
  try {
    load(root);
    return null;
  } catch (error) {
    return (error instanceof Error ? error.message : String(error)).replaceAll(root, "<root>");
  }
}

describe("the MUSTs of SPEC.md section 5", () => {
  test("every MUST from M5 to M39 has a rejected definition", () => {
    const numbers = new Set(MUSTS.flatMap(({ id }) => NUMBERED(id) ?? []));
    expect(Array.from({ length: 35 }, (_, index) => index + 5).filter((number) => !numbers.has(number))).toEqual([]);
  });

  test("the deferred MUSTs are M8, M11 and M12, and the rest are exercised", () => {
    const numbersOf = (musts: ReadonlyArray<Must>): Set<number> =>
      new Set(musts.flatMap(({ id }) => NUMBERED(id) ?? []));
    const deferred = MUSTS.filter((must) => must.deferred !== undefined);
    const withoutReason = deferred.flatMap((must) => (must.deferred?.trim() ? [] : [must.id]));
    // 35 MUSTs (M5 to M39): 32 have a row that exercises the rule, 3 are deferred.
    expect([...numbersOf(deferred)]).toEqual([8, 11, 12]);
    expect(numbersOf(MUSTS.filter((must) => must.deferred === undefined)).size).toBe(32);
    expect(withoutReason).toEqual([]);
  });

  test.each(
    MUSTS.map(
      (must) => [`${must.deferred === undefined ? "" : "(deferred) "}${must.id} -- ${must.broken}`, must] as const,
    ),
  )("%s", (_name, must) => {
    expect(messageOf(must.build())).toBe(must.error);
  });
});

/** One row per kind of check: this factory's loader, a schema, a name lookup in a Worker file, a measure. */
const VALIDATED = [
  "M5: with several codeForges every repository declares codeForge -- two forges, a repository without codeForge",
  "M6: a requiredRepos entry matches a declared repository -- a Worker requires a repository the factory does not declare",
  "M19: an automation declares at least one trigger -- triggers is empty",
  "M30: deliveryIdHeader names no credential-bearing header -- deliveryIdHeader is Authorization",
  "M34: a scorer has a label at or above passingScore -- every label below passingScore",
];

describe("the validate command, which CI runs on definitions, rejects what the loader rejects", () => {
  const rows = MUSTS.map((must) => [`${must.id} -- ${must.broken}`, must] as const);

  test("the representative rows exist", () => {
    expect(VALIDATED.filter((name) => !rows.some(([title]) => title === name))).toEqual([]);
  });

  test.each(rows.filter(([title]) => VALIDATED.includes(title)))("%s", (_name, must) => {
    const root = must.build();
    const checked = validate(root);
    expect(checked.returncode).toBe(1);
    expect(checked.stderr).toContain(must.error.replaceAll("<root>", root));
  });
});

describe("a repository reference that names its forge goes on to the unsupported-feature rejections", () => {
  test.each([
    [
      "a Worker",
      withFiles(worker("requiredRepos: [{owner: example, name: api, codeForge: github}]\n"), twoForges),
      "<root>/workers/builder/worker.md: 'requiredRepos' is not supported yet",
    ],
    [
      "an automation",
      withFiles(automation(`${ASSIGNED}requiredRepos: [{owner: example, name: api, codeForge: github}]\n`), twoForges),
      "<root>/automations/start/automation.md: 'requiredRepos' is not supported yet",
    ],
  ])("%s", (_name, build, error) => {
    expect(messageOf(build())).toBe(error);
  });
});

describe("schedule names (M23) and the limit on several schedules", () => {
  const schedules = (...triggers: ReadonlyArray<string>): string =>
    `triggers:\n${triggers.map((trigger) => `  - {provider: schedule, event: cron_fired, schedule: {${trigger}}}\n`).join("")}`;

  test.each([
    // Only one trigger omits its name, so M23 holds; a firing's run key cannot tell two schedules apart yet.
    ["one named and one unnamed schedule", schedules("cron: '@daily', name: nightly", "cron: '@hourly'")],
    [
      "one named and one null-named schedule",
      schedules("cron: '@daily', name: nightly", "cron: '@hourly', name: null"),
    ],
    ["two named schedules", schedules("cron: '@daily', name: nightly", "cron: '@hourly', name: hourly")],
  ])("%s: not supported yet, a limit of this factory and not a violation of M23", (_name, front) => {
    expect(messageOf(withFiles(automation(front))())).toBe(
      "<root>/automations/start/automation.md: more than one schedule trigger in an automation is not supported yet",
    );
  });
});

describe("a definition that is close to a MUST but keeps it loads", () => {
  test.each([
    // M30 names credential-bearing headers, not words: a header that merely contains `auth` or `token` carries an event id.
    ["M30: X-Author-Delivery-Id", webhook("deliveryIdHeader: X-Author-Delivery-Id\n")],
    ["M30: X-Token-Id", webhook("deliveryIdHeader: X-Token-Id\n")],
    ["M30: X-Request-Id", webhook("deliveryIdHeader: X-Request-Id\n")],
    // `name: null` is the same as no name (`optionalText` in common.schema.json), so one such schedule is one unnamed schedule.
    [
      "M23: one schedule with a null name",
      automation("triggers:\n  - {provider: schedule, event: cron_fired, schedule: {cron: '@daily', name: null}}\n"),
    ],
  ])("%s", (_name, files) => {
    const root = withFiles(files)();
    expect(messageOf(root)).toBeNull();
    expect(validate(root).returncode).toBe(0);
  });
});
