import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";

/**
 * Learning tests for the Open Factory Spec 0.1 JSON Schemas, vendored unedited in
 * `schemas/open-factory-spec/` (see its README for the upstream repository and commit). They state what the
 * published schemas do, so the definition loader (#328) and its overlay of our own keys build on facts, and a
 * schema that changes upstream is noticed when the vendored copy is replaced. They read only the vendored files.
 */

type Json = Record<string, unknown>;

const SCHEMA_DIR = fileURLToPath(new URL("../schemas/open-factory-spec/", import.meta.url));
const DOCS_ROOT = fileURLToPath(new URL("./open-factory-spec/", import.meta.url));

const SCHEMA_NAMES = [
  "common",
  "factory",
  "worker",
  "automation",
  "runner",
  "scorer",
  "webhook",
  "benchmark-suite",
  "benchmark-task",
] as const;
type SchemaName = (typeof SCHEMA_NAMES)[number];

/** The vendored files, by SHA-256: a hand edit (even whitespace) fails the first test below. */
const VENDORED_SHA256: Record<string, string> = {
  [join(SCHEMA_DIR, "LICENSE")]: "b6686c85488c50963919885a98bb86ad7e10fe1b60139b98149fe9fad488c7c8",
  [join(SCHEMA_DIR, "automation.schema.json")]: "e292e3958712fbc5650ffd18fb6f52c989632c4c3afef52f38152f685c688ef8",
  [join(SCHEMA_DIR, "benchmark-suite.schema.json")]: "ef4b29f21bce74b49e14ec7ce99810e2ac2a72672034926edb502370004748ac",
  [join(SCHEMA_DIR, "benchmark-task.schema.json")]: "1f8dc601132dfc98ed430d9947306998ddb8ba9ba062d7cd6c53d5f197fa6bde",
  [join(SCHEMA_DIR, "common.schema.json")]: "77ca7b0d4ea893adf5a063f88fcd2f35a5eb89abc5cca7331c205d61db6ea2eb",
  [join(SCHEMA_DIR, "factory.schema.json")]: "836d74e5044362fec82924f6daa0a4f833989e32b9c1155ccd0ada5a6bc9f055",
  [join(SCHEMA_DIR, "runner.schema.json")]: "022657be34568f6f931205b8505e1b5cd6e00926f4a2b6580acc7af7c297b37c",
  [join(SCHEMA_DIR, "scorer.schema.json")]: "6af7ccd3c90ae26cfc002a3b8e54a2baf9638fca9b944e77eb78a15b6a1ef23a",
  [join(SCHEMA_DIR, "webhook.schema.json")]: "30b497f78f45bdd54e565a8ba82036c3ac34d94c3e5057aca673099ca2e32bae",
  [join(SCHEMA_DIR, "worker.schema.json")]: "02e9e1b3ddac777af89c391b5e7acb3e76c97611fd5ea49ef5ddc33855d19a85",
  [join(DOCS_ROOT, "upstream-README.md")]: "a5157fedc401762adf8509c6e5aab2997b1ec7642db9fe3542a85ae95e2a18cb",
  [join(DOCS_ROOT, "docs/automations.md")]: "98445c2ad2290eb8ce9c5cb43494d5bce4821b618ac9661461107360b65be2af",
  [join(DOCS_ROOT, "docs/benchmarks.md")]: "924f443bc5255f8c8f7a9b8fe3d90042ed6a797f50d0e2b8f4fedc2d05b2fe3a",
  [join(DOCS_ROOT, "docs/blueprints.md")]: "df10633caa993b4d906ba451f63d791a3fd01bcedd0ea37ec4d4d7923021905d",
  [join(DOCS_ROOT, "docs/factory.md")]: "3506862cf96bf2c01183835718fe50f7c1f20630913ebf559f761c268844fd04",
  [join(DOCS_ROOT, "docs/runners.md")]: "18a7f6044cf1befb9f83174dea85ae08d12ffb13235bad319efff6c89c37cdea",
  [join(DOCS_ROOT, "docs/scorers.md")]: "ca6d739ee9b687e4292a4a63cba778b019735343b14c9d4229f09d02f7530077",
  [join(DOCS_ROOT, "docs/skills.md")]: "fffc46ce3add0dae3fce8d510879b7f0ea1d0bf51cb72449e5252e6b057ab288",
  [join(DOCS_ROOT, "docs/webhooks.md")]: "5c2858338efc59cdee3257e9b6177acfad7b06fc0a22592d1281b0e0bfee1050",
  [join(DOCS_ROOT, "docs/workers.md")]: "c89a99030b60ed115a0425ed1cd8f98b9125efae9203ba4200b9482f32e5f9f5",
};

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asRecord = (value: unknown, what: string): Json => {
  if (!isRecord(value)) throw new Error(`Fixture failed: ${what} is not an object`);
  return value;
};

