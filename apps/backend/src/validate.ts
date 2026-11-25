/**
 * Schema-check every file of a factory definition (Warp Factories v1alpha1 layout).
 *
 * Usage: node dist/src/validate.js DIR. DIR is one definition when it holds factory.yaml (with agents/,
 * automations/, runners/, skills/, policies/, messages/, prompts/ and optional stakes/); otherwise every subdirectory of
 * DIR that holds factory.yaml is one, and their factory names must differ. The JSON Schemas are the
 * core's (schemas/ in the core directory). Prints one line per checked file to stdout and every
 * problem to stderr. Exit 0 when all files are valid, 1 otherwise, 2 on bad usage.
 */
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type { FormatsPlugin } from 'ajv-formats';
import { YAMLParseError } from "yaml";

import { FRONT_MATTER, loadYaml } from './config.js';
import type { Dict } from './config.js';
import { findCoreDir, globStar, isDir, isFile } from "./paths.js";
import { readStakes, STAKE_SCHEMA } from "./stakes.js";
import { loadHandlers, TEMPLATE_DIRS } from "./templates.js";

// ajv-formats is CommonJS: under NodeNext its default import is the module object.
const addFormats = (addFormatsModule as unknown as { default: FormatsPlugin }).default;
const CORE = findCoreDir();
// The engine runs exactly one FOREMAN (TRIAGE, and PLAN when there is no SPEC agent),
// IMPLEMENT, REVIEW and GRADER agent, and at most one SPEC agent (PLAN).
const REQUIRED_AGENT_TYPES = ["FOREMAN", "IMPLEMENT", "REVIEW", "GRADER"];
const OPTIONAL_AGENT_TYPES = ["SPEC"];
// Each engine step follows the repo-wide skill of the same name.
const STEP_SKILLS = ["triage", "plan", "implement", "verify", "grade"];

/** Python's str() of a value that may be None. */
function py(v: unknown): string {
  return v === null || v === undefined ? "None" : String(v);
}

function listDir(base: string): Array<string> {
  return isDir(base) ? readdirSync(base) : [];
}

function newAjv(): Ajv2020 {
  // strict off: like jsonschema, tolerate keywords the validator does not know.
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv;
}

