/**
 * Schema-check every file of a factory definition (v1alpha2 layout).
 *
 * Usage: node dist/src/validate.js DIR. DIR is one definition when it holds factory.yaml (with workers/,
 * stages/, automations/, runners/, skills/, policies/ and optional stakes/); otherwise every subdirectory of
 * DIR that holds factory.yaml is one, and their factory names must differ. The JSON Schemas are the
 * core's (schemas/ in the core directory). Prints one line per checked file to stdout and every
 * problem to stderr. Exit 0 when all files are valid, 1 otherwise, 2 on bad usage.
 */
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { YAMLParseError } from "yaml";

import { approvalRouteProblems, isTerminalOutcome, reworkLimitProblem, stageNodes } from "./blueprint.js";
import { FRONT_MATTER, loadYaml } from "./config.js";
import type { Dict } from "./config.js";
import { readOfsDefinition } from "./ofs-definition.js";
import { cronProblems, timezoneProblem } from "./cron.js";
import { codepointCompare, findCoreDir, globStar, isDir, isFile } from "./paths.js";
import { readStakes, STAKE_SCHEMA } from "./stakes.js";

// ajv-formats is CommonJS: under NodeNext its default import is the module object.
const addFormats = addFormatsModule.default;
const CORE = findCoreDir();

const UNSUPPORTED_KEYS = ["scorers", "benchmarks", "hooks", "mcp"] as const;
const SUPPORTED_TRIGGER_PROVIDERS = new Set(["github", "schedule"]);

function formatValue(v: unknown): string {
  return v === null || v === undefined ? "None" : String(v);
}

function listDir(base: string): Array<string> {
  return isDir(base) ? readdirSync(base) : [];
}

/** Paths of the `.json` files under `base`, relative to it, sorted like `globStar`. */
function nestedJsonFiles(base: string): Array<string> {
  return listDir(base)
    .filter((name) => !name.startsWith("."))
    .flatMap((name) =>
      isDir(join(base, name))
        ? nestedJsonFiles(join(base, name)).map((file) => join(name, file))
        : name.endsWith(".json")
          ? [name]
          : [],
    )
    .sort(codepointCompare);
}

function newAjv(): Ajv2020 {
  // strict off: tolerate keywords the validator does not know.
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv;
}

function pathSegments(e: ErrorObject): Array<string> {
  return e.instancePath
    .split("/")
    .slice(1)
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function compareSegments(a: Array<string>, b: Array<string>): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i]!;
    const y = b[i]!;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    const d = nx && ny ? Number(x) - Number(y) : x < y ? -1 : x > y ? 1 : 0;
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

function describe(e: ErrorObject): string {
  const p = e.params as Record<string, unknown>;
  if (e.keyword === "required") return `'${p.missingProperty}' is a required property`;
  if (e.keyword === "additionalProperties") return `additional property '${p.additionalProperty}' is not allowed`;
  return e.message ?? e.keyword;
}

export type Sink = (line: string) => void;

export class Checker {
  errors: Array<string> = [];
  checked = 0;
  private schemaCache = new Map<string, Dict>();
  private validators = new Map<string, ValidateFunction>();

  constructor(
    readonly root: string,
    private readonly out: Sink = (l) => void process.stdout.write(l + "\n"),
    private readonly errOut: Sink = (l) => void process.stderr.write(l + "\n"),
  ) {}

  err(path: string, msg: string): void {
    this.errors.push(`${relative(this.root, path)}: ${msg}`);
  }

  schema(name: string): Dict {
    let s = this.schemaCache.get(name);
    if (s === undefined) {
      s = JSON.parse(readFileSync(join(CORE, "schemas", name), "utf8")) as Dict;
      this.schemaCache.set(name, s);
    }
    return s;
  }

