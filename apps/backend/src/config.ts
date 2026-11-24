/**
 * Factory configuration: the v1alpha2 definition files.
 *
 * factory.yaml, workers/<name>/worker.md, stages/<name>.md, automations/<name>/automation.md,
 * runners/<name>.yaml, skills/<name>/SKILL.md, policies/, and optional stakes/.
 * Code host messages, PR bodies, dashboard chat prompt, and Run Thread scoping prompt
 * are owned by the core (src/core-templates.tsx). The definition is the only input
 * that carries organization or person data; nothing here overrides it.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";

import type { Run } from "./db.js";
import { codepointCompare, defaultDefinitionsDir, findCoreDir, globStar, isDir, isFile, repoRoot } from "./paths.js";
import { render } from "./template.js";
import { loadStakes, type Stake } from "./stakes.js";
import { coreHandlers } from "./core-templates.js";
import { loadHandlers, type EventData, type EventName, type Handler, type RunEvent } from "./templates.js";

/** A folder of a GitHub repo at one commit: where a fetched definition came from. `path` is the folder in the repo, "" for the root. */
export interface GitHubFolder {
  repo: string;
  path: string;
  sha: string;
}

export type Dict = Record<string, any>;

// The core (this code and schemas/: apps/backend in the repo) lives in FACTORY_HOME. The factory
// definitions (each a directory with factory.yaml, agents/, automations/, runners/, skills/, policies/,
// messages/, prompts/) live in FACTORY_DEFINITIONS_DIR, by default definitions/ in the repo root.
// One process runs one engine per definition.
export const HOME: string = process.env.FACTORY_HOME ?? findCoreDir();
export const DEFINITIONS_DIR: string = defaultDefinitionsDir();
export const DATA_DIR: string = process.env.FACTORY_DATA_DIR ?? "/var/lib/factory";

export const DEFINITION_FILES = ["factory.yaml", "workers", "stages", "agents", "automations", "runners", "skills", "policies", "messages", "prompts", "stakes"];
// The TypeScript core (dist/ is built from src/) and what it runs on: the schemas and the dependencies,
// locked in the repo root's bun.lock (LOCK_FILE).
export const CORE_FILES = ["src", "schemas", "package.json"];
export const LOCK_FILE = "bun.lock";
export const EGRESS_POLICY = "policies/egress.yaml";
export const REDACTION_POLICY = "policies/redaction.yaml";
export const PERMISSIONS_POLICY = "policies/agent-permissions.yaml";

/** state -> [agentTypes in order of preference, run-record role, step skill / result schema name] */
export const STATE_AGENT: Readonly<Record<string, readonly [readonly string[], string, string]>> = {
  TRIAGE: [["FOREMAN"], "triage", "triage"],
  PLAN: [["SPEC", "FOREMAN"], "planner", "plan"],
  IMPLEMENT: [["IMPLEMENT"], "coder", "implement"],
  VERIFY: [["REVIEW"], "verifier", "verify"],
  GRADE: [["GRADER"], "grader", "grade"],
};
export const TRIGGER = ["github", "issue_assigned"] as const;

/** The definition has no agent for a state: agentForState and agentForRole throw it. */
export class NoAgentError extends Error {
  override name = "NoAgentError";
}
export const FRONT_MATTER = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/;
const HTML_COMMENT = /<!--[\s\S]*?-->\n?/g;

/** yaml.safe_load: duplicate keys are allowed (the last wins), as in PyYAML. */
export function loadYaml(text: string): unknown {
  return parseYaml(text, { uniqueKeys: false });
}

/** [front matter, body] of a Markdown file; [null, text] when it has none. */
export function splitFrontMatter(text: string): [Dict | null, string] {
  const m = FRONT_MATTER.exec(text);
  if (!m) return [null, text];
  return [loadYaml(m[1]!) as Dict | null, m[2]!];
}

function walk(dir: string, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
}

