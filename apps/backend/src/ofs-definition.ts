import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import { CORE_PHASES, FIXED_WAIT_STATES, STAGE_NAME_PATTERN } from "@factory/api/run-states";

import { ofsTarget, reworkLimitOf, roleKind } from "./blueprint.js";
import type { ResultKind } from "./blueprint.js";
import type { Automation, Blueprint, BlueprintRoute, Dict, FlatStage, StageGate, WorkerDefaults } from "./config.js";
import { readOfsTriggers } from "./ofs-automation.js";
import { checkRepositoryForges, checkRequiredRepos } from "./ofs-forges.js";
import { readNotRunningYet } from "./ofs-measures.js";
import type { NotRunningYet } from "./ofs-measures.js";
import { checkOfsSchema } from "./ofs-schema.js";
import { checkScorer, checkScorerNames } from "./ofs-scorers.js";
import { globStar, isDir, isFile } from "./paths.js";

export interface OfsMarkdown {
  path: string;
  front: Dict;
  body: string;
}

export interface OfsDefinition {
  raw: Dict;
  workers: Map<string, OfsMarkdown>;
  runners: Map<string, Dict>;
  scorers: Map<string, OfsMarkdown>;
  /** Files of features that load but do not run yet, by feature. */
  notRunningYet: NotRunningYet;
  automations: Map<string, Automation>;
  blueprint: Blueprint;
  promptFiles: Array<string>;
}

