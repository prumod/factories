/**
 * Factory configuration: the Warp Factories v1alpha1 definition files.
 *
 * factory.yaml, agents/<name>/agent.md, automations/<name>/automation.md,
 * runners/<name>.yaml and skills/<name>/SKILL.md, plus our messages/<name>.tsx and
 * prompts/<step>.tsx templates (src/templates.ts). The definition is the only input
 * that carries organization or person data; nothing here overrides it. The engine
 * runs one agent per agentType: FOREMAN for TRIAGE, SPEC for PLAN (the FOREMAN when
 * the definition has no SPEC agent), IMPLEMENT for IMPLEMENT and REVIEW for VERIFY.
 * Run records keep the role names triage, planner, coder and verifier.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { parse as parseYaml } from "yaml";

import type { Run } from "./db.js";
import { codepointCompare, findCoreDir, globStar, isDir, isFile } from "./paths.js";
import { render } from "./template.js";
import { loadTemplates, MESSAGES, PROMPTS, type MessageName, type MessageProps, type PromptName, type PromptProps, type Template } from "./templates.js";

export type Dict = Record<string, any>;

// The core (this code, schemas/, scripts/) lives in FACTORY_HOME. The organization's
// factory definition (factory.yaml, agents/, automations/, runners/, skills/, policies/, messages/, prompts/)
// lives in FACTORY_DEFINITION_DIR, by default config/ in the core directory.
export const HOME: string = process.env.FACTORY_HOME ?? findCoreDir();
export const DEFINITION_DIR: string = process.env.FACTORY_DEFINITION_DIR || join(HOME, "config");
export const DATA_DIR: string = process.env.FACTORY_DATA_DIR ?? "/var/lib/factory";

export const DEFINITION_FILES = ["factory.yaml", "agents", "automations", "runners", "skills", "policies", "messages", "prompts"];
// The TypeScript core (dist/ is built from src/) and what it runs on: the schemas and the locked dependencies.
export const CORE_FILES = ["src", "schemas", "package.json", "package-lock.json"];
export const EGRESS_POLICY = "policies/egress.yaml";
export const REDACTION_POLICY = "policies/redaction.yaml";

/** state -> [agentTypes in order of preference, run-record role, step skill / result schema name] */
export const STATE_AGENT: Readonly<Record<string, readonly [readonly string[], string, string]>> = {
  TRIAGE: [["FOREMAN"], "triage", "triage"],
  PLAN: [["SPEC", "FOREMAN"], "planner", "plan"],
  IMPLEMENT: [["IMPLEMENT"], "coder", "implement"],
  VERIFY: [["REVIEW"], "verifier", "verify"],
};
export const TRIGGER = ["github", "issue_assigned"] as const;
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

