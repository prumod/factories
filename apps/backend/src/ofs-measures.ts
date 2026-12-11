import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { parse } from "yaml";

import type { Dict } from "./config.js";
import { checkOfsSchema } from "./ofs-schema.js";
import { isDir, isFile } from "./paths.js";

/**
 * Spec features that only measure or notify (scorers, benchmarks, webhooks, integrations). The factory validates
 * them at load and shows each as "not running yet": the path of each file that holds one, by the feature's name.
 */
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

function checkSuite(coreDir: string, root: string, slug: string): Array<string> {
  const folder = join(root, "benchmarks", slug);
  const suiteFile = join(folder, "suite.yaml");
  if (!isFile(suiteFile)) throw new Error(`benchmarks/${slug}: suite.yaml is missing`);
  const suite = readYaml(coreDir, "benchmark-suite.schema.json", suiteFile);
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

function benchmarkFiles(coreDir: string, root: string): Array<string> {
  const dir = join(root, "benchmarks");
  if (!isDir(dir)) return [];
  return readdirSync(dir)
    .filter((name) => !name.startsWith(".") && isDir(join(dir, name)))
    .sort()
    .flatMap((slug) => checkSuite(coreDir, root, slug));
}

function webhookFiles(coreDir: string, root: string): Array<string> {
  const files = yamlFilesIn(join(root, "webhooks"));
  for (const file of files) readYaml(coreDir, "webhook.schema.json", file);
  return files;
}

/** Validate the webhooks and benchmarks of a definition and list every file of a feature that does not run yet. */
export function readNotRunningYet(
  coreDir: string,
  root: string,
  { integrations, scorerFiles }: { integrations: ReadonlyArray<unknown>; scorerFiles: ReadonlyArray<string> },
): NotRunningYet {
  const feature =
    (name: string) =>
    (file: string): [string, string] => [relative(root, file), name];
  const factoryFile: Array<[string, string]> = integrations.length === 0 ? [] : [["factory.yaml", "integrations"]];
  return new Map([
    ...factoryFile,
    ...scorerFiles.map(feature("scorer")),
    ...benchmarkFiles(coreDir, root).map(feature("benchmark")),
    ...webhookFiles(coreDir, root).map(feature("webhook")),
  ]);
}