function pathSegments(e: ErrorObject): Array<string> {
  return e.instancePath
    .split("/")
    .slice(1)
    .map((s) => s.replaceAll('~1', "/").replaceAll('~0', "~"));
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

  /** [front matter, body] of a Markdown definition file, or [null, null] after an error. */
  frontMatter(path: string): [Dict | null, string | null] {
    const text = readFileSync(path, "utf8");
    const m = FRONT_MATTER.exec(text);
    if (!m) {
      this.err(path, "missing YAML front matter between --- lines");
      return [null, null];
    }
    let front: unknown;
    try {
      front = loadYaml(m[1]!);
    } catch (error) {
      if (!(error instanceof YAMLParseError)) throw error;
      this.err(path, `front matter is not valid YAML: ${error.message}`);
      return [null, null];
    }
    if (!m[2]!.trim()) this.err(path, "body is empty");
    return [(front ?? null) as Dict | null, m[2]!];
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

  schemas(): void {
    const dir = join(CORE, "schemas");
    const files = globStar(dir, listDir(dir), (n) => n.endsWith(".json"));
    if (files.length === 0) this.errors.push("schemas/: no schemas found");
    for (const path of files) {
      this.checked += 1;
      try {
        const ajv = newAjv();
        const schema = JSON.parse(readFileSync(path, "utf8")) as Dict;
        if (!ajv.validateSchema(schema)) throw new Error(ajv.errorsText(ajv.errors));
        this.out(`ok schemas/${basename(path)} (JSON Schema 2020-12)`);
      } catch (error) {
        this.errors.push(`schemas/${basename(path)}: not a valid JSON Schema: ${(error as Error).message}`);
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
    if (doc === null || !this.check(path, doc, "factory.schema.json")) return null;
    return doc as Dict;
  }

  runners(): Set<string> {
    const names = new Set<string>();
    const dir = join(this.root, "runners");
    const files = globStar(dir, listDir(dir), (n) => n.endsWith(".yaml"));
    if (files.length === 0) this.err(dir, "no runners/<name>.yaml found");
    for (const path of files) {
      const doc = this.loadYamlFile(path);
      if (doc !== null && this.check(path, doc, "runner.schema.json")) names.add(basename(path).slice(0, -".yaml".length));
    }
    return names;
  }

  agents(factory: Dict | null, runners: Set<string>): void {
    const byType = new Map<string, Array<[string, string | undefined, string]>>();
    const dir = join(this.root, "agents");
    const files = globStar(dir, listDir(dir), (n) => isDir(join(dir, n)), "agent.md").filter(isFile);
    if (files.length === 0) this.err(dir, "no agents/<name>/agent.md found");
    for (const path of files) {
      const [front] = this.frontMatter(path);
      if (front === null || !this.check(path, front, "agent.schema.json")) continue;
      const name = basename(dirname(path));
      const defaults: Dict = factory?.agentDefaults ?? {};
      const runner = front.runner || defaults.runner;
      if (factory && !runners.has(runner)) this.err(path, `runner '${py(runner)}' has no runners/${py(runner)}.yaml`);
      const list = byType.get(front.agentType) ?? [];
      list.push([name, front.model || defaults.model, path]);
      byType.set(front.agentType, list);
      this.skills(join(dirname(path), "skills"), false);
    }
    for (const t of [...REQUIRED_AGENT_TYPES, ...OPTIONAL_AGENT_TYPES]) {
      const found = byType.get(t) ?? [];
      const required = REQUIRED_AGENT_TYPES.includes(t);
      if (found.length > 1 || (required && found.length === 0)) {
        this.err(
          dir,
          `need ${required ? "exactly" : "at most"} one agent with agentType ${t}, found ${found.length} (${found.map((f) => f[0]).join(", ")})`,
        );
      }
    }
  }

  automations(factory: Dict | null): void {
    const repositories: Array<Dict> = factory?.repositories ?? [];
    const repos = new Set(repositories.map((r) => `${r.owner}/${r.name}`));
    const target = repositories[0] ?? null;
    const dir = join(this.root, "automations");
    const files = globStar(dir, listDir(dir), (n) => isDir(join(dir, n)), "automation.md").filter(isFile);
    if (files.length === 0) this.err(dir, "no automations/<name>/automation.md found");
    for (const path of files) {
      const [front] = this.frontMatter(path);
      if (front === null || !this.check(path, front, "automation.schema.json")) continue;
      if (front.triggers.length !== 1) {
        this.err(path, `need exactly one github issue_assigned trigger per automation, found ${front.triggers.length}`);
      }
      for (const t of front.triggers) {
        for (const r of t.filter.repos) {
          if (factory && !repos.has(r)) this.err(path, `filter repo '${r}' is not in factory.yaml repositories`);
        }
        if (target && !t.filter.repos.includes(`${target.owner}/${target.name}`)) {
          this.err(path, "filter repos must include the target (the first factory.yaml repository)");
        }
      }
    }
  }

  skills(base: string, required = true): void {
    const dirs = globStar(base, listDir(base), (n) => isDir(join(base, n)));
    if (required && dirs.length === 0) this.err(base, "no skills found");
    for (const d of dirs) {
      const path = join(d, "SKILL.md");
      if (!isFile(path)) {
        this.err(d, "missing SKILL.md");
        continue;
      }
      const [front] = this.frontMatter(path);
      if (front === null || !this.check(path, front, "skill.schema.json")) continue;
      if (front.name !== basename(d)) this.err(path, `name '${front.name}' does not match directory '${basename(d)}'`);
    }
  }

  policies(): void {
    const dir = join(this.root, "policies");
    // shell pattern *.y*ml
    for (const path of globStar(dir, listDir(dir), (n) => /^.*\.y.*ml$/.test(n))) {
      const doc = this.loadYamlFile(path);
      if (doc !== null) this.check(path, doc, "policy.schema.json");
    }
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

  /** messages/ and prompts/: every file compiles and registers known events, and every event has exactly one handler. */
  templates(): void {
    for (const sub of TEMPLATE_DIRS) {
      const base = join(this.root, sub);
      for (const file of listDir(base).filter((n) => !n.startsWith(".") && !n.endsWith(".tsx"))) {
        this.err(join(base, file), `not a template: ${sub}/ holds only .tsx files`);
      }
    }
    const { errors, files } = loadHandlers(this.root);
    this.errors.push(...errors); // already "<dir>/<file>: problem" or a definition-wide line
    for (const rel of files) {
      this.checked += 1;
      this.out(`ok ${rel} (template)`);
    }
  }

  /** `name` in factory.yaml, once run() has read it. */
  factoryName: string | null = null;
  /** `chat` in factory.yaml, once run() has read it. */
  chat = false;

  run(): number {
    this.schemas();
    const factory = this.factory();
    this.factoryName = typeof factory?.name === "string" ? factory.name : null;
    this.chat = factory?.chat === true;
    const runners = this.runners();
    this.agents(factory, runners);
    this.automations(factory);
    this.skills(join(this.root, "skills"));
    for (const name of STEP_SKILLS) {
      if (!isFile(join(this.root, "skills", name, "SKILL.md"))) {
        this.err(join(this.root, "skills", name), `missing: every definition needs the '${name}' step skill`);
      }
    }
    this.policies();
    this.templates();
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
export function main(argv: Array<string>, io: Io = { out: (l) => void process.stdout.write(l + "\n"), err: (l) => void process.stderr.write(l + "\n") }): number {
  if (argv.length !== 1 || !isDir(argv[0]!)) {
    io.err("usage: validate DIR");
    return 2;
  }
  const dir = resolve(argv[0]!);
  const defs = isFile(join(dir, "factory.yaml")) ? [] : globStar(dir, listDir(dir), (n) => isFile(join(dir, n, "factory.yaml")));
  // One definition, or a directory without any: the checker reports what is missing.
  if (defs.length === 0) return new Checker(dir, io.out, io.err).run();
  let code = 0;
  const names = new Map<string, string>();
  const chatDefs: Array<string> = [];
  for (const def of defs) {
    const rel = relative(dir, def);
    io.out(`definition ${rel}`);
    const checker = new Checker(def, io.out, io.err);
    code = Math.max(code, checker.run());
    if (checker.chat) chatDefs.push(rel);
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
    if (chatDefs.length === 0) {
      io.err("INVALID no definition sets chat: true; set it in one factory.yaml");
      code = 1;
    } else if (chatDefs.length > 1) {
      io.err(`INVALID more than one definition sets chat: true (${chatDefs.join(", ")}); set it in only one factory.yaml`);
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