/** The definition's files, as the version hashes them: factory.yaml and everything under the definition's directories. Paths are relative, with `/`, in code point order. */
export function definitionFiles(definitionDir: string): string[] {
  const out: string[] = [];
  for (const top of DEFINITION_FILES) {
    const path = join(definitionDir, top);
    if (!existsSync(path)) continue;
    if (isFile(path)) out.push(top);
    else {
      const files: string[] = [];
      walk(path, files);
      out.push(...files.map((f) => relative(definitionDir, f).split(sep).join("/")).sort(codepointCompare));
    }
  }
  return out;
}

/** Content hash of the definition and the core code: the factory_version of a run. */
function computeVersion(definitionDir: string, coreDir: string): string {
  const h = createHash("sha256");
  const parts: [string, string][] = [...DEFINITION_FILES.map((t): [string, string] => [definitionDir, t]), ...CORE_FILES.map((t): [string, string] => [coreDir, t]), [repoRoot(coreDir), LOCK_FILE]];
  for (const [root, top] of parts) {
    const path = join(root, top);
    if (!existsSync(path)) continue;
    let files: string[];
    if (isFile(path)) files = [path];
    else {
      files = [];
      walk(path, files);
      files.sort(codepointCompare);
    }
    for (const f of files) {
      h.update(relative(root, f));
      h.update(readFileSync(f));
    }
  }
  return "sha256:" + h.digest("hex").slice(0, 16);
}

export interface SkillInfo {
  name: string;
  description: string;
}

export type AgentProvider = "claude" | "agy";

export interface Agent {
  name: string;
  description: string;
  agentType: string;
  provider: AgentProvider;
  model: string;
  /** CLI --effort; unset means the CLI's default */
  effort?: string;
  runner: string;
  /** the agent.md body, without HTML comments (license notices) */
  prompt: string;
  /** agents/<name>/skills (may not exist) */
  skillsDir: string;
  /** The skills in skillsDir, by name. */
  skills: SkillInfo[];
  /** Which settings the agent takes from agentDefaults in factory.yaml (agent.md does not set them). */
  inherits: { provider: boolean; model: boolean; effort: boolean; runner: boolean };
}

export interface Trigger {
  name: string;
  filter: Dict;
  instruction: string;
}

export interface Worker {
  name: string;
  description: string;
  workerRole: string;
  provider: AgentProvider;
  model: string;
  effort?: string;
  runner: string;
  prompt: string;
  skillsDir: string;
  skills: SkillInfo[];
  referencedSkills: string[];
  inherits: { provider: boolean; model: boolean; effort: boolean; runner: boolean };
}

export interface BlueprintRoute {
  to: string;
  when: string;
  label?: string;
}

export interface FlatStage {
  id: string;
  leafId: string;
  label: string;
  parent: string | null;
  kind: "work" | "gate";
  worker?: string;
  runner?: string;
  prompt?: string;
  skills: string[];
  goalRounds: boolean;
  routes: BlueprintRoute[];
}

export interface Blueprint {
  entry: string;
  stages: Map<string, FlatStage>;
  order: string[];
}

export interface StagePrompt {
  id: string;
  body: string;
  worker?: string;
  runner?: string;
  skills: string[];
}

export interface Automation {
  triggers: Dict[];
  instruction: string;
  entryStage?: string;
}

export interface SandboxSpec {
  image: string;
  cpu: string;
  memory: string;
  setup: string[];
  egress: string[];
}

export interface CodeReviewConfig {
  enabled: boolean;
  mode: "shadow" | "enforce";
  provider: "agy-ocr";
  model: string;
  maxFilesPerBatch: number;
  maxLinesPerBatch: number;
  batchConcurrency: number;
  batchTimeoutS: number;
  ruleFile: string;
}

/** Python's int(): numbers truncate, integer strings parse, anything else throws. */
function toInt(v: unknown): number {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) return parseInt(v, 10);
  throw new Error(`invalid integer: ${String(v)}`);
}

/** Python's bool(): empty containers, empty strings, zero and null are false. */
function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && typeof v === "object") return Object.keys(v).length > 0;
  return Boolean(v);
}