const readSchemas = (): Record<string, Json> =>
  Object.fromEntries(
    SCHEMA_NAMES.map((name) => [
      name,
      asRecord(JSON.parse(readFileSync(join(SCHEMA_DIR, `${name}.schema.json`), "utf8")), `${name} schema`),
    ]),
  );

/**
 * The schemas have no `$id` and `$ref` each other as `common.schema.json#/...`; registering each document under its
 * file name makes those references resolve. Ajv strict mode rejects the published schemas, hence `strict: false`.
 */
const buildAjv = (schemas: Record<string, Json>, strict = false): Ajv2020 => {
  const ajv = new Ajv2020({ allErrors: true, strict });
  Object.entries(schemas).forEach(([name, schema]) => ajv.addSchema(schema, `${name}.schema.json`));
  return ajv;
};

const schemas = readSchemas();
const ajv = buildAjv(schemas);

const validatorFor = (name: SchemaName): ValidateFunction => {
  const validate = ajv.getSchema(`${name}.schema.json`);
  if (!validate) throw new Error(`Fixture failed: no schema ${name}`);
  return validate;
};
const accepts = (name: SchemaName, document: unknown): boolean => validatorFor(name)(document);

const baseFactory = (extra: Json = {}): Json => ({
  schemaVersion: "0.1",
  name: "example",
  repositories: [{ owner: "owner", name: "repo" }],
  workerDefaults: { model: "model" },
  ...extra,
});

/** Every object node of a schema, with its JSON pointer-like path and whether it sits in an `if` condition. */
const objectNodes = (
  node: unknown,
  path: string,
  inCondition = false,
): Array<{ path: string; node: Json; inCondition: boolean }> => {
  if (Array.isArray(node)) return node.flatMap((child, index) => objectNodes(child, `${path}/${index}`, inCondition));
  if (!isRecord(node)) return [];
  return [
    { path, node, inCondition },
    ...Object.entries(node).flatMap(([key, child]) =>
      objectNodes(child, `${path}/${key}`, inCondition || key === "if"),
    ),
  ];
};

const allObjectNodes = Object.entries(schemas).flatMap(([name, schema]) => objectNodes(schema, name));

