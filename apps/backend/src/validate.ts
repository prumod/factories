/**
 * Schema-check every file of a factory definition (Open Factory Spec 0.1).
 *
 * Usage: node dist/src/validate.js DIR. DIR is one definition when it holds factory.yaml (with workers/,
 * stages/, automations/, runners/, skills/, policies/ and optional stakes/); otherwise every subdirectory of
 * DIR that holds factory.yaml is one, and their factory names must differ. The JSON Schemas are the
 * core's (schemas/ in the core directory). Prints one line per checked file to stdout and every
 * problem to stderr. Exit 0 when all files are valid, 1 otherwise, 2 on bad usage.
 */
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { YAMLParseError } from "yaml";

import { FRONT_MATTER, loadYaml } from "./config.js";
import type { Dict } from "./config.js";
import { readOfsDefinition } from "./ofs-definition.js";
import { codepointCompare, findCoreDir, globStar, isDir, isFile } from "./paths.js";
import { readStakes, STAKE_SCHEMA } from "./stakes.js";

// ajv-formats is CommonJS: under NodeNext its default import is the module object.
const addFormats = addFormatsModule.default;
const CORE = findCoreDir();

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
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
      continue;
    }
    if (x !== y) return x < y ? -1 : 1;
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

  policies(): void {
    const dir = join(this.root, "policies");
    for (const path of globStar(dir, listDir(dir), (n) => /^.*\.y.*ml$/.test(n))) {
      const doc = this.loadYamlFile(path);
      if (doc !== null) this.check(path, doc, "policy.schema.json");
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
  run(): number {
    const path = join(this.root, "factory.yaml");
    if (!isFile(path)) this.err(path, "missing");
    else {
      try {
        const definition = readOfsDefinition(this.root, CORE, readFileSync(path, "utf8"));
        this.factoryName = definition.raw.name;
        this.out("ok factory.yaml (Open Factory Spec 0.1)");
        this.policies();
        this.skills(join(this.root, "skills"));
        for (const worker of definition.workers.values()) this.skills(join(worker.path, "..", "skills"));
        this.stakes();
      } catch (error) {
        this.errOut(`INVALID ${(error as Error).message}`);
        return 1;
      }
    }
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
  for (const def of defs) {
    const rel = relative(dir, def);
    io.out(`definition ${rel}`);
    const checker = new Checker(def, io.out, io.err);
    code = Math.max(code, checker.run());
    const name = checker.factoryName;
    if (name === null) continue;
    const other = names.get(name);
    if (other) {
      io.err(`INVALID ${def}: factory name '${name}' is also used by ${other}`);
      code = 1;
    }
    names.set(name, def);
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
