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

import type { RunWorkspace } from "@factory/api";

import { approvalRoutesOf, RECORD_ROLE, reworkLimitOf, stageNodes } from "./blueprint.js";
import type { ApprovalRoutes } from "./blueprint.js";
import type { Run } from "./db.js";
import { allowsValue, matcherOf } from "./matcher.js";
import { codepointCompare, defaultDefinitionsDir, findCoreDir, globStar, isDir, isFile, repoRoot } from "./paths.js";
import { ofsWorkerSettings, readOfsDefinition } from "./ofs-definition.js";
import type { OfsDefinition, OfsMarkdown } from "./ofs-definition.js";
import { render } from "./template.js";
import { loadStakes } from "./stakes.js";
import type { Stake } from "./stakes.js";
import { coreHandlers } from "./core-templates.js";
import type { EventData, RunEvent } from "./templates.js";

/** A folder of a GitHub repo at one commit: where a fetched definition came from. `path` is the folder in the repo, "" for the root. */
export interface GitHubFolder {
  repo: string;
  path: string;
  sha: string;
}

export type Dict = Record<string, any>;

// The core (this code and schemas/: apps/backend in the repo) lives in FACTORY_HOME. The factory
// definitions (each a directory with factory.yaml, workers/, stages/, automations/, runners/, skills/, policies/)
// live in FACTORY_DEFINITIONS_DIR, by default definitions/ in the repo root.
// One process runs one engine per definition.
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
// The TypeScript core (dist/ is built from src/) and what it runs on: the schemas, defaults and dependencies,
// locked in the repo root's bun.lock (LOCK_FILE).
export const CORE_FILES = ["src", "schemas", "defaults", "package.json"];
export const LOCK_FILE = "bun.lock";
export const EGRESS_POLICY = "policies/egress.yaml";
export const REDACTION_POLICY = "policies/redaction.yaml";
export const PERMISSIONS_POLICY = "policies/agent-permissions.yaml";

export const TRIGGER = ["github", "issue_assigned"] as const;

export const FRONT_MATTER = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/;
const HTML_COMMENT = /<!--[\s\S]*?-->\n?/g;

/** Minutes a fixed wait for a person may last when timeouts_minutes does not list its state (spec #178: 7 days). */
const WAIT_DEFAULT_MINUTES: Readonly<Record<string, number>> = {
  AWAIT_APPROVAL: 7 * 24 * 60,
  AWAIT_ANSWER: 7 * 24 * 60,
  AWAIT_GATE: 7 * 24 * 60,
};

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

function walk(dir: string, out: Array<string>): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
}

/** The definition's files, as the version hashes them: factory.yaml and everything under the definition's directories. Paths are relative, with `/`, in code point order. */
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

/** Content hash of the definition and the core code: the factory_version of a run. */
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

/** workers/<name>/worker.md: who does a stage's work. Its settings default to `workerDefaults` in factory.yaml. */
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
  label?: string;
}

export interface StageGate {
  name: string;
  when?: string;
  prompt: string;
  outputs: string;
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
  description?: string;
  inputs?: string;
  outputs?: string;
  skills: Array<string>;
  goalRounds: boolean;
  /** The Stage's own rework limit (factory.schema.json, stage); null when it sets none. */
  reworkLimit: number | null;
  unconditionalTransition?: boolean;
  /** 0.1: the name of the result output the core posts on the issue once per visit (our addition to the spec). */
  comment?: string;
  scopeStart?: { routes: Array<BlueprintRoute>; unconditional: boolean };
  gates?: Array<StageGate>;
  routes: Array<BlueprintRoute>;
}

export interface Blueprint {
  format?: "0.1";
  worker?: string;
  entry: string;
  startTransitions?: Array<BlueprintRoute>;
  stages: Map<string, FlatStage>;
  order: Array<string>;
  approvals: ApprovalRoutes;
}

export interface StagePrompt {
  id: string;
  body: string;
  worker?: string;
  runner?: string;
  skills: Array<string>;
}

