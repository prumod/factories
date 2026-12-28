import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { parse } from "yaml";

import type { Dict } from "./config.js";
import { checkOfsSchema } from "./ofs-schema.js";
import { isDir, isFile } from "./paths.js";

export type NotRunningYet = ReadonlyMap<string, string>;

function readYaml(coreDir: string, schema: string, file: string): Dict {
  let value: unknown;
  try {
    value = parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: invalid YAML: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  return checkOfsSchema(coreDir, schema, file, value);
}

function yamlFilesIn(dir: string): Array<string> {
  if (!isDir(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".yaml") && isFile(join(dir, name)))
    .sort()
    .map((name) => join(dir, name));
}

interface Known {
  workers: ReadonlySet<string>;
  stages: ReadonlySet<string>;
  suiteNames: Map<string, string>;
}

function checkSuiteNames(root: string, suiteFile: string, suite: Dict, known: Known): void {
  const owner = known.suiteNames.get(suite.name);
  if (owner !== undefined)
    throw new Error(`${suiteFile}: suite name '${suite.name}' is already used by ${relative(root, owner)}`);
  known.suiteNames.set(suite.name, suiteFile);
  if (suite.stage !== undefined && !known.stages.has(suite.stage))
    throw new Error(`${suiteFile}: stage '${suite.stage}' is not a Stage of the Blueprint`);
  if (suite.worker !== undefined && !known.workers.has(suite.worker))
    throw new Error(`${suiteFile}: worker '${suite.worker}' is not a Worker of the definition`);
  const configurations: ReadonlyArray<Dict> = suite.configurations ?? [];
  configurations.forEach(({ name, workers }, index) => {
    if (configurations.findIndex((other) => other.name === name) !== index)
      throw new Error(`${suiteFile}: configuration name '${name}' is used twice`);
    for (const { worker } of workers ?? []) {
      if (!known.workers.has(worker))
        throw new Error(`${suiteFile}: configuration '${name}' names unknown worker '${worker}'`);
    }
  });
}

function checkSuite(coreDir: string, root: string, slug: string, known: Known): Array<string> {
  const folder = join(root, "benchmarks", slug);
  const suiteFile = join(folder, "suite.yaml");
  if (!isFile(suiteFile)) throw new Error(`benchmarks/${slug}: suite.yaml is missing`);
  const suite = readYaml(coreDir, "benchmark-suite.schema.json", suiteFile);
  checkSuiteNames(root, suiteFile, suite, known);
  const taskFiles = yamlFilesIn(join(folder, "tasks"));
  for (const task of suite.tasks ?? []) {
    if (!taskFiles.includes(join(folder, "tasks", `${task}.yaml`)))
      throw new Error(`${suiteFile}: task '${task}' has no benchmarks/${slug}/tasks/${task}.yaml`);
  }
  const listed = new Set<string>(suite.tasks ?? []);
  const unlisted = taskFiles.find((file) => !listed.has(basename(file, ".yaml")));
  if (unlisted) {
    throw new Error(
      `${suiteFile}: task '${basename(unlisted, ".yaml")}' (tasks/${basename(unlisted)}) is not listed in tasks`,
    );
  }
  for (const file of taskFiles) readYaml(coreDir, "benchmark-task.schema.json", file);
  return [suiteFile, ...taskFiles];
}

function benchmarkFiles(coreDir: string, root: string, known: Known): Array<string> {
  const dir = join(root, "benchmarks");
  if (!isDir(dir)) return [];
  return readdirSync(dir)
    .filter((name) => !name.startsWith(".") && isDir(join(dir, name)))
    .sort()
    .flatMap((slug) => checkSuite(coreDir, root, slug, known));
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
]);

function checkDeliveryHeader(file: string, webhook: Dict): void {
  const header = webhook.deliveryIdHeader;
  if (header === undefined) return;
  if (!HEADER_NAME.test(header))
    throw new Error(`${file}: deliveryIdHeader '${header}' is not a valid HTTP header name`);
  if (CREDENTIAL_HEADERS.has(header.toLowerCase()))
    throw new Error(`${file}: deliveryIdHeader '${header}' names a credential-bearing header`);
}

function webhookFiles(coreDir: string, root: string): Array<string> {
  const files = yamlFilesIn(join(root, "webhooks"));
  for (const file of files) checkDeliveryHeader(file, readYaml(coreDir, "webhook.schema.json", file));
  return files;
}

export function readNotRunningYet(
  coreDir: string,
  root: string,
  {
    integrations,
    scorerFiles,
    workers,
    stages,
  }: {
    integrations: ReadonlyArray<unknown>;
    scorerFiles: ReadonlyArray<string>;
    workers: ReadonlySet<string>;
    stages: ReadonlySet<string>;
  },
): NotRunningYet {
  const feature =
    (name: string) =>
    (file: string): [string, string] => [relative(root, file), name];
  const factoryFile: Array<[string, string]> = integrations.length === 0 ? [] : [["factory.yaml", "integrations"]];
  return new Map([
    ...factoryFile,
    ...scorerFiles.map(feature("scorer")),
    ...benchmarkFiles(coreDir, root, { workers, stages, suiteNames: new Map() }).map(feature("benchmark")),
    ...webhookFiles(coreDir, root).map(feature("webhook")),
  ]);
}
