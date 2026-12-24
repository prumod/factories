import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";

import type { RunWorkspace } from "@factory/api";

import { RECORD_ROLE } from "./blueprint.js";
import type { Run } from "./db.js";
import { allowsValue, matcherOf } from "./matcher.js";
import { codepointCompare, defaultDefinitionsDir, findCoreDir, globStar, isDir, isFile, repoRoot } from "./paths.js";
import { ofsWorkerSettings, readOfsDefinition } from "./ofs-definition.js";
import type { OfsDefinition, OfsMarkdown } from "./ofs-definition.js";
import { render } from "./template.js";
import { loadStakes } from "./stakes.js";
import type { Stake } from "./stakes.js";
import { coreHandlers } from "./core-templates.js";
import { neutralizeMentions } from "./mentions.js";
import { HOST_EVENTS } from "./templates.js";
import type { EventData, EventName } from "./templates.js";

export interface GitHubFolder {
  registryPath?: string;
  repo: string;
  path: string;
  sha: string;
}

export type Dict = Record<string, any>;

export const HOME: string = process.env.FACTORY_HOME ?? findCoreDir();
export const DEFINITIONS_DIR: string = defaultDefinitionsDir();
export const DATA_DIR: string = process.env.FACTORY_DATA_DIR ?? "/var/lib/factory";

export const DEFINITION_FILES = [
  "factory.yaml",
  "workers",
  "stages",
  "automations",
  "runners",
  "skills",
  "policies",
  "stakes",
];
const DEFINITION_ROOTS = [...DEFINITION_FILES, "scorers", "benchmarks", "webhooks"];

const globLiteral = (path: string): string => path.replaceAll(/[*?[]/g, "[$&]");

export const CORE_FILES = ["src", "schemas", "defaults", "package.json"];
export const LOCK_FILE = "bun.lock";
export const EGRESS_POLICY = "policies/egress.yaml";
export const REDACTION_POLICY = "policies/redaction.yaml";
export const PERMISSIONS_POLICY = "policies/agent-permissions.yaml";

export const TRIGGER = ["github", "issue_assigned"] as const;

export const FRONT_MATTER = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/;
const HTML_COMMENT = /<!--[\s\S]*?-->\n?/g;

const WAIT_DEFAULT_MINUTES: Readonly<Record<string, number>> = {
  AWAIT_ANSWER: 7 * 24 * 60,
  AWAIT_GATE: 7 * 24 * 60,
};

export function loadYaml(text: string): unknown {
  return parseYaml(text, { uniqueKeys: false });
}

export function splitFrontMatter(text: string): [Dict | null, string] {
  const m = FRONT_MATTER.exec(text);
  if (!m) return [null, text];
  return [loadYaml(m[1]!) as Dict | null, m[2]!];
}

function walk(dir: string, out: Array<string>): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
}

export function definitionFiles(definitionDir: string): Array<string> {
  const out: Array<string> = [];
  for (const top of DEFINITION_FILES) {
    const path = join(definitionDir, top);
    if (!existsSync(path)) continue;
    if (isFile(path)) out.push(top);
    else {
      const files: Array<string> = [];
      walk(path, files);
      out.push(...files.map((f) => relative(definitionDir, f).split(sep).join("/")).sort(codepointCompare));
    }
  }
  return out;
}