export type GitHubEvent = "issue_assigned" | "issue_labeled" | "issue_comment" | "pr_comment";

/** The kind of a 0.1 definition's GitHub event, which Warp spells `issue_commented` and `pull_request_commented`. */
const GITHUB_EVENT_KINDS: Readonly<Record<string, GitHubEvent>> = {
  issue_commented: "issue_comment",
  pull_request_commented: "pr_comment",
};

/** The values a github trigger's filters exclude (`not_in`): each list is empty when the filter excludes nothing. */
export interface GitHubExclusions {
  assignees: Array<string>;
  labels: Array<string>;
  authors: Array<string>;
}

/** One github trigger of an automation, its filters resolved: each list is empty when the filter is absent. */
export interface GitHubTrigger {
  /** The automation's name. */
  name: string;
  event: GitHubEvent;
  assignees: Array<string>;
  labels: Array<string>;
  authors: Array<string>;
  exclude: GitHubExclusions;
  /** A 0.1 trigger: logins compare without case, absent filters are wildcards, and only declared filters apply. */
  ofs: boolean;
}

/** One schedule trigger of an automation: a five-field cron in an IANA timezone (UTC unless the trigger names one). */
export interface ScheduleTrigger {
  /** The automation's name. */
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

/** Python's int(): numbers truncate, integer strings parse, anything else throws. */
function toInt(v: unknown): number {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) return Number.parseInt(v, 10);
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

/** `workerDefaults` in factory.yaml, every setting resolved. */
export interface WorkerDefaults {
  model: string;
  runner: string;
  provider: Harness;
  effort?: string;
}

/** The workerRoles each run-record role stands for (what a step's `role` column holds). */
const RECORD_ROLE_WORKER_ROLES: Readonly<Record<string, ReadonlyArray<string>>> = {
  triage: ["FOREMAN", "TRIAGE", "foreman", "triage"],
  planner: ["SPEC", "spec"],
  coder: ["IMPLEMENT", "implement"],
  verifier: ["REVIEW", "verify"],
  grader: ["GRADER"],
  worker: ["CUSTOM", "custom", "review"],
};

export class Config {
  /** workers/<name>/worker.md, by name */
  workers = new Map<string, Worker>();
  /** stages/<id>.md, by stage ID */
  stages = new Map<string, StagePrompt>();
  /** The blueprint graph: its leaf stages by dot-path ID, and the entry stage. Null when factory.yaml declares no stages. */
  blueprint: Blueprint | null = null;
  /** by name */
  automations = new Map<string, Automation>();
  /** OFS scorer declarations with effective defaults, by directory slug. */
  scorers = new Map<string, OfsMarkdown>();
  /** Files of spec features that load but do not run yet (scorers, benchmarks, webhooks, integrations): path to feature name. Empty for v1alpha2. */
  notRunningYet: ReadonlyMap<string, string> = new Map();
  /** stakes/<name>.md, by name */
  stakes = new Map<string, Stake>();
  /** by name */
  runners = new Map<string, Dict>();
  /** event -> handler (pre-populated with core-owned .tsx templates) */
  handlers = coreHandlers();
  egressAllow: Array<string> = [];
  /** skills/<name>: every worker has them */
  skills: Array<SkillInfo> = [];
  /** The files of the loaded definition (definitionFiles), relative to its directory. */
  files: Array<string> = [];
  /** Names of the environment variables that may enter a sandbox (policies/agent-permissions.yaml). */
  sandboxSecrets: Array<string> = [];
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

  /**
   * Every github trigger of every automation that applies to the target repository, ordered by automation name and then
   * by declaration: an issue goes to the first one it matches. `labels` carry the deployment's environment suffix.
   */
  githubTriggers(): Array<GitHubTrigger> {
    const env = this.environment;
    const ofs = this.raw.schemaVersion === "0.1";
    const withEnvironment = (labels: ReadonlyArray<string>) =>
      env === null ? [...labels] : labels.map((l) => `${l}@${env}`);
    const forTarget = (t: Dict): boolean =>
      ofs
        ? allowsValue(matcherOf(t.filter?.repos, { ignoreCase: true }), this.targetRepo, { ignoreCase: true })
        : (t.filter?.repos ?? []).includes(this.targetRepo);
    return [...this.automations.keys()].sort(codepointCompare).flatMap((name) =>
      this.automations
        .get(name)!
        .triggers.filter((t) => t.provider === "github" && forTarget(t))
        .map((t) => (ofs ? this.ofsTrigger(name, t, withEnvironment) : this.legacyTrigger(name, t, withEnvironment))),
    );
  }