describe("the vendored Open Factory Spec 0.1 schemas", () => {
  test("are byte-identical to the pinned upstream commit", () => {
    const actual = Object.fromEntries(
      Object.keys(VENDORED_SHA256).map((file) => [file, createHash("sha256").update(readFileSync(file)).digest("hex")]),
    );

    expect(actual).toEqual(VENDORED_SHA256);
  });

  test("are exactly nine files, all JSON Schema 2020-12, none with an $id", () => {
    const files = readdirSync(SCHEMA_DIR).filter((file) => file.endsWith(".json"));

    expect(files.sort()).toEqual(SCHEMA_NAMES.map((name) => `${name}.schema.json`).sort());
    expect(Object.values(schemas).map((schema) => schema.$schema)).toEqual(
      SCHEMA_NAMES.map(() => "https://json-schema.org/draft/2020-12/schema"),
    );
    expect(Object.values(schemas).map((schema) => schema.$id)).toEqual(SCHEMA_NAMES.map(() => undefined));
  });

  test("compile under Ajv 2020 when registered by file name, with strict mode off", () => {
    const compiled = SCHEMA_NAMES.map((name) => typeof validatorFor(name));

    expect(compiled).toEqual(SCHEMA_NAMES.map(() => "function"));
  });

  test("are rejected by Ajv strict mode: factory by strictRequired, worker by strictTypes, so a loader must set strict: false", () => {
    // Ajv compiles a schema on first use, so each file gets its own strict instance and its own diagnostic.
    const strictDiagnostic = (name: SchemaName): string => {
      try {
        buildAjv(schemas, true).getSchema(`${name}.schema.json`);
        return "compiles";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };

    expect(strictDiagnostic("common")).toBe("compiles");
    expect(strictDiagnostic("factory")).toMatch(/strictRequired/);
    expect(strictDiagnostic("worker")).toMatch(/strictTypes/);
  });

  test("close every object that defines properties: additionalProperties false, and only x- keys open", () => {
    // A defining object lists `properties` and states its `type` or `additionalProperties`; the constraint-only
    // fragments inside if/then/allOf/oneOf restate `properties` without either and are not definitions.
    const defining = allObjectNodes.filter(
      ({ node }) => isRecord(node.properties) && (node.type !== undefined || node.additionalProperties !== undefined),
    );
    // Each defining object accepts exactly the `x-` extension keys, with any value: no other pattern widens it.
    const notStrict = defining.filter(
      ({ node }) =>
        node.additionalProperties !== false || JSON.stringify(node.patternProperties) !== JSON.stringify({ "^x-": {} }),
    );

    expect(defining).toHaveLength(39);
    expect(notStrict.map(({ path }) => path)).toEqual([]);
  });

  test("leave only trigger.filter open: no other object accepts arbitrary keys without a value schema", () => {
    const open = allObjectNodes.filter(
      ({ node, inCondition }) =>
        !inCondition &&
        node.type === "object" &&
        (node.additionalProperties === undefined || node.additionalProperties === true),
    );

    expect(open.map(({ path }) => path)).toEqual(["automation/$defs/trigger/properties/filter"]);
  });

  test("accept any key and any value in an automation's trigger filter", () => {
    const automationWith = (filter: unknown): Json => ({
      displayName: "Filtered",
      triggers: [{ provider: "github", event: "issue_labeled", filter }],
    });
    const filters = [
      { repos: ["acme-eng/storefront"], labels: { in: ["factory-ready"] } },
      { runtimeDefinedKey: "text", another_key: 42, "kebab-key": true },
      { nested: { deeper: [1, { anything: null }] }, "x-extension": [] },
    ];

    expect(filters.map((filter) => accepts("automation", automationWith(filter)))).toEqual(filters.map(() => true));
  });

  test("reject a plain unknown key and accept an x- key, at the root and nested", () => {
    expect(accepts("factory", baseFactory({ protected_paths: [] }))).toBe(false);
    expect(accepts("factory", baseFactory({ workerDefaults: { model: "model", testCommand: "bun test" } }))).toBe(
      false,
    );
    expect(accepts("factory", baseFactory({ "x-extension": { anything: 1 } }))).toBe(true);
    expect(accepts("factory", baseFactory({ workerDefaults: { model: "model", "x-testCommand": "bun test" } }))).toBe(
      true,
    );
  });
});

describe("the spec's own documentation examples", () => {
  /** A fenced snippet of the spec's README or docs; `kind` is the schema its file is checked against. */
  type Snippet = { source: string; kind: SchemaName | "skill"; document: unknown };

  const BLUEPRINT_FRAGMENTS = new Set(["docs/blueprints.md:14", "upstream-README.md:88"]);
  const FENCE = /```(yaml|markdown)\n([\s\S]*?)```/g;
  const FRONT_MATTER = /^---\n([\s\S]*?)\n?---[ \t]*(?:\n[\s\S]*)?$/;

  const markdownFiles = [
    "upstream-README.md",
    ...readdirSync(join(DOCS_ROOT, "docs")).map((file) => `docs/${file}`),
  ].sort();

  const kindOfYaml = (document: Json): SchemaName => {
    if (document.schemaVersion || document.blueprint) return "factory";
    if (document.platform) return "runner";
    if (document.authMode) return "webhook";
    if (document.tasks && document.configurations) return "benchmark-suite";
    if (document.successCriteria) return "benchmark-task";
    throw new Error(`Fixture failed: a yaml snippet of no known kind: ${JSON.stringify(document)}`);
  };

  const kindOfFrontMatter = (file: string): SchemaName | "skill" => {
    if (file.endsWith("automations.md")) return "automation";
    if (file.endsWith("workers.md")) return "worker";
    if (file.endsWith("scorers.md")) return "scorer";
    if (file.endsWith("skills.md")) return "skill";
    throw new Error(`Fixture failed: a markdown snippet of no known kind in ${file}`);
  };

  const snippetsOf = (file: string): Array<Snippet> => {
    const text = readFileSync(join(DOCS_ROOT, file), "utf8");
    return [...text.matchAll(FENCE)].map((match) => {
      const [, language, body = ""] = match;
      const source = `${file}:${text.slice(0, match.index).split("\n").length}`;
      if (language === "markdown") {
        const frontMatter = FRONT_MATTER.exec(body)?.[1] ?? "";
        return {
          source,
          kind: kindOfFrontMatter(file),
          document: asRecord(parse(frontMatter, { uniqueKeys: true }), source),
        };
      }
      const document = asRecord(parse(body, { uniqueKeys: true }), source);
      const kind = kindOfYaml(document);
      // The two blueprint snippets are fragments of factory.yaml: merge each whole fragment into a minimal factory.
      // Any other snippet is validated as parsed.
      const complete = BLUEPRINT_FRAGMENTS.has(source) ? baseFactory(document) : document;
      return { source, kind, document: complete };
    });
  };

  const snippets = markdownFiles.flatMap(snippetsOf);

  test("are eleven snippets, ten of them files that a schema covers (a skill has none)", () => {
    expect(snippets.map(({ source, kind }) => `${source} ${kind}`)).toEqual([
      "docs/automations.md:13 automation",
      "docs/benchmarks.md:16 benchmark-suite",
      "docs/benchmarks.md:39 benchmark-task",
      "docs/blueprints.md:14 factory",
      "docs/factory.md:13 factory",
      "docs/runners.md:13 runner",
      "docs/scorers.md:13 scorer",
      "docs/skills.md:13 skill",
      "docs/webhooks.md:13 webhook",
      "docs/workers.md:13 worker",
      "upstream-README.md:88 factory",
    ]);
  });

  test("all validate against the schema of their kind", () => {
    const failed = snippets.flatMap(({ source, kind, document }) =>
      kind === "skill" || accepts(kind, document) ? [] : [{ source, errors: validatorFor(kind).errors }],
    );

    expect(failed).toEqual([]);
  });
});
