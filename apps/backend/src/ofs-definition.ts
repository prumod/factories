import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import { CORE_PHASES, FIXED_WAIT_STATES, STAGE_NAME_PATTERN } from "@factory/api/chat";

import { ofsTarget, reworkLimitOf } from "./blueprint.js";
import type { Automation, Blueprint, BlueprintRoute, Dict, FlatStage, WorkerDefaults } from "./config.js";
import { readNotRunningYet } from "./ofs-measures.js";
import type { NotRunningYet } from "./ofs-measures.js";
import { checkOfsSchema } from "./ofs-schema.js";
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

function flatStage(root: string, id: string, raw: Dict): { stage: FlatStage; path?: string } {
  if (!STAGE_NAME_PATTERN.test(id)) throw new Error(`Stage name '${id}' is not supported yet`);
  if (raw.stages) throw new Error(`blueprint stage '${id}': nested Scopes are not supported yet`);
  if (raw.gates) throw new Error(`blueprint stage '${id}': Gates are not supported yet`);
  const path = typeof raw.prompt === "string" ? undefined : checkedPrompt(root, id, raw.prompt.file);
  return {
    ...(path === undefined ? {} : { path }),
    stage: {
      id,
      leafId: id,
      label: raw.displayName ?? id,
      parent: null,
      kind: "work",
      worker: raw.worker,
      prompt: path === undefined ? raw.prompt : readFileSync(path, "utf8").trim(),
      description: raw.description ?? undefined,
      inputs: raw.inputs,
      outputs: raw.outputs,
      skills: raw.skills ?? [],
      goalRounds: raw.goal_rounds === true,
      reworkLimit: reworkLimitOf(id, raw),
      unconditionalTransition: typeof raw.to === "string",
      routes: routesOf(raw.to),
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

function checkBlueprint(
  root: string,
  start: ReadonlyArray<BlueprintRoute>,
  stages: ReadonlyMap<string, FlatStage>,
  workers: ReadonlyMap<string, OfsMarkdown>,
): void {
  for (const { to } of start) {
    if (ofsTarget(stages, to)?.kind !== "stage") {
      throw new Error(`blueprint.start.to target '${to}' must be a sibling stage`);
    }
  }
  for (const { id, worker, routes, skills } of stages.values()) {
    const assigned = workers.get(worker!);
    if (!assigned) throw new Error(`blueprint stage '${id}' references unknown worker '${worker}'`);
    checkSkillReferences(root, assigned.path, skills, `blueprint Stage '${id}'`);
    for (const { to } of routes) {
      if (!ofsTarget(stages, to))
        throw new Error(`blueprint stage '${id}' target '${to}' is not a sibling stage or an outcome`);
    }
  }

  const pending = new Set(start.map(({ to }) => to));
  for (const id of pending) {
    for (const { to } of stages.get(id)!.routes) {
      if (to === "end") return;
      if (stages.has(to)) pending.add(to);
    }
  }
  throw new Error("blueprint end is not reachable from start");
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
  const os = runner.platform?.os ?? "linux";
  if (os !== "linux") throw new Error(`${file}: runner platform '${os}' is not supported yet`);
  if (runner.capabilities?.computerUse === true) throw new Error(`${file}: runner computerUse is not supported yet`);
  checkUnavailable(runner.platform.linux, ["registryCredentialSecretName"], file);
  return runner;
}

function readScorer(coreDir: string, path: string, defaults: Dict, runners: ReadonlyMap<string, Dict>): OfsMarkdown {
  const scorer = readMarkdown(coreDir, path, "scorer.schema.json");
  const { front } = scorer;
  checkUnavailable(front, ["secrets", "mcpServers"], path);
  checkRunner(runners, front.runner, path);
  return {
    ...scorer,
    front: { ...front, model: front.model ?? defaults.model, runner: front.runner ?? defaults.runner },
  };
}

/** The trigger shape this engine already runs. Other OFS automation behavior lands separately. */
function readAutomation(coreDir: string, file: string): Automation {
  const { front, body } = readMarkdown(coreDir, file, "automation.schema.json");
  checkHarness(front.harness, file);
  checkUnavailable(
    front,
    ["stage", "worker", "model", "harness", "runner", "secrets", "mcpServers", "requiredRepos"],
    file,
  );
  const entries: Array<Dict> = front.triggers;
  const triggers = entries.map(({ provider, event, filter }) => {
    if (provider !== "github" || event !== "issue_assigned") {
      throw new Error(`${file}: trigger '${provider}/${event}' is not supported yet`);
    }
    const allowed = new Set(["repos", "assignees", "labels", "authors"]);
    for (const [key, values] of Object.entries(filter ?? {})) {
      if (!allowed.has(key) || !Array.isArray(values) || !values.every((value) => typeof value === "string")) {
        throw new Error(`${file}: trigger filter '${key}' is not supported yet`);
      }
    }
    return { provider, event, filter: filter ?? {} };
  });
  return { triggers: front.enabled === false ? [] : triggers, instruction: body.trim() };
}

function checkCodeForges(raw: Dict, path: string): void {
  const repositoryForges = (raw.repositories ?? []).flatMap(({ codeForge }: Dict) =>
    codeForge === undefined ? [] : [codeForge],
  );
  for (const forge of [...(raw.codeForges ?? []), ...repositoryForges]) {
    if (forge !== "github") throw new Error(`${path}: code forge '${forge}' is not supported yet`);
  }
}

/** A 0.1 definition has no approval requests: an unplanned approval is a Question with `approve` and `decline` choices. */
function checkNoApprovals(parsed: unknown, path: string): void {
  if (parsed === null || typeof parsed !== "object" || !("blueprint" in parsed)) return;
  const { blueprint } = parsed;
  if (blueprint !== null && typeof blueprint === "object" && Object.hasOwn(blueprint, "approvals")) {
    throw new Error(
      `${path}: blueprint.approvals: a 0.1 definition has no approvals map: ask a Question with the choices "approve" and "decline"`,
    );
  }
}

const coreTimeoutStates = new Set([...CORE_PHASES, ...FIXED_WAIT_STATES]);

export function readOfsDefinition(root: string, coreDir: string, text: string): OfsDefinition {
  const path = join(root, "factory.yaml");
  const parsed = parseYaml(text, path);
  checkNoApprovals(parsed, path);
  const raw = checkOfsSchema(coreDir, "factory.schema.json", path, parsed);
  checkCodeForges(raw, path);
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
  const rawStages: Dict = raw.blueprint.stages;
  const leaves = Object.entries(rawStages).map(([id, stage]) => flatStage(root, id, stage));
  const stages = new Map(leaves.map(({ stage }) => [stage.id, stage]));
  checkBlueprint(root, start, stages, workers);
  for (const state of Object.keys(raw.timeouts_minutes ?? {})) {
    if (!stages.has(state) && !coreTimeoutStates.has(state)) {
      throw new Error(`${path}: timeouts_minutes names unknown Stage or core state '${state}'`);
    }
  }
  const scorers = new Map(
    listDefinitionFiles(root, "scorers", "scorer.md").map((file) => [
      basename(dirname(file)),
      readScorer(coreDir, file, raw.scorerDefaults ?? {}, runners),
    ]),
  );
  return {
    raw,
    workers,
    runners,
    scorers,
    notRunningYet: readNotRunningYet(coreDir, root, {
      integrations: raw.integrations ?? [],
      scorerFiles: [...scorers.values()].map(({ path: file }) => file),
    }),
    automations: new Map(
      listDefinitionFiles(root, "automations", "automation.md").map((file) => [
        basename(dirname(file)),
        readAutomation(coreDir, file),
      ]),
    ),
    blueprint: {
      format: "0.1",
      worker: raw.blueprint.worker,
      entry: start[0]!.to,
      ...(Array.isArray(raw.blueprint.start.to) ? { startTransitions: start } : {}),
      stages,
      order: [...stages.keys()],
      approvals: {},
    },
    promptFiles: leaves.flatMap(({ path: file }) => (file === undefined ? [] : [relative(root, file)])),
  };
}