function parseYaml(text: string, path: string): unknown {
  try {
    return parse(text);
  } catch (error) {
    throw new Error(`${path}: invalid YAML: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

function listDefinitionFiles(root: string, directory: string, suffix: string): Array<string> {
  const dir = join(root, directory);
  if (!isDir(dir)) return [];
  const names = readdirSync(dir);
  if (!suffix.endsWith(".md")) return globStar(dir, names, (name) => name.endsWith(suffix)).filter(isFile);
  const files = globStar(dir, names, (name) => isDir(join(dir, name)), suffix);
  const orphan = files.find((file) => !isFile(file));
  if (orphan) throw new Error(`${directory}/${basename(dirname(orphan))}: ${suffix} is missing`);
  return files;
}

function readMarkdown(coreDir: string, path: string, schema: string): OfsMarkdown {
  const text = readFileSync(path, "utf8").replaceAll(/\r\n?/g, "\n");
  const content = text.startsWith("---\n") ? text.slice(4) : "";
  const fence = /^---(?:\n|$)/m.exec(content);
  if (!fence) throw new Error(`${path}: missing YAML front matter between --- lines`);
  const front = parseYaml(content.slice(0, fence.index), path) ?? {};
  return {
    path,
    front: checkOfsSchema(coreDir, schema, path, front),
    body: content.slice(fence.index + fence[0].length),
  };
}

function routesOf(raw: string | Array<{ stage: string; when: string }>): Array<BlueprintRoute> {
  return typeof raw === "string" ? [{ to: raw, when: "always" }] : raw.map(({ stage, when }) => ({ to: stage, when }));
}

function checkedPrompt(root: string, stage: string, file: string): string {
  const path = resolve(root, file);
  const inside = (parent: string, candidate: string): boolean => {
    const rel = relative(parent, candidate);
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  if (
    isAbsolute(file) ||
    !inside(resolve(root), path) ||
    !isFile(path) ||
    !inside(realpathSync(root), realpathSync(path))
  ) {
    throw new Error(
      `blueprint stage '${stage}' prompt.file '${file}' must name an existing file inside the definition root`,
    );
  }
  return path;
}

function flatStage(root: string, id: string, raw: Dict, parent: string | null): { stage: FlatStage; path?: string } {
  if (!STAGE_NAME_PATTERN.test(id)) throw new Error(`Stage name '${id}' is not supported yet`);
  if (raw.gates !== undefined && raw.stages !== undefined) {
    throw new Error(`blueprint stage '${id}': Gates on a nested Scope are not supported yet`);
  }
  if (raw.comment !== undefined && raw.stages !== undefined) {
    throw new Error(`blueprint stage '${id}': a comment on a nested Scope is not supported yet`);
  }
  const gates = Object.entries<Omit<StageGate, "name">>(raw.gates ?? {}).map(([name, gate]) => {
    if (/^\d+$/.test(name)) throw new Error(`blueprint stage '${id}': Gate name '${name}' is not supported yet`);
    return {
      name,
      ...(gate.when === undefined ? {} : { when: gate.when }),
      prompt: gate.prompt,
      outputs: gate.outputs,
    };
  });
  const path = typeof raw.prompt === "object" ? checkedPrompt(root, id, raw.prompt.file) : undefined;
  return {
    ...(path === undefined ? {} : { path }),
    stage: {
      id,
      label: raw.displayName ?? id,
      parent,
      worker: raw.worker,
      prompt: path === undefined ? raw.prompt : readFileSync(path, "utf8").trim(),
      description: raw.description ?? undefined,
      inputs: raw.inputs,
      outputs: raw.outputs,
      ...(gates.length > 0 ? { gates } : {}),
      ...(raw.comment === undefined ? {} : { comment: raw.comment }),
      skills: raw.skills ?? [],
      goalRounds: raw.goal_rounds === true,
      reworkLimit: reworkLimitOf(id, raw),
      unconditionalTransition: typeof raw.to === "string",
      routes: routesOf(raw.to),
      ...(raw.start === undefined
        ? {}
        : {
            scopeStart: { routes: routesOf(raw.start.to), unconditional: typeof raw.start.to === "string" },
          }),
    },
  };
}

function checkRunner(runners: ReadonlyMap<string, Dict>, runner: string | null | undefined, source: string): void {
  if (typeof runner === "string" && !runners.has(runner))
    throw new Error(`${source}: runner '${runner}' has no runners/${runner}.yaml`);
}

function checkWorkers(raw: Dict, workers: ReadonlyMap<string, OfsMarkdown>, runners: ReadonlyMap<string, Dict>): void {
  if (workers.size === 0) throw new Error("workers/: the definition must declare at least one worker");
  const foremen = [...workers].filter(([, { front }]) => front.workerRole === "foreman");
  if (foremen.length !== 1) throw new Error("workers/: the definition must declare exactly one workerRole: foreman");
  if (raw.blueprint.worker !== foremen[0]![0]) {
    throw new Error(`blueprint.worker '${raw.blueprint.worker}' must name the Foreman '${foremen[0]![0]}'`);
  }
  if (runners.size > 1 && typeof raw.workerDefaults.runner !== "string") {
    throw new Error("runners/: name a default runner in workerDefaults.runner");
  }
  checkRunner(runners, raw.workerDefaults.runner, "factory.yaml workerDefaults.runner");
  checkRunner(runners, raw.scorerDefaults?.runner, "factory.yaml scorerDefaults.runner");
  for (const { path, front } of workers.values()) checkRunner(runners, front.runner, path);
}

function checkSkillReferences(root: string, workerFile: string, skills: ReadonlyArray<string>, source: string): void {
  for (const skill of skills) {
    if (
      !isFile(join(root, "skills", skill, "SKILL.md")) &&
      !isFile(join(dirname(workerFile), "skills", skill, "SKILL.md"))
    ) {
      throw new Error(`${source} references unknown skill '${skill}'`);
    }
  }
}

/** Sandbox artifacts produced only by a Stage whose Worker writes that `ResultKind`. */
const STAGE_ARTIFACT_PRODUCERS: ReadonlyMap<string, ResultKind> = new Map([
  ["plan.json", "plan"],
  ["deliverable.json", "triage"],
]);

const FACTORY_ARTIFACT_REF = /\/workspace\/\.factory\/([a-z0-9._-]+\.json)\b/g;

function resolveSkillFile(root: string, workerFile: string, skill: string): string | undefined {
  const local = join(dirname(workerFile), "skills", skill, "SKILL.md");
  if (isFile(local)) return local;
  const shared = join(root, "skills", skill, "SKILL.md");
  return isFile(shared) ? shared : undefined;
}

/** Reject active stage, worker, and skill prompts referencing a stage-produced artifact with no producer Stage. */
function checkStageArtifactReferences(
  root: string,
  blueprint: Blueprint,
  workers: ReadonlyMap<string, OfsMarkdown>,
  stagePromptPaths: ReadonlyMap<string, string>,
): void {
  const stages = [...blueprint.stages.values()];
  const producedKinds = new Set<ResultKind>(
    stages.map((stage) => roleKind(workers.get(stage.worker!)?.front.workerRole)),
  );
  const activeWorkerNames = new Set(stages.map((stage) => stage.worker!));
  const stageSources = stages.map((stage) => ({
    label: stagePromptPaths.get(stage.id) ?? `blueprint stage '${stage.id}'`,
    text: stage.prompt ?? "",
  }));
  const workerSources = [...activeWorkerNames].flatMap((name) => {
    const worker = workers.get(name);
    return worker ? [{ label: relative(root, worker.path), text: worker.body }] : [];
  });
  const skillPaths = new Set(
    stages.flatMap((stage) => {
      const worker = workers.get(stage.worker!);
      if (!worker) return [];
      const referenced = [...(worker.front.skills ?? []), ...stage.skills];
      return referenced.flatMap((skill) => {
        const file = resolveSkillFile(root, worker.path, skill);
        return file === undefined ? [] : [file];
      });
    }),
  );
  const skillSources = [...skillPaths].map((file) => ({
    label: relative(root, file),
    text: readFileSync(file, "utf8"),
  }));
  const problems = [...stageSources, ...workerSources, ...skillSources].flatMap(({ label, text }) => {
    const missing = [...new Set([...text.matchAll(FACTORY_ARTIFACT_REF)].map((match) => match[1]!))].filter((file) => {
      const required = STAGE_ARTIFACT_PRODUCERS.get(file);
      return required !== undefined && !producedKinds.has(required);
    });
    return missing.map((file) => {
      const required = STAGE_ARTIFACT_PRODUCERS.get(file)!;
      return `${label}: references '/workspace/.factory/${file}', but no Stage in the Blueprint runs a Worker producing '${required}'`;
    });
  });
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

function readStages(root: string, raw: Dict, parent: string | null = null): Array<ReturnType<typeof flatStage>> {
  return Object.entries(raw).flatMap(([name, entry]) => [
    flatStage(root, name, entry, parent),
    ...(entry.stages === undefined ? [] : readStages(root, entry.stages, name)),
  ]);
}

function checkScope(
  name: string | null,
  start: ReadonlyArray<BlueprintRoute>,
  siblings: ReadonlyMap<string, FlatStage>,
  actions?: ReadonlyMap<string, unknown>,
): void {
  const label = name === null ? "blueprint" : `blueprint Scope '${name}'`;
  for (const { to } of start) {
    if (!siblings.has(to)) throw new Error(`${label}.start.to target '${to}' must be a sibling stage`);
  }
  for (const { id, routes } of siblings.values()) {
    for (const { to } of routes) {
      if (!actions?.has(to) && !ofsTarget(siblings, to, name))
        throw new Error(`blueprint stage '${id}' target '${to}' is not a sibling stage or an outcome`);
    }
  }

  const pending = new Set(start.map(({ to }) => to));
  for (const id of pending) {
    for (const { to } of siblings.get(id)!.routes) {
      if (to === "end" || actions?.has(to)) return;
      if (siblings.has(to)) pending.add(to);
    }
  }
  throw new Error(`${label} end is not reachable from start`);
}

function checkWorkerContainment(contained: ReadonlyMap<string, ReadonlyArray<string>>): void {
  const checked = new Set<string>();
  const visiting = new Set<string>();
  function visit(worker: string): void {
    if (visiting.has(worker)) throw new Error(`worker containment cycle through '${worker}'`);
    if (checked.has(worker)) return;
    visiting.add(worker);
    contained.get(worker)?.forEach(visit);
    visiting.delete(worker);
    checked.add(worker);
  }
  [...contained.keys()].forEach(visit);
}

function checkBlueprint(
  root: string,
  blueprint: Blueprint,
  start: Array<BlueprintRoute>,
  workers: ReadonlyMap<string, OfsMarkdown>,
): void {
  const siblings = new Map<string | null, Map<string, FlatStage>>();
  const contained = new Map<string, Array<string>>();
  for (const stage of blueprint.stages.values()) {
    const { id, worker, parent, scopeStart, skills } = stage;
    const assigned = workers.get(worker!);
    if (!assigned) throw new Error(`blueprint stage '${id}' references unknown worker '${worker}'`);
    if ((parent !== null || scopeStart) && worker === blueprint.worker)
      throw new Error(`the Foreman cannot staff nested Scope stage '${id}'`);
    checkSkillReferences(root, assigned.path, skills, `blueprint Stage '${id}'`);
    const group = siblings.get(parent) ?? new Map<string, FlatStage>();
    group.set(id, stage);
    siblings.set(parent, group);
    if (scopeStart) {
      const driver = (parent === null ? blueprint.worker : blueprint.stages.get(parent)?.worker)!;
      contained.set(driver, [...(contained.get(driver) ?? []), worker!]);
    }
  }
  checkWorkerContainment(contained);
  checkScope(null, start, siblings.get(null) ?? new Map(), blueprint.mergeActions);
  for (const { id, scopeStart } of blueprint.stages.values()) {
    if (scopeStart) checkScope(id, scopeStart.routes, siblings.get(id)!);
  }
}

export function ofsWorkerSettings(defaults: Dict, defaultRunner: string, worker: Dict = {}): WorkerDefaults {
  const base = defaults.harness ?? { type: "claude-code", model: defaults.model };
  const over = worker.harness ?? {};
  const runner = worker.runner ?? defaults.runner ?? defaultRunner;
  if (typeof worker.model === "string") return { provider: "claude", model: worker.model, runner };
  const type = over.type ?? base.type;
  const effort = Object.hasOwn(over, "reasoningLevel") ? over.reasoningLevel : base.reasoningLevel;
  return {
    provider: type === "agy" ? "agy" : "claude",
    model: over.model ?? base.model,
    runner,
    ...(typeof effort === "string" && effort !== "" ? { effort } : {}),
  };
}

const supportedHarnesses = new Set(["claude-code", "agy"]);
/** The empty string clears an inherited level (the schema allows it on an override). */
const supportedReasoningLevels = new Set(["", "low", "medium", "high", "xhigh", "max"]);

function checkHarness(harness: Dict | undefined, source: string): void {
  if (typeof harness?.type === "string" && !supportedHarnesses.has(harness.type))
    throw new Error(`${source}: harness type '${harness.type}' is not supported yet`);
  if (typeof harness?.reasoningLevel === "string" && !supportedReasoningLevels.has(harness.reasoningLevel))
    throw new Error(`${source}: harness reasoningLevel '${harness.reasoningLevel}' is not supported yet`);
  if (harness?.auth?.source === "secret")
    throw new Error(`${source}: harness auth.source 'secret' is not supported yet`);
}

function checkUnavailable(raw: Dict, keys: ReadonlyArray<string>, source: string): void {
  for (const key of keys) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if ((key === "secrets" || key === "mcpServers") && Object.keys(value).length === 0) continue;
    throw new Error(`${source}: '${key}' is not supported yet`);
  }
}

function readRunner(coreDir: string, file: string): Dict {
  const runner = checkOfsSchema(coreDir, "runner.schema.json", file, parseYaml(readFileSync(file, "utf8"), file));
  if ("x-workspace-tools" in runner && typeof runner["x-workspace-tools"] !== "boolean")
    throw new Error(`${file}: x-workspace-tools must be a boolean`);
  const os = runner.platform?.os ?? "linux";
  if (os !== "linux") throw new Error(`${file}: runner platform '${os}' is not supported yet`);
  if (runner.capabilities?.computerUse === true) throw new Error(`${file}: runner computerUse is not supported yet`);
  checkUnavailable(runner.platform.linux, ["registryCredentialSecretName"], file);
  return runner;
}

function readScorer(
  coreDir: string,
  path: string,
  defaults: Dict,
  runners: ReadonlyMap<string, Dict>,
  workers: ReadonlyMap<string, OfsMarkdown>,
  stages: ReadonlyMap<string, FlatStage>,
): OfsMarkdown {
  const scorer = readMarkdown(coreDir, path, "scorer.schema.json");
  const { front } = scorer;
  checkScorer(scorer, workers, stages);
  checkUnavailable(front, ["secrets", "mcpServers"], path);
  checkRunner(runners, front.runner, path);
  return {
    ...scorer,
    front: { ...front, model: front.model ?? defaults.model, runner: front.runner ?? defaults.runner },
  };
}

function readAutomation(coreDir: string, file: string, raw: Dict, stages: ReadonlyMap<string, FlatStage>): Automation {
  const { front, body } = readMarkdown(coreDir, file, "automation.schema.json");
  checkHarness(front.harness, file);
  checkRequiredRepos(raw, front.requiredRepos, file);
  checkUnavailable(front, ["worker", "model", "harness", "runner", "secrets", "mcpServers", "requiredRepos"], file);
  if (front.stage !== undefined && !stages.has(front.stage)) {
    throw new Error(`${file}: stage '${front.stage}' is not a Stage of the Blueprint`);
  }
  const triggers = readOfsTriggers(file, front.triggers);
  return {
    triggers: front.enabled === false ? [] : triggers,
    instruction: body.trim(),
    ...(front.stage === undefined ? {} : { entryStage: front.stage }),
  };
}

function checkCodeForges(raw: Dict, path: string): void {
  const repositoryForges = (raw.repositories ?? []).flatMap(({ codeForge }: Dict) =>
    codeForge === undefined ? [] : [codeForge],
  );
  for (const forge of [...(raw.codeForges ?? []), ...repositoryForges]) {
    if (forge !== "github") throw new Error(`${path}: code forge '${forge}' is not supported yet`);
  }
}

const coreTimeoutStates = new Set([...CORE_PHASES, ...FIXED_WAIT_STATES]);

export function readOfsDefinition(root: string, coreDir: string, text: string): OfsDefinition {
  const path = join(root, "factory.yaml");
  const parsed = parseYaml(text, path);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "schemaVersion" in parsed &&
    parsed.schemaVersion === "v1alpha2"
  ) {
    throw new Error(
      `${path}: v1alpha2 was removed. Migrate to Open Factory Spec 0.1 using the migration guide in docs/running.md#migrate-a-definition-to-open-factory-spec-01`,
    );
  }
  const raw = checkOfsSchema(coreDir, "factory.schema.json", path, parsed);
  checkRepositoryForges(raw, path);
  if (!raw.blueprint) throw new Error(`${path}: definitions without a blueprint are not supported yet`);
  const egressPolicy = join(root, "policies", "egress.yaml");
  if (isFile(egressPolicy)) {
    throw new Error(
      `${egressPolicy}: 0.1 definitions set egress with networkPolicy.allowedHosts on the factory or a Worker`,
    );
  }
  checkUnavailable(raw, ["secrets", "mcpServers", "cloudProviders"], path);
  checkUnavailable(raw.workerDefaults, ["secrets", "mcpServers"], `${path} workerDefaults`);
  checkHarness(raw.workerDefaults.harness, `${path} workerDefaults`);
  checkUnavailable(raw.scorerDefaults ?? {}, ["secrets", "mcpServers"], `${path} scorerDefaults`);
  const workers = new Map(
    listDefinitionFiles(root, "workers", "worker.md").map((file) => [
      basename(dirname(file)),
      readMarkdown(coreDir, file, "worker.schema.json"),
    ]),
  );
  for (const { path: file, front } of workers.values()) {
    checkRequiredRepos(raw, front.requiredRepos, file);
    checkUnavailable(front, ["secrets", "mcpServers", "requiredRepos", "spawnableBy"], file);
    checkHarness(front.harness, file);
    checkSkillReferences(root, file, front.skills ?? [], file);
  }
  const runners = new Map(
    listDefinitionFiles(root, "runners", ".yaml").map((file) => [basename(file, ".yaml"), readRunner(coreDir, file)]),
  );
  if (runners.size === 0) throw new Error("runners/: a definition without a Runner is not supported yet");
  checkWorkers(raw, workers, runners);
  const start = routesOf(raw.blueprint.start.to);
  const entries = Object.entries<Dict>(raw.blueprint.stages);
  const actions = entries.filter(([, entry]) => entry.action === "merge");
  if (raw.merge?.review && !actions.length) throw new Error("Risk review requires a merge action");
  const nodes = readStages(root, Object.fromEntries(entries.filter(([, entry]) => !entry.action)));
  for (const [name, action] of actions) {
    if (
      !STAGE_NAME_PATTERN.test(name) ||
      ["end", "rejected", "escalated"].includes(name) ||
      nodes.some(({ stage }) => stage.id === name)
    )
      throw new Error(`Invalid or duplicate merge Stage '${name}'`);
    const keys = action.require.flatMap((condition: Dict) => Object.keys(condition));
    if (new Set(keys).size !== keys.length) throw new Error(`Repeated merge requirement in '${name}'`);
    if (!nodes.some(({ stage }) => stage.parent === null && stage.routes.some(({ to }) => to === name)))
      throw new Error(`No root Transition leads to merge Stage '${name}'`);
  }
  const stages = new Map<string, FlatStage>();
  for (const { stage } of nodes) {
    if (stages.has(stage.id)) throw new Error(`Stage name '${stage.id}' must be globally unique`);
    stages.set(stage.id, stage);
  }
  const blueprint: Blueprint = {
    mergeActions: new Map(actions.map(([name, entry]) => [name, entry.require])),
    worker: raw.blueprint.worker,
    entry: start[0]!.to,
    ...(Array.isArray(raw.blueprint.start.to) ? { startTransitions: start } : {}),
    stages,
    order: [...stages.keys()],
  };
  checkBlueprint(root, blueprint, start, workers);
  const stagePromptPaths = new Map(
    nodes.flatMap(({ stage, path: file }) => (file === undefined ? [] : [[stage.id, relative(root, file)] as const])),
  );
  checkStageArtifactReferences(root, blueprint, workers, stagePromptPaths);
  for (const state of Object.keys(raw.timeouts_minutes ?? {})) {
    if (stages.get(state)?.scopeStart)
      throw new Error(`${path}: timeouts_minutes for Scope '${state}' is not supported yet`);
    if (!stages.has(state) && !coreTimeoutStates.has(state)) {
      throw new Error(`${path}: timeouts_minutes names unknown Stage or core state '${state}'`);
    }
  }
  const scorers = new Map(
    listDefinitionFiles(root, "scorers", "scorer.md").map((file) => [
      basename(dirname(file)),
      readScorer(coreDir, file, raw.scorerDefaults ?? {}, runners, workers, stages),
    ]),
  );
  checkScorerNames(root, [...scorers.values()]);
  // Read before the forge rejection, as the Workers are: M6 and M7 explain a bad reference before an unsupported forge hides it.
  const automations = new Map(
    listDefinitionFiles(root, "automations", "automation.md").map((file) => [
      basename(dirname(file)),
      readAutomation(coreDir, file, raw, stages),
    ]),
  );
  checkCodeForges(raw, path);
  return {
    raw,
    workers,
    runners,
    scorers,
    notRunningYet: readNotRunningYet(coreDir, root, {
      integrations: raw.integrations ?? [],
      scorerFiles: [...scorers.values()].map(({ path: file }) => file),
      workers: new Set(workers.keys()),
      stages: new Set(stages.keys()),
    }),
    automations,
    blueprint,
    promptFiles: nodes.flatMap(({ path: file }) => (file === undefined ? [] : [relative(root, file)])),
  };
}