function req(raw: Dict, key: string): any {
  if (!Object.hasOwn(raw, key)) throw new Error(`factory.yaml lacks ${key}`);
  return raw[key];
}

/** Stake scheduler settings (`scheduler` in factory.yaml), every one resolved. */
export interface SchedulerSettings {
  learning_steps_minutes: number[];
  graduating_interval_days: number;
  easy_interval_days: number;
  starting_ease_percent: number;
  easy_bonus_percent: number;
  hard_interval_percent: number;
  interval_modifier_percent: number;
  relearning_steps_minutes: number[];
  new_interval_percent: number;
  minimum_interval_days: number;
  stuck_threshold_lapses: number;
  max_gap_days: number;
}

/** Anki's defaults: what a setting takes when `scheduler` leaves it out. */
export const SCHEDULER_DEFAULTS: Readonly<SchedulerSettings> = {
  learning_steps_minutes: [1, 10],
  graduating_interval_days: 1,
  easy_interval_days: 4,
  starting_ease_percent: 250,
  easy_bonus_percent: 130,
  hard_interval_percent: 120,
  interval_modifier_percent: 100,
  relearning_steps_minutes: [10],
  new_interval_percent: 0,
  minimum_interval_days: 1,
  stuck_threshold_lapses: 8,
  max_gap_days: 60,
};

export class Config {
  agents = new Map<string, Agent>();
  /** v1alpha2 workers/<name>/worker.md, by name */
  workers = new Map<string, Worker>();
  /** v1alpha2 stages/<id>.md, by stage ID */
  stages = new Map<string, StagePrompt>();
  /** v1alpha2 blueprint graph (null for legacy configs without blueprint) */
  blueprint: Blueprint | null = null;
  /** by name */
  automations = new Map<string, Automation>();
  /** stakes/<name>.md, by name */
  stakes = new Map<string, Stake>();
  /** by name */
  runners = new Map<string, Dict>();
  /** event -> handler (pre-populated with core-owned .tsx templates) */
  handlers = coreHandlers();
  egressAllow: string[] = [];
  /** skills/<name>: every agent has them */
  skills: SkillInfo[] = [];
  /** The files of the loaded definition (definitionFiles), relative to its directory. */
  files: string[] = [];
  /** Names of the environment variables that may enter a sandbox (policies/agent-permissions.yaml). */
  sandboxSecrets: string[] = [];
  /**
   * The deployment's environment (FACTORY_ENVIRONMENT), e.g. "staging"; null for production. Factories
   * in different environments share the target repo, so each automation label `L` becomes `L@<environment>`
   * outside production: an issue reaches only the factory whose environment its label names.
   */
  environment: string | null = null;

  constructor(
    readonly raw: Dict,
    readonly definitionDir: string,
    readonly coreDir: string = HOME,
    readonly version: string = "",
    /** The GitHub folder this definition was fetched from, at its commit; null when it was loaded from a local folder. */
    readonly githubFolder: GitHubFolder | null = null,
  ) {}

  get name(): string {
    return req(this.raw, "name");
  }

  get description(): string {
    return String(req(this.raw, "description")).trim();
  }

  /**
   * One entry per automation with a github issue_assigned trigger, ordered by automation
   * name: {name, filter, instruction}. An issue is handled by the first one it matches.
   */
  issueTriggers(): Trigger[] {
    const out: Trigger[] = [];
    const names = [...this.automations.keys()].sort(codepointCompare);
    for (const name of names) {
      const a = this.automations.get(name)!;
      for (const t of a.triggers) {
        if (t.provider === TRIGGER[0] && t.event === TRIGGER[1]) {
          const env = this.environment;
          const filter = env === null ? t.filter : { ...t.filter, labels: (t.filter.labels ?? []).map((l: string) => `${l}@${env}`) };
          out.push({ name, filter, instruction: a.instruction });
          break;
        }
      }
    }
    if (out.length === 0) throw new Error("no automation has a github issue_assigned trigger");
    return out;
  }