function computeVersion(definitionDir: string, coreDir: string, extraFiles: Array<string> = []): string {
  const h = createHash("sha256");
  const parts: Array<[string, string]> = [
    ...DEFINITION_FILES.map((t): [string, string] => [definitionDir, t]),
    ...extraFiles.map((t): [string, string] => [definitionDir, t]),
    ...CORE_FILES.map((t): [string, string] => [coreDir, t]),
    [repoRoot(coreDir), LOCK_FILE],
  ];
  for (const [root, top] of parts) {
    const path = join(root, top);
    if (!existsSync(path)) continue;
    let files: Array<string>;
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

export type Harness = "claude" | "agy";

export interface Trigger {
  name: string;
  filter: Dict;
  instruction: string;
}

interface NetworkPolicy {
  allowedHosts?: Array<string>;
  deniedHosts?: Array<string>;
}

export interface Worker {
  name: string;
  description: string;
  workerRole: string;
  provider: Harness;
  model: string;
  effort?: string;
  runner: string;
  networkPolicy?: NetworkPolicy | null;
  prompt: string;
  skillsDir: string;
  skills: Array<SkillInfo>;
  referencedSkills: Array<string>;
  inherits: { provider: boolean; model: boolean; effort: boolean; runner: boolean };
}

export interface BlueprintRoute {
  to: string;
  when: string;
}

export interface StageGate {
  name: string;
  when?: string;
  prompt: string;
  outputs: string;
}

export interface FlatStage {
  id: string;
  label: string;
  parent: string | null;
  worker?: string;
  runner?: string;
  prompt?: string;
  description?: string;
  inputs?: string;
  outputs?: string;
  skills: Array<string>;
  goalRounds: boolean;
  reworkLimit: number | null;
  unconditionalTransition?: boolean;
  comment?: string;
  scopeStart?: { routes: Array<BlueprintRoute>; unconditional: boolean };
  gates?: Array<StageGate>;
  routes: Array<BlueprintRoute>;
}

export interface RiskReview {
  method: "pr-risk" | "merge-risk";
  provider: Harness;
  model: string;
  checks: Array<string>;
}

export type MergeRequirement = { ci: "pass" } | { verdict: "pass" } | { approvals: number };

export interface Blueprint {
  mergeActions?: ReadonlyMap<string, ReadonlyArray<MergeRequirement>>;
  worker: string;
  entry: string;
  startTransitions?: Array<BlueprintRoute>;
  stages: Map<string, FlatStage>;
  order: Array<string>;
}

export type GitHubEvent = "issue_assigned" | "issue_labeled" | "issue_comment" | "pr_comment";

const GITHUB_EVENT_KINDS: Readonly<Record<string, GitHubEvent>> = {
  issue_commented: "issue_comment",
  pull_request_commented: "pr_comment",
};

export interface GitHubExclusions {
  assignees: Array<string>;
  labels: Array<string>;
  authors: Array<string>;
}

export interface GitHubTrigger {
  name: string;
  event: GitHubEvent;
  assignees: Array<string>;
  labels: Array<string>;
  authors: Array<string>;
  exclude: GitHubExclusions;
  skipBots: "all" | "none";
}

export interface ScheduleTrigger {
  name: string;
  cron: string;
  timezone: string;
}

export interface Automation {
  triggers: Array<Dict>;
  instruction: string;
  entryStage?: string;
}

export interface SandboxSpec {
  image: string;
  cpu: string;
  memory: string;
  setup: Array<string>;
  workspaceTools: boolean;
  egress: Array<string>;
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

function toInt(v: unknown): number {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) return Number.parseInt(v, 10);
  throw new Error(`invalid integer: ${String(v)}`);
}

function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && typeof v === "object") return Object.keys(v).length > 0;
  return Boolean(v);
}

function req(raw: Dict, key: string): any {
  if (!Object.hasOwn(raw, key)) throw new Error(`factory.yaml lacks ${key}`);
  return raw[key];
}

export interface SchedulerSettings {
  learning_steps_minutes: Array<number>;
  graduating_interval_days: number;
  easy_interval_days: number;
  starting_ease_percent: number;
  easy_bonus_percent: number;
  hard_interval_percent: number;
  interval_modifier_percent: number;
  relearning_steps_minutes: Array<number>;
  new_interval_percent: number;
  minimum_interval_days: number;
  stuck_threshold_lapses: number;
  max_gap_days: number;
}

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

export interface WorkerDefaults {
  model: string;
  runner: string;
  provider: Harness;
  effort?: string;
}

const RECORD_ROLE_WORKER_ROLES: Readonly<Record<string, ReadonlyArray<string>>> = {
  triage: ["foreman", "triage"],
  planner: ["spec"],
  coder: ["implement"],
  verifier: ["verify"],
  worker: ["custom", "review"],
};