  loadYamlFile(path: string): unknown {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      this.err(path, `cannot read: ${(error as Error).message}`);
      return null;
    }
    let doc: unknown;
    try {
      doc = loadYaml(text);
    } catch (error) {
      if (!(error instanceof YAMLParseError)) throw error;
      this.err(path, `not valid YAML: ${error.message}`);
      return null;
    }
    if (doc === null || doc === undefined) this.err(path, "empty document");
    return doc ?? null;
  }

  /** Parsed front matter and body of a Markdown definition file, or `{ ok: false }` after recording an error. */
  frontMatter(path: string, required = true): { ok: false } | { ok: true; front: Dict | null; body: string } {
    const text = readFileSync(path, "utf8");
    const m = FRONT_MATTER.exec(text);
    if (!m) {
      if (required) {
        this.err(path, "missing YAML front matter between --- lines");
        return { ok: false };
      }
      if (!text.trim()) {
        this.err(path, "body is empty");
        return { ok: false };
      }
      return { ok: true, front: null, body: text };
    }
    let front: unknown;
    try {
      front = loadYaml(m[1]!);
    } catch (error) {
      if (!(error instanceof YAMLParseError)) throw error;
      this.err(path, `front matter is not valid YAML: ${error.message}`);
      return { ok: false };
    }
    if (!m[2]!.trim()) this.err(path, "body is empty");
    return { ok: true, front: (front ?? null) as Dict | null, body: m[2]! };
  }

  check(path: string, doc: unknown, schemaName: string): boolean {
    this.checked += 1;
    let validate = this.validators.get(schemaName);
    if (validate === undefined) {
      try {
        validate = newAjv().compile(this.schema(schemaName));
      } catch (error) {
        this.err(path, `cannot load schema ${schemaName}: ${(error as Error).message}`);
        return false;
      }
      this.validators.set(schemaName, validate);
    }
    validate(doc);
    const problems = [...(validate.errors ?? [])].sort((a, b) => compareSegments(pathSegments(a), pathSegments(b)));
    for (const p of problems) {
      const where = pathSegments(p).join("/") || "(root)";
      this.err(path, `${where}: ${describe(p)} [schema ${schemaName}]`);
    }
    if (problems.length === 0) this.out(`ok ${relative(this.root, path)} (${schemaName})`);
    return problems.length === 0;
  }

  // ---- core ----

  /** Meta-validates every JSON file under `dir`, nested folders included, naming each by its path under `dir`. */
  schemas(dir = join(CORE, "schemas")): void {
    const files = nestedJsonFiles(dir);
    if (files.length === 0) this.errors.push("schemas/: no schemas found");
    // One Ajv for all files: each new one rebuilds the JSON Schema meta-schema, and that cost was most of a check.
    const ajv = newAjv();
    for (const file of files) {
      const name = `schemas/${file}`;
      this.checked += 1;
      try {
        const schema = JSON.parse(readFileSync(join(dir, file), "utf8")) as Dict;
        if (!ajv.validateSchema(schema)) throw new Error(ajv.errorsText(ajv.errors));
        this.out(`ok ${name} (JSON Schema 2020-12)`);
      } catch (error) {
        this.errors.push(`${name}: not a valid JSON Schema: ${(error as Error).message}`);
      }
    }
  }

  // ---- legacy and out-of-scope guards ----

  private checkUnsupportedKeys(path: string, obj: Dict): void {
    for (const key of UNSUPPORTED_KEYS) {
      if (Object.hasOwn(obj, key)) {
        this.err(path, `unsupported key '${key}' is out of scope for v1alpha2`);
      }
    }
  }

  private checkLegacyDirs(): void {
    if (isDir(join(this.root, "agents"))) {
      this.err(
        join(this.root, "agents"),
        "legacy directory 'agents/' is not supported in v1alpha2; migrate to 'workers/<name>/worker.md'",
      );
    }
    // v1alpha2 templates are core-owned (core-templates.tsx); a definition's own messages/ or prompts/ are legacy.
    for (const key of ["messages", "prompts"] as const) {
      if (isDir(join(this.root, key))) {
        this.err(
          join(this.root, key),
          `legacy directory '${key}/' is not supported in v1alpha2; templates come from the core`,
        );
      }
    }
    for (const key of UNSUPPORTED_KEYS) {
      if (isDir(join(this.root, key))) {
        this.err(join(this.root, key), `unsupported directory '${key}/' is out of scope for v1alpha2`);
      }
    }
  }

  // ---- definition ----

  factory(): Dict | null {
    const path = join(this.root, "factory.yaml");
    if (!isFile(path)) {
      this.err(path, "missing");
      return null;
    }
    const doc = this.loadYamlFile(path);
    if (doc === null) return null;
    if (typeof doc === "object" && !Array.isArray(doc)) {
      const obj = doc as Dict;
      if (obj.schemaVersion === "v1alpha1") {
        this.err(path, "schemaVersion 'v1alpha1' is not supported; migrate to schemaVersion: v1alpha2");
      }
      if (Object.hasOwn(obj, "agentDefaults")) {
        this.err(path, "legacy key 'agentDefaults' is not supported in v1alpha2; use 'workerDefaults'");
      }
      if (Object.hasOwn(obj, "agents")) {
        this.err(path, "legacy key 'agents' is not supported in v1alpha2; use 'workers/<name>/worker.md'");
      }
      this.checkUnsupportedKeys(path, obj);
      // The schema rejects an out-of-scope key or a bad rework_limit on a stage with a generic message and stops the graph
      // checks: name them here, by the stage's dot-path ID.
      const walk = (stages: unknown, parent: string | null): void => {
        if (!Array.isArray(stages)) return;
        for (const stage of stages) {
          if (stage === null || typeof stage !== "object") continue;
          const node = stage as Dict;
          const id = parent === null ? String(node.id) : `${parent}.${node.id}`;
          this.checkUnsupportedKeys(path, node);
          const problem = reworkLimitProblem(id, node);
          if (problem !== null) this.err(path, problem);
          walk(node.stages, id);
        }
      };
      walk((obj.blueprint as Dict | undefined)?.stages, null);
    }
    if (!this.check(path, doc, "factory.schema.json")) return null;
    return doc as Dict;
  }

  runners(): Set<string> {
    const names = new Set<string>();
    const dir = join(this.root, "runners");
    const files = globStar(dir, listDir(dir), (n) => n.endsWith(".yaml"));
    if (files.length === 0) this.err(dir, "no runners/<name>.yaml found");
    for (const path of files) {
      const doc = this.loadYamlFile(path);
      if (doc !== null && this.check(path, doc, "runner.schema.json"))
        names.add(basename(path).slice(0, -".yaml".length));
    }
    return names;
  }

  /** Returns map of workerName -> set of worker-local skill names. */
  workers(factory: Dict | null, runners: Set<string>, repoSkills: Set<string>): Map<string, Set<string>> {
    const workerSkills = new Map<string, Set<string>>();
    const dir = join(this.root, "workers");
    const files = globStar(dir, listDir(dir), (n) => isDir(join(dir, n)), "worker.md").filter(isFile);
    if (files.length === 0) this.err(dir, "no workers/<name>/worker.md found");
    const defaults: Dict = factory?.workerDefaults ?? {};
    for (const path of files) {
      const parsed = this.frontMatter(path, true);
      if (!parsed.ok || parsed.front === null) continue;
      const { front } = parsed;
      if (Object.hasOwn(front, "agentType")) {
        this.err(path, "legacy key 'agentType' is not supported in v1alpha2; use 'workerRole'");
      }
      this.checkUnsupportedKeys(path, front);
      if (!this.check(path, front, "worker.schema.json")) continue;
      const name = basename(dirname(path));
      const runner = front.runner || defaults.runner;
      if (factory && !runners.has(runner))
        this.err(path, `runner '${formatValue(runner)}' has no runners/${formatValue(runner)}.yaml`);
      const localSkills = this.skills(join(dirname(path), "skills"), false);
      workerSkills.set(name, localSkills);
      if (Array.isArray(front.skills)) {
        for (const s of front.skills as Array<string>) {
          if (!repoSkills.has(s) && !localSkills.has(s)) {
            this.err(path, `skill '${s}' not found in skills/ or workers/${name}/skills/`);
          }
        }
      }
    }
    return workerSkills;
  }

  /** Returns set of stage IDs that have a valid stages/<id>.md file. */
  stageFiles(workers: Map<string, Set<string>>, runners: Set<string>, repoSkills: Set<string>): Set<string> {
    const found = new Set<string>();
    const dir = join(this.root, "stages");
    const files = globStar(dir, listDir(dir), (n) => n.endsWith(".md"));
    for (const path of files) {
      this.checked += 1;
      const id = basename(path).slice(0, -".md".length);
      const parsed = this.frontMatter(path, false);
      if (!parsed.ok) continue;
      const { front } = parsed;
      if (front !== null) {
        this.checkUnsupportedKeys(path, front);
        if (!this.check(path, front, "stage.schema.json")) continue;
        if (front.worker && !workers.has(front.worker)) {
          this.err(path, `worker '${front.worker}' has no workers/${front.worker}/worker.md`);
        }
        if (front.runner && !runners.has(front.runner)) {
          this.err(path, `runner '${front.runner}' has no runners/${front.runner}.yaml`);
        }
        if (Array.isArray(front.skills)) {
          const wSkills = front.worker ? workers.get(front.worker) : undefined;
          for (const s of front.skills as Array<string>) {
            if (!repoSkills.has(s) && !wSkills?.has(s)) {
              this.err(path, `skill '${s}' not found in skills/ or worker skills`);
            }
          }
        }
      } else {
        this.out(`ok ${relative(this.root, path)} (stage)`);
      }
      found.add(id);
    }
    return found;
  }

  /** Validate blueprint graph and return set of all declared leaf stage dot-path IDs. */
  blueprint(
    factory: Dict | null,
    workers: Map<string, Set<string>>,
    runners: Set<string>,
    repoSkills: Set<string>,
    stageMdIds: Set<string>,
  ): Set<string> {
    const leafIds = new Set<string>();
    if (!factory?.blueprint || !Array.isArray(factory.blueprint.stages)) return leafIds;
    const factoryPath = join(this.root, "factory.yaml");
    const allIds = new Set<string>();
    const leafStages: Array<{ id: string; leafId: string; raw: Dict }> = [];
    // The core reads a gate's limit only from gate_timeouts_minutes and a step's only from timeouts_minutes (config.ts).
    const stepTimeouts = (factory.timeouts_minutes ?? {}) as Dict;
    const gateTimeouts = (factory.gate_timeouts_minutes ?? {}) as Dict;

    for (const { id, leafId, group, raw } of stageNodes(factory.blueprint.stages)) {
      if (allIds.has(id)) {
        this.err(factoryPath, `blueprint: duplicate stage id '${id}'`);
      }
      // A route to one of these names always ends the run, so a stage with the name could never be reached.
      if (isTerminalOutcome(id)) {
        this.err(
          factoryPath,
          `blueprint: stage id '${id}' is reserved for a terminal outcome (done, escalated, rejected)`,
        );
      }
      allIds.add(id);
      if (group) {
        // A group's settings belong to its child Stages; a key set on the group would be dropped when the blueprint is flattened.
        for (const key of Object.keys(raw)) {
          if (!["id", "label", "stages"].includes(key)) {
            this.err(
              factoryPath,
              `blueprint stage '${id}' holds child stages, so it cannot set '${key}'; set '${key}' on its child stages`,
            );
          }
        }
      } else {
        leafIds.add(id);
        leafStages.push({ id, leafId, raw });
      }
    }

    if (factory.blueprint.entry && !leafIds.has(factory.blueprint.entry)) {
      this.err(factoryPath, `blueprint.entry '${factory.blueprint.entry}' does not match any declared leaf stage`);
    }

    for (const { id, leafId, raw } of leafStages) {
      const kind = raw.kind === "gate" ? "gate" : "work";
      // A key under the wrong map is never read, so the Stage would silently lose its limit.
      if (kind === "gate" && Object.hasOwn(stepTimeouts, id)) {
        this.err(
          factoryPath,
          `blueprint stage '${id}' is a gate, so its timeout belongs under gate_timeouts_minutes, not timeouts_minutes; move '${id}' to gate_timeouts_minutes`,
        );
      }
      if (kind === "work" && Object.hasOwn(gateTimeouts, id)) {
        this.err(
          factoryPath,
          `blueprint stage '${id}' is a step, so its timeout belongs under timeouts_minutes, not gate_timeouts_minutes; move '${id}' to timeouts_minutes`,
        );
      }
      // Without an outgoing route the run would stop at this Stage with no next Stage.
      if (!Array.isArray(raw.routes) || raw.routes.length === 0) {
        this.err(factoryPath, `blueprint stage '${id}' (${kind}) must declare at least one outgoing route`);
      }
      // A gate's instructions are optional: without them the thread shows the reason the run entered the gate.
      if (kind === "work" && !raw.prompt && !stageMdIds.has(id) && !stageMdIds.has(leafId)) {
        this.err(factoryPath, `blueprint stage '${id}' has no inline prompt and no stages/${id}.md`);
      }
      // A gate's own Stage runs when a person replies, so its Worker, Runner and Skills must resolve like a work stage's.
      if (raw.worker && !workers.has(raw.worker)) {
        this.err(factoryPath, `blueprint stage '${id}' references unknown worker '${raw.worker}'`);
      }
      if (raw.runner && !runners.has(raw.runner)) {
        this.err(factoryPath, `blueprint stage '${id}' references unknown runner '${raw.runner}'`);
      }
      if (Array.isArray(raw.skills)) {
        const wSkills = raw.worker ? workers.get(raw.worker) : undefined;
        for (const skill of raw.skills as Array<string>) {
          if (!repoSkills.has(skill) && !wSkills?.has(skill)) {
            this.err(factoryPath, `blueprint stage '${id}' references unknown skill '${skill}'`);
          }
        }
      }

      if (Array.isArray(raw.routes)) {
        for (const r of raw.routes as Array<Dict>) {
          const target = String(r.to);
          if (!leafIds.has(target) && !isTerminalOutcome(target)) {
            this.err(
              factoryPath,
              `blueprint stage '${id}' route target '${target}' does not match any declared stage or terminal outcome`,
            );
          }
        }
      }
    }

    for (const problem of approvalRouteProblems(leafIds, factory.blueprint.approvals)) {
      this.err(factoryPath, problem);
    }

    return leafIds;
  }

  automations(factory: Dict | null, stageIds: Set<string>): void {
    const repositories: Array<Dict> = factory?.repositories ?? [];
    const repos = new Set(repositories.map((r) => `${r.owner}/${r.name}`));
    const target = repositories[0] ?? null;
    const dir = join(this.root, "automations");
    const files = globStar(dir, listDir(dir), (n) => isDir(join(dir, n)), "automation.md").filter(isFile);
    if (files.length === 0) this.err(dir, "no automations/<name>/automation.md found");
    for (const path of files) {
      const parsed = this.frontMatter(path, true);
      if (!parsed.ok || parsed.front === null) continue;
      const { front } = parsed;
      this.checkUnsupportedKeys(path, front);
      if (Array.isArray(front.triggers)) {
        for (const trigger of front.triggers as Array<Dict>) {
          if (
            trigger &&
            typeof trigger === "object" &&
            typeof trigger.provider === "string" &&
            !SUPPORTED_TRIGGER_PROVIDERS.has(trigger.provider)
          ) {
            this.err(
              path,
              `unsupported trigger provider '${trigger.provider}'; supported providers are: github, schedule`,
            );
          }
        }
      }
      if (!this.check(path, front, "automation.schema.json")) continue;
      if (front.entryStage && stageIds.size > 0 && !stageIds.has(front.entryStage)) {
        this.err(path, `entryStage '${front.entryStage}' does not match any declared blueprint stage`);
      }
      for (const trigger of front.triggers as Array<Dict>) {
        this.checkAutomationTrigger(path, trigger, factory !== null, repos, target);
      }
    }
  }

  private checkAutomationTrigger(
    path: string,
    trigger: Dict,
    hasFactory: boolean,
    repos: ReadonlySet<string>,
    target: Dict | null,
  ): void {
    if (trigger.provider === "github") {
      if (trigger.event === "issue_labeled" && !trigger.filter.labels) {
        this.err(path, "an issue_labeled trigger needs filter.labels: the labels whose addition starts a run");
      }
      if (trigger.event === "issue_assigned" && (!trigger.filter.assignees || !trigger.filter.labels)) {
        this.err(
          path,
          "an issue_assigned trigger needs filter.assignees and filter.labels: a run starts only for an issue one of the assignees gets and that carries one of the labels, in either order",
        );
      }
      const filterRepos = trigger.filter.repos as Array<string>;
      for (const repo of filterRepos) {
        if (hasFactory && !repos.has(repo)) this.err(path, `filter repo '${repo}' is not in factory.yaml repositories`);
      }
      if (target && !filterRepos.includes(`${target.owner}/${target.name}`)) {
        this.err(path, "filter repos must include the target (the first factory.yaml repository)");
      }
      return;
    }
    if (trigger.provider === "schedule") {
      const automation = basename(dirname(path));
      if (!/^[A-Za-z0-9._-]+$/.test(automation)) {
        this.err(
          path,
          `an automation with a schedule trigger must be named with letters, digits, '.', '_' and '-' only: its runs' keys carry the name`,
        );
      }
      for (const problem of cronProblems(String(trigger.cron)))
        this.err(path, `schedule cron '${trigger.cron}': ${problem}`);
      const timezoneIssue = trigger.timezone === undefined ? null : timezoneProblem(String(trigger.timezone));
      if (timezoneIssue) this.err(path, `schedule ${timezoneIssue}`);
    }
  }

  skills(base: string, required = false): Set<string> {
    const found = new Set<string>();
    const dirs = globStar(base, listDir(base), (n) => isDir(join(base, n)));
    if (required && dirs.length === 0) this.err(base, "no skills found");
    for (const d of dirs) {
      const path = join(d, "SKILL.md");
      if (!isFile(path)) {
        this.err(d, "missing SKILL.md");
        continue;
      }
      const parsed = this.frontMatter(path, true);
      if (!parsed.ok || parsed.front === null || !this.check(path, parsed.front, "skill.schema.json")) continue;
      const { front } = parsed;
      if (front.name !== basename(d)) {
        this.err(path, `name '${front.name}' does not match directory '${basename(d)}'`);
        continue;
      }
      found.add(front.name);
    }
    return found;
  }

  policies(required = true): void {
    const dir = join(this.root, "policies");
    for (const path of globStar(dir, listDir(dir), (n) => /^.*\.y.*ml$/.test(n))) {
      const doc = this.loadYamlFile(path);
      if (doc !== null) this.check(path, doc, "policy.schema.json");
    }
    if (!required) return;
    for (const [kind, rel] of [
      ["egress", "policies/egress.yaml"],
      ["redaction", "policies/redaction.yaml"],
    ] as const) {
      if (!isFile(join(this.root, rel))) this.err(join(this.root, rel), `missing (the ${kind} policy)`);
    }
  }

  /** stakes/<name>.md: front matter against stake.schema.json, and a body. The directory is optional. */
  stakes(): void {
    const { checked, ok, errors } = readStakes(this.root, CORE);
    this.checked += checked.length;
    for (const rel of ok) this.out(`ok ${rel} (${STAKE_SCHEMA})`);
    this.errors.push(...errors);
  }

  /** `name` in factory.yaml, once run() has read it. */
  factoryName: string | null = null;
  /** `chat` in factory.yaml, once run() has read it. */
  chat = false;
  private isOfs = false;

  get requiresChatDefinition(): boolean {
    return !this.isOfs;
  }

  run(): number {
    const path = join(this.root, "factory.yaml");
    if (isFile(path)) {
      const text = readFileSync(path, "utf8");
      let doc: Dict | null = null;
      try {
        doc = loadYaml(text) as Dict | null;
      } catch (error) {
        if (!(error instanceof YAMLParseError)) throw error;
      }
      if (doc?.schemaVersion === "0.1") {
        this.isOfs = true;
        try {
          const definition = readOfsDefinition(this.root, CORE, text);
          this.factoryName = definition.raw.name;
          this.out("ok factory.yaml (Open Factory Spec 0.1)");
          this.policies(false);
          this.skills(join(this.root, "skills"));
          this.stakes();
          for (const error of this.errors) this.errOut(`INVALID ${error}`);
          return this.errors.length > 0 ? 1 : 0;
        } catch (error) {
          this.errOut(`INVALID ${(error as Error).message}`);
          return 1;
        }
      }
    }
    this.schemas();
    this.checkLegacyDirs();
    const factory = this.factory();
    this.factoryName = typeof factory?.name === "string" ? factory.name : null;
    this.chat = factory?.chat === true;
    const runners = this.runners();
    const repoSkills = this.skills(join(this.root, "skills"), false);
    const workers = this.workers(factory, runners, repoSkills);
    const stageMdIds = this.stageFiles(workers, runners, repoSkills);
    const stageIds = this.blueprint(factory, workers, runners, repoSkills, stageMdIds);
    this.automations(factory, stageIds);
    this.policies();
    this.stakes();
    for (const e of this.errors) this.errOut(`INVALID ${e}`);
    this.out(`${this.checked} files checked, ${this.errors.length} problems`);
    return this.errors.length > 0 ? 1 : 0;
  }
}