  /** Emit `event` for `run` with its data; returns the text its handler renders. */
  emit<N extends RunEvent>(event: N, run: Run, data: EventData[N]): string {
    const handler = this.handlers.get(event);
    if (handler === undefined) throw new Error(`no handler for event "${event}"`);
    return render(() => handler({ run, factory: this, ...data }));
  }

  /** The dashboard chat model's system prompt for a chat over `factories`: the chat-prompt event, which belongs to no run. */
  chatPrompt(factories: readonly Config[]): string {
    const handler = this.handlers.get("chat-prompt");
    if (handler === undefined) throw new Error(`no handler for event "chat-prompt"`);
    return render(() => handler({ factory: this, factories }));
  }

  /** The model workers run on unless their worker.md names another: workerDefaults.model. */
  get defaultModel(): string {
    const defaults = this.raw.workerDefaults ?? this.raw.agentDefaults;
    if (!defaults) throw new Error("factory.yaml lacks workerDefaults");
    return req(defaults, "model");
  }

  /** The issue_assigned trigger of one automation: its filter, and its instruction for the foreman. */
  issueTrigger(automation: string): Trigger {
    const t = this.issueTriggers().find((x) => x.name === automation);
    if (!t) throw new Error(`no issue_assigned trigger in automation ${automation}`);
    return t;
  }

  /** The repository the factory works on: the first in factory.yaml repositories. */
  get targetRepo(): string {
    const r = req(this.raw, "repositories")[0];
    return `${r.owner}/${r.name}`;
  }

  get baseBranch(): string {
    return req(this.raw, "base_branch");
  }

  get protectedPaths(): string[] {
    return req(this.raw, "protected_paths");
  }

  get testCommand(): string | null {
    return this.raw.test_command ?? null;
  }

  /** The stake scheduler settings: the `scheduler` block over Anki's defaults. */
  get scheduler(): SchedulerSettings {
    return { ...structuredClone(SCHEDULER_DEFAULTS), ...(this.raw.scheduler ?? {}) };
  }

  /** Optional secondary code review pass inside VERIFY (factory.yaml `code_review`). */
  get codeReview(): CodeReviewConfig | null {
    const cr = this.raw.code_review;
    if (!cr || cr.enabled !== true) return null;
    return {
      enabled: true,
      mode: cr.mode === "enforce" ? "enforce" : "shadow",
      provider: cr.provider,
      model: String(cr.model),
      maxFilesPerBatch: toInt(cr.max_files_per_batch ?? 4),
      maxLinesPerBatch: toInt(cr.max_lines_per_batch ?? 400),
      batchConcurrency: toInt(cr.batch_concurrency ?? 3),
      batchTimeoutS: toInt(cr.batch_timeout_seconds ?? 180),
      ruleFile: String(cr.rule_file ?? ".opencodereview/rule.json"),
    };
  }

  get pollIntervalS(): number {
    return toInt(req(this.raw, "poll_interval_seconds"));
  }

  limit(name: string): number {
    return toInt(req(this.raw, name));
  }

  timeoutS(state: string): number {
    const t = req(this.raw, "timeouts_minutes");
    return toInt(Object.hasOwn(t, state) ? t[state] : 60) * 60;
  }

  get sandboxUser(): [number, number] {
    const u = req(this.raw, "sandbox_user");
    return [toInt(u.uid), toInt(u.gid)];
  }

  get planApprovalRisks(): string[] {
    const p = this.raw.plan_approval;
    return (truthy(p) ? p : {}).required_for_risk ?? [];
  }

  get notifyEvents(): string[] {
    return req(req(this.raw, "notify"), "events");
  }

  get notifyAdapter(): string {
    return String(req(req(this.raw, "notify"), "adapter"));
  }

  get gitAuthor(): { name: string; email: string } {
    const a = req(this.raw, "git_author");
    return { name: String(a.name), email: String(a.email) };
  }

  /** Minutes a run may stay in a state, by state; a state not listed gets 60 (timeoutS). */
  get timeoutsMinutes(): Record<string, number> {
    return Object.fromEntries(Object.entries(req(this.raw, "timeouts_minutes") as Dict).map(([state, minutes]) => [state, toInt(minutes)]));
  }