export class Config {
  workers = new Map<string, Worker>();
  blueprint: Blueprint | null = null;
  automations = new Map<string, Automation>();
  scorers = new Map<string, OfsMarkdown>();
  notRunningYet: ReadonlyMap<string, string> = new Map();
  stakes = new Map<string, Stake>();
  runners = new Map<string, Dict>();
  handlers = coreHandlers();
  egressAllow: Array<string> = [];
  skills: Array<SkillInfo> = [];
  files: Array<string> = [];
  sandboxSecrets: Array<string> = [];
  environment: string | null = null;

  constructor(
    readonly raw: Dict,
    readonly definitionDir: string,
    readonly coreDir: string = HOME,
    readonly version: string = "",
    readonly githubFolder: GitHubFolder | null = null,
  ) {}

  get name(): string {
    return req(this.raw, "name");
  }

  get description(): string {
    return String(req(this.raw, "description")).trim();
  }

  issueTriggers(): Array<Trigger> {
    const out: Array<Trigger> = [];
    const names = [...this.automations.keys()].sort(codepointCompare);
    for (const name of names) {
      const a = this.automations.get(name)!;
      for (const t of a.triggers) {
        if (t.provider === TRIGGER[0] && t.event === TRIGGER[1]) {
          const env = this.environment;
          const filter =
            env === null
              ? t.filter
              : { ...t.filter, labels: (t.filter.labels ?? []).map((l: string) => `${l}@${env}`) };
          out.push({ name, filter, instruction: a.instruction });
          break;
        }
      }
    }
    if (out.length === 0) throw new Error("no automation has a github issue_assigned trigger");
    return out;
  }

  githubTriggers(): Array<GitHubTrigger> {
    const env = this.environment;
    const withEnvironment = (labels: ReadonlyArray<string>) =>
      env === null ? [...labels] : labels.map((l) => `${l}@${env}`);
    return [...this.automations.keys()].sort(codepointCompare).flatMap((name) =>
      this.automations
        .get(name)!
        .triggers.filter(
          (t) =>
            t.provider === "github" &&
            allowsValue(matcherOf(t.filter?.repos, { ignoreCase: true }), this.targetRepo, { ignoreCase: true }),
        )
        .map((t) => this.githubTrigger(name, t, withEnvironment)),
    );
  }

  private githubTrigger(
    name: string,
    t: Dict,
    withEnvironment: (labels: ReadonlyArray<string>) => Array<string>,
  ): GitHubTrigger {
    const [assignees, labels, authors] = ["assignees", "labels", "authors"].map((key) =>
      matcherOf(t.filter?.[key], { ignoreCase: key !== "labels" }),
    );
    return {
      name,
      event: GITHUB_EVENT_KINDS[t.event as string] ?? (t.event as GitHubEvent),
      assignees: [...assignees!.in],
      labels: withEnvironment(labels!.in),
      authors: [...authors!.in],
      exclude: {
        assignees: [...assignees!.notIn],
        labels: withEnvironment(labels!.notIn),
        authors: [...authors!.notIn],
      },
      skipBots: t.filter?.skip_bots === "none" ? "none" : "all",
    };
  }

  scheduleTriggers(): Array<ScheduleTrigger> {
    const out: Array<ScheduleTrigger> = [];
    for (const name of [...this.automations.keys()].sort(codepointCompare)) {
      for (const t of this.automations.get(name)!.triggers) {
        if (t.provider === "schedule") out.push({ name, cron: String(t.cron), timezone: String(t.timezone ?? "UTC") });
      }
    }
    return out;
  }

  routingLabels(automation: string | null): Array<string> {
    return [
      ...new Set(
        this.githubTriggers()
          .filter((t) => t.name === automation)
          .flatMap((t) => t.labels),
      ),
    ];
  }

  emit<N extends EventName>(event: N, run: Run, data: EventData[N]): string {
    const handler = this.handlers.get(event);
    if (handler === undefined) throw new Error(`no handler for event "${event}"`);
    const text = render(() => handler({ run, factory: this, ...data }));
    return HOST_EVENTS.has(event) ? neutralizeMentions(text) : text;
  }