export interface Io {
  out: Sink;
  err: Sink;
}

/** The validator's command line: `validate DIR`. Returns the exit code. */
export function main(
  argv: Array<string>,
  io: Io = { out: (l) => void process.stdout.write(l + "\n"), err: (l) => void process.stderr.write(l + "\n") },
): number {
  if (argv.length !== 1 || !isDir(argv[0]!)) {
    io.err("usage: validate DIR");
    return 2;
  }
  const dir = resolve(argv[0]!);
  const defs = isFile(join(dir, "factory.yaml"))
    ? []
    : globStar(dir, listDir(dir), (n) => isFile(join(dir, n, "factory.yaml")));
  // One definition, or a directory without any: the checker reports what is missing.
  if (defs.length === 0) return new Checker(dir, io.out, io.err).run();
  let code = 0;
  const names = new Map<string, string>();
  const chatDefs: Array<string> = [];
  let requiresChatDefinition = false;
  for (const def of defs) {
    const rel = relative(dir, def);
    io.out(`definition ${rel}`);
    const checker = new Checker(def, io.out, io.err);
    code = Math.max(code, checker.run());
    if (checker.chat) chatDefs.push(rel);
    requiresChatDefinition ||= checker.requiresChatDefinition;
    const name = checker.factoryName;
    if (name === null) continue;
    const other = names.get(name);
    if (other) {
      io.err(`INVALID ${def}: factory name '${name}' is also used by ${other}`);
      code = 1;
    }
    names.set(name, def);
  }
  if (defs.length > 1) {
    if (requiresChatDefinition && chatDefs.length === 0) {
      io.err("INVALID no definition sets chat: true; set it in one factory.yaml");
      code = 1;
    } else if (chatDefs.length > 1) {
      io.err(
        `INVALID more than one definition sets chat: true (${chatDefs.join(", ")}); set it in only one factory.yaml`,
      );
      code = 1;
    }
  }
  return code;
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(import.meta.filename);
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = main(process.argv.slice(2));