  get waitForChecks(): boolean {
    return truthy(this.raw.wait_for_ci_checks ?? true);
  }

  /** True when this definition supplies the dashboard chat's model and system prompt. */
  get chat(): boolean {
    return this.raw.chat === true;
  }

  agentForState(state: string): Agent {
    const entry = STATE_AGENT[state];
    if (!entry) throw new Error(`unknown state ${state}`);
    for (const agentType of entry[0]) {
      const found = [...this.agents.values()].filter((a) => a.agentType === agentType);
      if (found.length > 1) throw new Error(`need at most one ${agentType} agent, found ${found.length}`);
      if (found.length === 1) return found[0]!;
    }
    throw new NoAgentError(`no ${entry[0].join(" or ")} agent for ${state}`);
  }

  agentForRole(role: string): Agent | null {
    const state = Object.keys(STATE_AGENT).find((s) => STATE_AGENT[s]![1] === role);
    return state ? this.agentForState(state) : null;
  }

  /**
   * The OpenSandbox sandbox spec for runners/<name>.yaml. Its egress allowlist is the
   * core hosts every factory needs (policies/egress.yaml) plus the runner's own `egress`.
   */
  runner(name: string): SandboxSpec {
    const r = this.runners.get(name);
    if (r === undefined) throw new Error(`no runner ${name}`);
    const egress = [...new Set<string>([...this.egressAllow, ...(r.egress ?? [])])];
    return {
      image: r.platform.linux.dockerImage,
      cpu: String(r.instanceShape.vcpus),
      memory: `${r.instanceShape.memoryGb}Gi`,
      setup: [...(r.setupCommands ?? [])],
      egress,
    };
  }

  get defaultRunner(): string {
    const defaults = this.raw.workerDefaults ?? this.raw.agentDefaults;
    if (!defaults) throw new Error("factory.yaml lacks workerDefaults");
    return req(defaults, "runner");
  }

  /** Name and email on every commit the factory makes. */
  get gitAuthorEnv(): Record<string, string> {
    const a = req(this.raw, "git_author");
    return {
      GIT_AUTHOR_NAME: a.name,
      GIT_AUTHOR_EMAIL: a.email,
      GIT_COMMITTER_NAME: a.name,
      GIT_COMMITTER_EMAIL: a.email,
    };
  }

  schemaPath(name: string): string {
    return join(this.coreDir, "schemas", name);
  }

  definitionPath(rel: string): string {
    return join(this.definitionDir, rel);
  }
}

function read(path: string): string {
  return readFileSync(path, "utf-8");
}

/** The skills under `dir` (<name>/SKILL.md), ordered by name. */
function loadSkills(dir: string): SkillInfo[] {
  const out: SkillInfo[] = [];
  for (const name of dirNames(dir).sort(codepointCompare)) {
    const file = join(dir, name, "SKILL.md");
    if (!existsSync(file)) continue;
    const [front] = splitFrontMatter(read(file));
    out.push({ name, description: String(front?.description ?? "").trim() });
  }
  return out;
}

function dirNames(base: string): string[] {
  return isDir(base) ? readdirSync(base) : [];
}

/** A folder holds no factory definition. */
export class NoDefinitionsError extends Error {
  override name = "NoDefinitionsError";
}

/** The definition directories under `dir`: `dir` itself when it holds factory.yaml, else its subdirectories that do, by name. */
export function definitionDirs(dir: string = DEFINITIONS_DIR): string[] {
  if (isFile(join(dir, "factory.yaml"))) return [dir];
  return globStar(dir, dirNames(dir), (n) => isFile(join(dir, n, "factory.yaml")));
}

/** Load every definition under `dir` (default FACTORY_DEFINITIONS_DIR). Factory names must be unique. */
export function loadAll(dir: string = DEFINITIONS_DIR, coreDir: string = HOME): Config[] {
  return loadFolders([{ dir, githubFolder: null }], coreDir);
}