  get workerDefaults(): WorkerDefaults {
    const defaults = this.raw.workerDefaults;
    if (!defaults) throw new Error("factory.yaml lacks workerDefaults");
    const runner = this.runners.keys().next().value;
    if (runner === undefined) throw new Error("this runtime requires a Linux runner with a dockerImage");
    return ofsWorkerSettings(defaults, runner);
  }

  get defaultModel(): string {
    return this.workerDefaults.model;
  }

  get scorerDefaults(): Pick<WorkerDefaults, "model" | "runner"> {
    return {
      model: this.raw.scorerDefaults?.model ?? "",
      runner: this.raw.scorerDefaults?.runner ?? this.defaultRunner,
    };
  }

  issueTrigger(automation: string): Trigger {
    const t = this.issueTriggers().find((x) => x.name === automation);
    if (!t) throw new Error(`no issue_assigned trigger in automation ${automation}`);
    return t;
  }

  get targetRepo(): string {
    const r = req(this.raw, "repositories")[0];
    return `${r.owner}/${r.name}`;
  }

  private currentName: string | null = null;

  get currentTargetRepo(): string {
    return this.currentName ?? this.targetRepo;
  }

  setCurrentTargetRepo(name: string): void {
    this.currentName = name;
  }

  get baseBranch(): string {
    return req(this.raw, "base_branch");
  }

  get newRunWorkspace(): RunWorkspace {
    return this.raw.runs?.new?.workspace ?? "new-worktree";
  }

  get protectedPaths(): Array<string> {
    const workflows = this.blueprint?.mergeActions?.size ? [".github/workflows/**", ".github/CODEOWNERS"] : [];
    return [...new Set([...req(this.raw, "protected_paths"), ...this.ownDefinitionPaths(), ...workflows])];
  }

  private ownDefinitionPaths(): Array<string> {
    const folder = this.githubFolder;
    const sameRepo = (name: string) => folder?.repo.toLowerCase() === name.toLowerCase();
    if (folder === null || ![this.targetRepo, this.currentTargetRepo].some(sameRepo)) return [];
    const path = globLiteral(folder.registryPath || folder.path);
    if (path !== "") return [path, `${path}/**`];
    return [
      ...DEFINITION_ROOTS.flatMap((top) => [globLiteral(top), `${globLiteral(top)}/**`]),
      ...this.files.map(globLiteral),
    ];
  }

  get testCommand(): string | null {
    return this.raw.test_command ?? null;
  }