  /** A v1alpha2 github trigger as main reads it: its lists as written, with no matcher parsing and no exclusions. */
  private legacyTrigger(
    name: string,
    t: Dict,
    withEnvironment: (labels: ReadonlyArray<string>) => Array<string>,
  ): GitHubTrigger {
    return {
      name,
      event: t.event as GitHubEvent,
      assignees: [...(t.filter.assignees ?? [])],
      labels: withEnvironment(t.filter.labels ?? []),
      authors: [...(t.filter.authors ?? [])],
      exclude: { assignees: [], labels: [], authors: [] },
      ofs: false,
    };
  }

  /** A 0.1 github trigger: filters parsed as matchers (`in` and `not_in`), logins folded to lower case. */
  private ofsTrigger(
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
      ofs: true,
    };
  }

  /** Every schedule trigger of every automation, ordered by automation name and then by declaration. */
  scheduleTriggers(): Array<ScheduleTrigger> {
    const out: Array<ScheduleTrigger> = [];
    for (const name of [...this.automations.keys()].sort(codepointCompare)) {
      for (const t of this.automations.get(name)!.triggers) {
        if (t.provider === "schedule") out.push({ name, cron: String(t.cron), timezone: String(t.timezone ?? "UTC") });
      }
    }
    return out;
  }

  /** The labels the automation's github triggers route by: a PR it opens carries those the ticket has. Empty for a schedule. */
  routingLabels(automation: string): Array<string> {
    return [
      ...new Set(
        this.githubTriggers()
          .filter((t) => t.name === automation)
          .flatMap((t) => t.labels),
      ),
    ];
  }

  /** Emit `event` for `run` with its data; returns the text its handler renders. */
  emit<N extends RunEvent>(event: N, run: Run, data: EventData[N]): string {
    const handler = this.handlers.get(event);
    if (handler === undefined) throw new Error(`no handler for event "${event}"`);
    return render(() => handler({ run, factory: this, ...data }));
  }

  /** The dashboard chat model's system prompt for a chat over `factories`: the chat-prompt event, which belongs to no run. */
  chatPrompt(factories: ReadonlyArray<Config>): string {
    const handler = this.handlers.get("chat-prompt");
    if (handler === undefined) throw new Error(`no handler for event "chat-prompt"`);
    return render(() => handler({ factory: this, factories }));
  }

  /** `workerDefaults` in factory.yaml: what a worker (or a stage with none) takes where it sets nothing itself. */
  get workerDefaults(): WorkerDefaults {
    const defaults = this.raw.workerDefaults;
    if (!defaults) throw new Error("factory.yaml lacks workerDefaults");
    if (this.raw.schemaVersion === "0.1") {
      const runner = this.runners.keys().next().value;
      if (runner === undefined) throw new Error("this runtime requires a Linux runner with a dockerImage");
      return ofsWorkerSettings(defaults, runner);
    }
    return {
      model: req(defaults, "model"),
      runner: req(defaults, "runner"),
      provider: (defaults.provider || "claude") as Harness,
      ...(defaults.effort ? { effort: String(defaults.effort) } : {}),
    };
  }

  /** The model workers run on unless their worker.md names another: workerDefaults.model. */
  get defaultModel(): string {
    return this.workerDefaults.model;
  }

  /** The OFS Stake judge's model and runner. An empty model lets Claude Code choose its default. */
  get scorerDefaults(): Pick<WorkerDefaults, "model" | "runner"> | null {
    if (this.raw.schemaVersion !== "0.1") return null;
    return {
      model: this.raw.scorerDefaults?.model ?? "",
      runner: this.raw.scorerDefaults?.runner ?? this.defaultRunner,
    };
  }