/** The GitHub folder of the definition at `d`, found under `dir` (which was fetched from `githubFolder`): the subfolder of `dir` that holds `d`. */
function factoryFolder(dir: string, d: string, githubFolder: GitHubFolder | null): GitHubFolder | null {
  const rel = relative(dir, d).split(sep).join("/");
  if (githubFolder === null || rel === "") return githubFolder;
  return { ...githubFolder, path: [...githubFolder.path.split("/"), rel].filter((s) => s !== "").join("/") };
}

/** Load every definition under each folder, each folder fetched from its `githubFolder` (null: not fetched). Factory names must be unique across all of them. */
export function loadFolders(folders: ReadonlyArray<{ dir: string; githubFolder: GitHubFolder | null }>, coreDir: string = HOME): Config[] {
  const cfgs = folders.flatMap(({ dir, githubFolder }) => {
    const dirs = definitionDirs(dir);
    if (dirs.length === 0) throw new NoDefinitionsError(`no factory definition (factory.yaml in it, or in a subdirectory) in ${dir}`);
    return dirs.map((d) => load(d, coreDir, factoryFolder(dir, d, githubFolder)));
  });
  const seen = new Map<string, string>();
  for (const c of cfgs) {
    const other = seen.get(c.name);
    if (other) throw new Error(`factory name ${c.name} is used by both ${other} and ${c.definitionDir}`);
    seen.set(c.name, c.definitionDir);
  }
  return cfgs;
}

function flattenBlueprint(rawBlueprint: Dict | undefined): Blueprint | null {
  if (!rawBlueprint || !Array.isArray(rawBlueprint.stages)) return null;
  const stages = new Map<string, FlatStage>();
  const order: string[] = [];

  function walkStages(list: Dict[], parentId: string | null): void {
    for (const s of list) {
      const id = parentId ? `${parentId}.${s.id}` : String(s.id);
      if (Array.isArray(s.stages) && s.stages.length > 0) {
        walkStages(s.stages, id);
      } else {
        const flat: FlatStage = {
          id,
          leafId: String(s.id),
          label: String(s.label ?? s.id),
          parent: parentId,
          kind: s.kind === "gate" ? "gate" : "work",
          worker: s.worker,
          runner: s.runner,
          prompt: s.prompt,
          skills: Array.isArray(s.skills) ? s.skills.map(String) : [],
          goalRounds: s.goal_rounds === true,
          routes: Array.isArray(s.routes)
            ? s.routes.map((r: Dict) => ({
                to: String(r.to),
                when: String(r.when),
                ...(r.label ? { label: String(r.label) } : {}),
              }))
            : [],
        };
        stages.set(id, flat);
        order.push(id);
      }
    }
  }

  walkStages(rawBlueprint.stages, null);
  const entry = rawBlueprint.entry ? String(rawBlueprint.entry) : (order[0] ?? "");
  return { entry, stages, order };
}