  get scheduler(): SchedulerSettings {
    return { ...structuredClone(SCHEDULER_DEFAULTS), ...(this.raw.scheduler ?? {}) };
  }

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
    const unlisted = Object.hasOwn(WAIT_DEFAULT_MINUTES, state) ? WAIT_DEFAULT_MINUTES[state]! : 60;
    return toInt(Object.hasOwn(t, state) ? t[state] : unlisted) * 60;
  }

  get sandboxUser(): [number, number] {
    const u = req(this.raw, "sandbox_user");
    return [toInt(u.uid), toInt(u.gid)];
  }

  get notifyEvents(): Array<string> {
    return req(req(this.raw, "notify"), "events");
  }

  get incidents(): { repository: string; labels: Array<string> } | null {
    const incidents = this.raw.incidents as Dict | undefined;
    if (typeof incidents?.repository !== "string") return null;
    const labels: Array<string> = incidents.labels ?? [];
    const env = this.environment;
    return { repository: incidents.repository, labels: env === null ? labels : labels.map((l) => `${l}@${env}`) };
  }

  get notifyAdapter(): string {
    return String(req(req(this.raw, "notify"), "adapter"));
  }

  get gitAuthor(): { name: string; email: string } {
    const a = req(this.raw, "git_author");
    return { name: String(a.name), email: String(a.email) };
  }

  get timeoutsMinutes(): Record<string, number> {
    return Object.fromEntries(
      Object.entries(req(this.raw, "timeouts_minutes") as Dict).map(([state, minutes]) => [state, toInt(minutes)]),
    );
  }

  get mergeVersion(): string {
    return this.version.split("@")[0]!;
  }

  get riskReview(): RiskReview | undefined {
    return this.raw.merge?.review;
  }

  get mergeEnabled(): boolean {
    return this.environment === "staging" && this.raw.merge?.enabled === true && this.githubFolder !== null;
  }

  get waitForChecks(): boolean {
    return truthy(this.raw.wait_for_ci_checks ?? true);
  }

  workerForRole(role: string): Worker | null {
    if ((role === RECORD_ROLE.transition || role === RECORD_ROLE.followup) && this.blueprint) {
      return this.workers.get(this.blueprint.worker) ?? null;
    }
    const roles = RECORD_ROLE_WORKER_ROLES[role];
    if (roles === undefined) return null;
    const found = [...this.workers.values()].filter((w) => roles.includes(w.workerRole));
    return found.length === 1 ? found[0]! : null;
  }

  entryStage(automation: string | null): string {
    const bp = this.blueprint;
    if (bp === null) throw new Error("factory.yaml declares no blueprint stages");
    const named = automation === null ? undefined : this.automations.get(automation)?.entryStage;
    const entry = named ?? bp.entry;
    if (!bp.stages.has(entry)) throw new Error(`entry stage ${entry} is not a leaf stage of the blueprint`);
    return entry;
  }

  startTransitions(automation: string | null): ReadonlyArray<BlueprintRoute> | undefined {
    if (automation !== null && this.automations.get(automation)?.entryStage !== undefined) return undefined;
    return this.blueprint?.startTransitions;
  }

  runner(name: string, workerName: string | null = null): SandboxSpec {
    const r = this.runners.get(name);
    if (r === undefined) throw new Error(`no runner ${name}`);
    const shape = r.instanceShape ?? { vcpus: 2, memoryGb: 4 };
    return {
      image: r.platform.linux.dockerImage,
      cpu: String(shape.vcpus),
      memory: `${shape.memoryGb}Gi`,
      workspaceTools: r["x-workspace-tools"] === true,
      setup: (r.setupCommands ?? []).filter((line: string | null) => line !== null),
      egress: this.ofsEgress(workerName),
    };
  }

  private ofsEgress(workerName: string | null): Array<string> {
    const workerPolicy = workerName === null ? undefined : this.workers.get(workerName)?.networkPolicy;
    const policy: NetworkPolicy | null | undefined = workerPolicy ?? this.raw.networkPolicy;
    const host = (name: string) => name.toLowerCase();
    const allowed = new Set([...this.egressAllow, ...(policy?.allowedHosts ?? [])].map(host));
    const denied = new Set((policy?.deniedHosts ?? []).map(host));
    return [...allowed].filter((host) => !denied.has(host));
  }

  get defaultRunner(): string {
    return this.workerDefaults.runner;
  }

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

  policyPath(name: string): string {
    const path = this.definitionPath(name);
    return name === EGRESS_POLICY || !isFile(path) ? join(this.coreDir, "defaults", name) : path;
  }

  get redactionPolicyPath(): string {
    return this.policyPath(REDACTION_POLICY);
  }

  definitionPath(rel: string): string {
    return join(this.definitionDir, rel);
  }
}

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function loadSkills(dir: string): Array<SkillInfo> {
  const out: Array<SkillInfo> = [];
  for (const name of dirNames(dir).sort(codepointCompare)) {
    const file = join(dir, name, "SKILL.md");
    if (!existsSync(file)) continue;
    const [front] = splitFrontMatter(read(file));
    out.push({ name, description: String(front?.description ?? "").trim() });
  }
  return out;
}

function dirNames(base: string): Array<string> {
  return isDir(base) ? readdirSync(base) : [];
}

export class NoDefinitionsError extends Error {
  override name = "NoDefinitionsError";
}

export function definitionDirs(dir: string = DEFINITIONS_DIR): Array<string> {
  if (isFile(join(dir, "factory.yaml"))) return [dir];
  return globStar(dir, dirNames(dir), (n) => isFile(join(dir, n, "factory.yaml")));
}

export function loadAll(dir: string = DEFINITIONS_DIR, coreDir: string = HOME): Array<Config> {
  return loadFolders([{ dir, githubFolder: null }], coreDir);
}