/** Content hash of the definition and the core code: the factory_version of a run. */
function computeVersion(definitionDir: string, coreDir: string): string {
  const h = createHash("sha256");
  const parts: [string, string][] = [
    ...DEFINITION_FILES.map((t): [string, string] => [definitionDir, t]),
    ...CORE_FILES.map((t): [string, string] => [coreDir, t]),
  ];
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

export interface Agent {
  name: string;
  agentType: string;
  model: string;
  runner: string;
  /** the agent.md body, without HTML comments (license notices) */
  prompt: string;
  /** agents/<name>/skills (may not exist) */
  skillsDir: string;
}

export interface Trigger {
  name: string;
  filter: Dict;
  instruction: string;
}

export interface Automation {
  triggers: Dict[];
  instruction: string;
}

export interface SandboxSpec {
  image: string;
  cpu: string;
  memory: string;
  setup: string[];
  egress: string[];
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

export class Config {
  agents = new Map<string, Agent>();
  /** by name */
  automations = new Map<string, Automation>();
  /** by name */
  runners = new Map<string, Dict>();
  /** by name: messages/<name>.tsx */
  messages = new Map<string, Template>();
  /** by step skill: prompts/<step>.tsx */
  prompts = new Map<string, Template>();
  egressAllow: string[] = [];

  constructor(
    readonly raw: Dict,
    readonly definitionDir: string = DEFINITION_DIR,
    readonly coreDir: string = HOME,
    readonly version: string = "",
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
          out.push({ name, filter: t.filter, instruction: a.instruction });
          break;
        }
      }
    }
    if (out.length === 0) throw new Error("no automation has a github issue_assigned trigger");
    return out;
  }

  /** messages/<name>.tsx rendered for `run`. */
  message<N extends MessageName>(name: N, run: Run, props: MessageProps[N]): string {
    return this.renderTemplate(this.messages, `messages/${name}.tsx`, name, run, props);
  }

  /** prompts/<step>.tsx rendered for `run`: the step's prompt without the core's step protocol. */
  prompt<S extends PromptName>(step: S, run: Run, props: PromptProps[S]): string {
    return this.renderTemplate(this.prompts, `prompts/${step}.tsx`, step, run, props);
  }

  private renderTemplate(from: Map<string, Template>, file: string, name: string, run: Run, props: unknown): string {
    const template = from.get(name);
    if (template === undefined) throw new Error(`no template ${file}`);
    return render(() => template(props), { run, maxFixAttempts: this.limit("max_fix_attempts") });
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

  get waitForChecks(): boolean {
    return truthy(this.raw.wait_for_ci_checks ?? true);
  }

  agentForState(state: string): Agent {
    const entry = STATE_AGENT[state];
    if (!entry) throw new Error(`unknown state ${state}`);
    for (const agentType of entry[0]) {
      const found = [...this.agents.values()].filter((a) => a.agentType === agentType);
      if (found.length > 1) throw new Error(`need at most one ${agentType} agent, found ${found.length}`);
      if (found.length === 1) return found[0]!;
    }
    throw new Error(`no ${entry[0].join(" or ")} agent for ${state}`);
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
    return req(req(this.raw, "agentDefaults"), "runner");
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

function dirNames(base: string): string[] {
  return isDir(base) ? readdirSync(base) : [];
}

/** Load the definition in root (default FACTORY_DEFINITION_DIR). */
export function load(root: string | null = null, coreDir: string = HOME): Config {
  root = root || DEFINITION_DIR;
  const raw = loadYaml(read(join(root, "factory.yaml"))) as Dict;
  const cfg = new Config(raw, root, coreDir, computeVersion(root, coreDir));
  const defaults = raw.agentDefaults;

  const agentsDir = join(root, "agents");
  for (const path of globStar(agentsDir, dirNames(agentsDir), (n) => isDir(join(agentsDir, n)), "agent.md")) {
    if (!existsSync(path)) continue;
    const name = basename(dirname(path));
    const [front, body] = splitFrontMatter(read(path));
    if (front === null) throw new Error(`${path}: no front matter`);
    cfg.agents.set(name, {
      name,
      agentType: front.agentType,
      model: front.model || defaults.model,
      runner: front.runner || defaults.runner,
      prompt: body.replace(HTML_COMMENT, "").trim(),
      skillsDir: join(dirname(path), "skills"),
    });
  }

  const automationsDir = join(root, "automations");
  for (const path of globStar(automationsDir, dirNames(automationsDir), (n) => isDir(join(automationsDir, n)), "automation.md")) {
    if (!existsSync(path)) continue;
    const [front, body] = splitFrontMatter(read(path));
    if (front === null) throw new Error(`${path}: no front matter`);
    cfg.automations.set(basename(dirname(path)), { triggers: front.triggers, instruction: body.replace(HTML_COMMENT, "").trim() });
  }

  cfg.messages = loadTemplates(root, "messages", MESSAGES);
  cfg.prompts = loadTemplates(root, "prompts", PROMPTS);

  const runnersDir = join(root, "runners");
  for (const path of globStar(runnersDir, dirNames(runnersDir), (n) => n.endsWith(".yaml"))) {
    cfg.runners.set(basename(path).slice(0, -".yaml".length), loadYaml(read(path)) as Dict);
  }
  cfg.egressAllow = (loadYaml(read(join(root, EGRESS_POLICY))) as Dict).allow;
  return cfg;
}

export function env(name: string, defaultValue: string | null = null): string {
  const v = process.env[name] ?? defaultValue;
  if (v === null) throw new Error(`environment variable ${name} is not set`);
  return v;
}