/** Load the definition in root. `githubFolder` is the GitHub folder it was fetched from: the version carries its commit. */
export function load(root: string, coreDir: string = HOME, githubFolder: GitHubFolder | null = null): Config {
  const raw = loadYaml(read(join(root, "factory.yaml"))) as Dict;
  const version = computeVersion(root, coreDir);
  const cfg = new Config(raw, root, coreDir, githubFolder === null ? version : `${version}@${githubFolder.sha.slice(0, 12)}`, githubFolder);
  cfg.environment = process.env.FACTORY_ENVIRONMENT || null;
  const defaults = raw.workerDefaults ?? raw.agentDefaults ?? {};

  const workersDir = join(root, "workers");
  for (const path of globStar(workersDir, dirNames(workersDir), (n) => isDir(join(workersDir, n)), "worker.md")) {
    if (!existsSync(path)) continue;
    const name = basename(dirname(path));
    const [front, body] = splitFrontMatter(read(path));
    if (front === null) throw new Error(`${path}: no front matter`);
    const skillsDir = join(dirname(path), "skills");
    cfg.workers.set(name, {
      name,
      description: String(front.description ?? "").trim(),
      workerRole: front.workerRole,
      provider: (front.provider || defaults.provider || "claude") as AgentProvider,
      model: front.model || defaults.model,
      effort: front.effort || defaults.effort,
      runner: front.runner || defaults.runner,
      prompt: body.replace(HTML_COMMENT, "").trim(),
      skillsDir,
      skills: loadSkills(skillsDir),
      referencedSkills: Array.isArray(front.skills) ? front.skills.map(String) : [],
      inherits: { provider: !front.provider, model: !front.model, effort: !front.effort, runner: !front.runner },
    });
  }

  const stagesDir = join(root, "stages");
  for (const path of globStar(stagesDir, dirNames(stagesDir), (n) => n.endsWith(".md"))) {
    const id = basename(path).slice(0, -".md".length);
    const [front, body] = splitFrontMatter(read(path));
    cfg.stages.set(id, {
      id,
      body: body.replace(HTML_COMMENT, "").trim(),
      worker: front?.worker,
      runner: front?.runner,
      skills: Array.isArray(front?.skills) ? front.skills.map(String) : [],
    });
  }

  cfg.blueprint = flattenBlueprint(raw.blueprint);

  const agentsDir = join(root, "agents");
  for (const path of globStar(agentsDir, dirNames(agentsDir), (n) => isDir(join(agentsDir, n)), "agent.md")) {
    if (!existsSync(path)) continue;
    const name = basename(dirname(path));
    const [front, body] = splitFrontMatter(read(path));
    if (front === null) throw new Error(`${path}: no front matter`);
    const skillsDir = join(dirname(path), "skills");
    cfg.agents.set(name, {
      name,
      description: String(front.description ?? "").trim(),
      agentType: front.agentType,
      provider: (front.provider || defaults.provider || "claude") as AgentProvider,
      model: front.model || defaults.model,
      effort: front.effort || defaults.effort,
      runner: front.runner || defaults.runner,
      prompt: body.replace(HTML_COMMENT, "").trim(),
      skillsDir,
      skills: loadSkills(skillsDir),
      inherits: { provider: !front.provider, model: !front.model, effort: !front.effort, runner: !front.runner },
    });
  }

  const automationsDir = join(root, "automations");
  for (const path of globStar(automationsDir, dirNames(automationsDir), (n) => isDir(join(automationsDir, n)), "automation.md")) {
    if (!existsSync(path)) continue;
    const [front, body] = splitFrontMatter(read(path));
    if (front === null) throw new Error(`${path}: no front matter`);
    cfg.automations.set(basename(dirname(path)), {
      triggers: front.triggers,
      instruction: body.replace(HTML_COMMENT, "").trim(),
      ...(front.entryStage ? { entryStage: String(front.entryStage) } : {}),
    });
  }

  cfg.stakes = loadStakes(root, coreDir);

  cfg.handlers = coreHandlers();
  if (isDir(join(root, "messages")) || isDir(join(root, "prompts"))) {
    const loaded = loadHandlers(root);
    if (loaded.errors.length > 0) throw new Error(`templates: ${loaded.errors.join("; ")}`);
    for (const [k, v] of loaded.handlers) cfg.handlers.set(k, v);
  }
  cfg.files = definitionFiles(root);

  const runnersDir = join(root, "runners");
  for (const path of globStar(runnersDir, dirNames(runnersDir), (n) => n.endsWith(".yaml"))) {
    cfg.runners.set(basename(path).slice(0, -".yaml".length), loadYaml(read(path)) as Dict);
  }
  cfg.skills = loadSkills(join(root, "skills"));
  const permissions = existsSync(join(root, PERMISSIONS_POLICY)) ? (loadYaml(read(join(root, PERMISSIONS_POLICY))) as Dict | null) : null;
  cfg.sandboxSecrets = [...(permissions?.secrets?.allowed_in_sandbox ?? [])];
  cfg.egressAllow = (loadYaml(read(join(root, EGRESS_POLICY))) as Dict).allow;
  return cfg;
}

export function env(name: string, defaultValue: string | null = null): string {
  const v = process.env[name] ?? defaultValue;
  if (v === null) throw new Error(`environment variable ${name} is not set`);
  return v;
}