  /** The issue_assigned trigger of one automation: its filter, and its instruction for the foreman. */
  issueTrigger(automation: string): Trigger {
    const t = this.issueTriggers().find((x) => x.name === automation);
    if (!t) throw new Error(`no issue_assigned trigger in automation ${automation}`);
    return t;
  }

  /** The repository the factory works on, as factory.yaml names it: the first in repositories. */
  get targetRepo(): string {
    const r = req(this.raw, "repositories")[0];
    return `${r.owner}/${r.name}`;
  }

  /** What GitHub calls the target repository now, set by the engine; null before its first read. */
  private currentName: string | null = null;

  /** The name to read, clone and push the target repository under: GitHub's current name for it, else `targetRepo`. */
  get currentTargetRepo(): string {
    return this.currentName ?? this.targetRepo;
  }

  setCurrentTargetRepo(name: string): void {
    this.currentName = name;
  }

  get baseBranch(): string {
    return req(this.raw, "base_branch");
  }

  /** Where a new run starts when the person starting it does not say: runs.new.workspace, `new-worktree` when unset. */
  get newRunWorkspace(): RunWorkspace {
    return this.raw.runs?.new?.workspace ?? "new-worktree";
  }

  get protectedPaths(): Array<string> {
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

  /**
   * Seconds a step or a fixed wait may stay in `state`, from timeouts_minutes. A state not listed gets 60 minutes, except the
   * waits for a person (AWAIT_APPROVAL, AWAIT_ANSWER), which get 7 days (spec #178).
   */
  timeoutS(state: string): number {
    const t = req(this.raw, "timeouts_minutes");
    const unlisted = Object.hasOwn(WAIT_DEFAULT_MINUTES, state) ? WAIT_DEFAULT_MINUTES[state]! : 60;
    return toInt(Object.hasOwn(t, state) ? t[state] : unlisted) * 60;
  }

  /**
   * Seconds a run may wait at the gate Stage `gate` for a person, from gate_timeouts_minutes under the Stage's ID. A gate with
   * no entry has no limit: a person decides when they decide. Unlike a step, a wait is not capped by the default 60 minutes.
   */
  gateTimeoutS(gate: string): number | null {
    const t = (this.raw.gate_timeouts_minutes ?? {}) as Dict;
    return Object.hasOwn(t, gate) ? toInt(t[gate]) * 60 : null;
  }

  get sandboxUser(): [number, number] {
    const u = req(this.raw, "sandbox_user");
    return [toInt(u.uid), toInt(u.gid)];
  }

  get planApprovalRisks(): Array<string> {
    const p = this.raw.plan_approval;
    return (truthy(p) ? p : {}).required_for_risk ?? [];
  }

  get notifyEvents(): Array<string> {
    return req(req(this.raw, "notify"), "events");
  }

  get notifyAdapter(): string {
    return String(req(req(this.raw, "notify"), "adapter"));
  }

  get gitAuthor(): { name: string; email: string } {
    const a = req(this.raw, "git_author");
    return { name: String(a.name), email: String(a.email) };
  }

  /** Minutes a step may stay in a state, by state; a state not listed gets its default (timeoutS). */
  get timeoutsMinutes(): Record<string, number> {
    return Object.fromEntries(
      Object.entries(req(this.raw, "timeouts_minutes") as Dict).map(([state, minutes]) => [state, toInt(minutes)]),
    );
  }

  /** Minutes a gate may wait for a person, by gate Stage ID; a gate not listed has no limit (gateTimeoutS). */
  get gateTimeoutsMinutes(): Record<string, number> {
    return Object.fromEntries(
      Object.entries((this.raw.gate_timeouts_minutes ?? {}) as Dict).map(([gate, minutes]) => [gate, toInt(minutes)]),
    );
  }

  get waitForChecks(): boolean {
    return truthy(this.raw.wait_for_ci_checks ?? true);
  }

  /** True when this definition supplies the dashboard chat's model and system prompt. */
  get chat(): boolean {
    return this.raw.chat === true;
  }

  /**
   * The one worker whose workerRole belongs to a run record's role (`triage`, `planner`, `coder`, `verifier`, `grader`,
   * `worker`), or null when no worker or several have it: a step names its worker only when the definition makes it unambiguous.
   */
  workerForRole(role: string): Worker | null {
    if ((role === RECORD_ROLE.transition || role === RECORD_ROLE.followup) && this.blueprint?.format === "0.1") {
      return this.workers.get(this.blueprint.worker!) ?? null;
    }
    const roles = RECORD_ROLE_WORKER_ROLES[role];
    if (roles === undefined) return null;
    const found = [...this.workers.values()].filter((w) => roles.includes(w.workerRole));
    return found.length === 1 ? found[0]! : null;
  }

  /** The stage a run starts at: its automation's `entryStage`, else the blueprint's `entry`. */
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

  /** The OpenSandbox spec for a Runner using the assigned Worker's policy when present. */
  runner(name: string, workerName: string | null = null): SandboxSpec {
    const ofs = this.raw.schemaVersion === "0.1";
    const r = this.runners.get(name);
    if (r === undefined) throw new Error(`no runner ${name}`);
    const egress = ofs ? this.ofsEgress(workerName) : [...new Set<string>([...this.egressAllow, ...(r.egress ?? [])])];
    const shape = ofs ? (r.instanceShape ?? { vcpus: 2, memoryGb: 4 }) : r.instanceShape;
    return {
      image: r.platform.linux.dockerImage,
      cpu: String(shape.vcpus),
      memory: `${shape.memoryGb}Gi`,
      setup: ofs
        ? (r.setupCommands ?? []).filter((line: string | null) => line !== null)
        : [...(r.setupCommands ?? [])],
      egress,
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

  policyPath(name: string): string {
    const path = this.definitionPath(name);
    return this.raw.schemaVersion === "0.1" && (name === EGRESS_POLICY || !isFile(path))
      ? join(this.coreDir, "defaults", name)
      : path;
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

/** The skills under `dir` (<name>/SKILL.md), ordered by name. */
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

/** A folder holds no factory definition. */
export class NoDefinitionsError extends Error {
  override name = "NoDefinitionsError";
}

/** The definition directories under `dir`: `dir` itself when it holds factory.yaml, else its subdirectories that do, by name. */
export function definitionDirs(dir: string = DEFINITIONS_DIR): Array<string> {
  if (isFile(join(dir, "factory.yaml"))) return [dir];
  return globStar(dir, dirNames(dir), (n) => isFile(join(dir, n, "factory.yaml")));
}

/** Load every definition under `dir` (default FACTORY_DEFINITIONS_DIR). Factory names must be unique. */
export function loadAll(dir: string = DEFINITIONS_DIR, coreDir: string = HOME): Array<Config> {
  return loadFolders([{ dir, githubFolder: null }], coreDir);
}

/** The GitHub folder of the definition at `d`, found under `dir` (which was fetched from `githubFolder`): the subfolder of `dir` that holds `d`. */
function factoryFolder(dir: string, d: string, githubFolder: GitHubFolder | null): GitHubFolder | null {
  const rel = relative(dir, d).split(sep).join("/");
  if (githubFolder === null || rel === "") return githubFolder;
  return { ...githubFolder, path: [...githubFolder.path.split("/"), rel].filter((s) => s !== "").join("/") };
}

/** Load every definition under each folder, each folder fetched from its `githubFolder` (null: not fetched). Factory names must be unique across all of them. */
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

function flattenBlueprint(rawBlueprint: Dict | undefined): Blueprint | null {
  if (!rawBlueprint || !Array.isArray(rawBlueprint.stages)) return null;
  const stages = new Map<string, FlatStage>();
  const order: Array<string> = [];

  for (const { id, leafId, parent, group, raw: s } of stageNodes(rawBlueprint.stages)) {
    if (group) continue;
    const flat: FlatStage = {
      id,
      leafId,
      label: String(s.label ?? s.id),
      parent,
      kind: s.kind === "gate" ? "gate" : "work",
      worker: s.worker,
      runner: s.runner,
      prompt: s.prompt,
      skills: Array.isArray(s.skills) ? s.skills.map(String) : [],
      goalRounds: s.goal_rounds === true,
      reworkLimit: reworkLimitOf(id, s),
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

  const entry = rawBlueprint.entry ? String(rawBlueprint.entry) : (order[0] ?? "");
  const approvals = approvalRoutesOf(stages, rawBlueprint.approvals);
  return { entry, stages, order, approvals };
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

function loadLegacyDefinition(cfg: Config): void {
  const { definitionDir: root, raw } = cfg;
  const defaults = raw.workerDefaults ?? {};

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
      provider: (front.provider || defaults.provider || "claude") as Harness,
      model: front.model || defaults.model,
      effort: front.effort || defaults.effort,
      runner: front.runner || defaults.runner,
      prompt: body.replaceAll(HTML_COMMENT, "").trim(),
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
      body: body.replaceAll(HTML_COMMENT, "").trim(),
      worker: front?.worker,
      runner: front?.runner,
      skills: Array.isArray(front?.skills) ? front.skills.map(String) : [],
    });
  }

  cfg.blueprint = flattenBlueprint(raw.blueprint);

  const automationsDir = join(root, "automations");
  for (const path of globStar(
    automationsDir,
    dirNames(automationsDir),
    (n) => isDir(join(automationsDir, n)),
    "automation.md",
  )) {
    if (!existsSync(path)) continue;
    const [front, body] = splitFrontMatter(read(path));
    if (front === null) throw new Error(`${path}: no front matter`);
    cfg.automations.set(basename(dirname(path)), {
      triggers: front.triggers,
      instruction: body.replaceAll(HTML_COMMENT, "").trim(),
      ...(front.entryStage ? { entryStage: String(front.entryStage) } : {}),
    });
  }

  const runnersDir = join(root, "runners");
  for (const path of globStar(runnersDir, dirNames(runnersDir), (n) => n.endsWith(".yaml"))) {
    cfg.runners.set(basename(path).slice(0, -".yaml".length), loadYaml(read(path)) as Dict);
  }
}

/** Load the definition in root. `githubFolder` is the GitHub folder it was fetched from: the version carries its commit. */
export function load(root: string, coreDir: string = HOME, githubFolder: GitHubFolder | null = null): Config {
  const text = read(join(root, "factory.yaml"));
  const doc = loadYaml(text) as Dict;
  const ofs = doc?.schemaVersion === "0.1" ? readOfsDefinition(root, coreDir, text) : null;
  if (!ofs && doc?.schemaVersion !== "v1alpha2") {
    throw new Error(`${join(root, "factory.yaml")}: schemaVersion must be "0.1" or "v1alpha2"`);
  }
  const raw = ofs
    ? {
        ...(loadYaml(read(join(coreDir, "defaults", "ofs-settings.yaml"))) as Dict),
        ...doc,
        description: doc.description ?? "",
      }
    : doc;
  const included = ofs ? definitionFiles(root) : [];
  const extraFiles = ofs
    ? [...ofs.promptFiles, ...ofs.notRunningYet.keys()]
        .filter((file) => !included.includes(file))
        .sort(codepointCompare)
    : [];
  const version = computeVersion(root, coreDir, [...new Set(extraFiles)]);
  const cfg = new Config(
    raw,
    root,
    coreDir,
    githubFolder === null ? version : `${version}@${githubFolder.sha.slice(0, 12)}`,
    githubFolder,
  );
  cfg.environment = process.env.FACTORY_ENVIRONMENT || null;
  if (ofs) loadOfsStages(cfg, ofs);
  else loadLegacyDefinition(cfg);

  cfg.stakes = loadStakes(root, coreDir);

  cfg.files = ofs ? [...included, ...new Set(extraFiles)] : definitionFiles(root);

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