function factoryFolder(dir: string, d: string, githubFolder: GitHubFolder | null): GitHubFolder | null {
  const rel = relative(dir, d).split(sep).join("/");
  if (githubFolder === null || rel === "") return githubFolder;
  return {
    ...githubFolder,
    registryPath: githubFolder.path,
    path: [...githubFolder.path.split("/"), rel].filter((s) => s !== "").join("/"),
  };
}

export function loadFolders(
  folders: ReadonlyArray<{ dir: string; githubFolder: GitHubFolder | null }>,
  coreDir: string = HOME,
): Array<Config> {
  const cfgs = folders.flatMap(({ dir, githubFolder }) => {
    const dirs = definitionDirs(dir);
    if (dirs.length === 0)
      throw new NoDefinitionsError(`no factory definition (factory.yaml in it, or in a subdirectory) in ${dir}`);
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

function loadOfsStages(cfg: Config, ofs: OfsDefinition): void {
  cfg.blueprint = ofs.blueprint;
  cfg.runners = ofs.runners;
  cfg.scorers = ofs.scorers;
  cfg.notRunningYet = ofs.notRunningYet;
  cfg.automations = ofs.automations;
  const defaultRunner = cfg.defaultRunner;
  for (const [name, { path, front, body }] of ofs.workers) {
    const skillsDir = join(dirname(path), "skills");
    cfg.workers.set(name, {
      name,
      description: String(front.description ?? "").trim(),
      workerRole: front.workerRole ?? "custom",
      ...ofsWorkerSettings(ofs.raw.workerDefaults, defaultRunner, front),
      networkPolicy: front.networkPolicy,
      prompt: body.replaceAll(HTML_COMMENT, "").trim(),
      skillsDir,
      skills: loadSkills(skillsDir),
      referencedSkills: front.skills ?? [],
      inherits: {
        provider: (front.model ?? null) === null && (front.harness?.type ?? null) === null,
        model: (front.model ?? null) === null && (front.harness?.model ?? null) === null,
        effort: (front.model ?? null) === null && !Object.hasOwn(front.harness ?? {}, "reasoningLevel"),
        runner: (front.runner ?? null) === null,
      },
    });
  }
}

export function load(root: string, coreDir: string = HOME, githubFolder: GitHubFolder | null = null): Config {
  const path = join(root, "factory.yaml");
  const text = read(path);
  const ofs = readOfsDefinition(root, coreDir, text);
  const raw = {
    ...(loadYaml(read(join(coreDir, "defaults", "ofs-settings.yaml"))) as Dict),
    ...ofs.raw,
    description: ofs.raw.description ?? "",
  };
  const included = definitionFiles(root);
  const extraFiles = [...ofs.promptFiles, ...ofs.notRunningYet.keys()]
    .filter((file) => !included.includes(file))
    .sort(codepointCompare);
  const version = computeVersion(root, coreDir, [...new Set(extraFiles)]);
  const cfg = new Config(
    raw,
    root,
    coreDir,
    githubFolder === null ? version : `${version}@${githubFolder.sha.slice(0, 12)}`,
    githubFolder,
  );
  cfg.environment = process.env.FACTORY_ENVIRONMENT || null;
  loadOfsStages(cfg, ofs);

  cfg.stakes = loadStakes(root, coreDir);

  cfg.files = [...included, ...new Set(extraFiles)];

  cfg.skills = loadSkills(join(root, "skills"));
  const permissions = existsSync(join(root, PERMISSIONS_POLICY))
    ? (loadYaml(read(join(root, PERMISSIONS_POLICY))) as Dict | null)
    : null;
  cfg.sandboxSecrets = [...(permissions?.secrets?.allowed_in_sandbox ?? [])];
  cfg.egressAllow = (loadYaml(read(cfg.policyPath(EGRESS_POLICY))) as Dict).allow;
  return cfg;
}

export function env(name: string, defaultValue: string | null = null): string {
  const v = process.env[name] ?? defaultValue;
  if (v === null) throw new Error(`environment variable ${name} is not set`);
  return v;
}
