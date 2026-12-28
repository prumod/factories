import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse, stringify } from "yaml";

type Dict = Record<string, any>;

export const WARP_EXAMPLES = {
  repository: "https://github.com/warpdotdev/warp-factory-examples",
  commit: "bcf817ab410f8e418128fdf4bc7ba1213c4ab6a2",
} as const;

export const WARP_ONLY_KEYS = {
  factory: ["alias", "credentialStrategy"],
  workerDefaults: ["workerHost"],
  scorer: ["selfImprovement"],
} as const;

const WARP_AUTH_SOURCES = new Set(["managed", "managedSecret"]);

const without = (value: Dict, keys: ReadonlyArray<string>): Dict =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

const specAuth = (value: Dict): Dict =>
  value.harness?.auth && WARP_AUTH_SOURCES.has(value.harness.auth.source)
    ? { ...value, harness: without(value.harness, ["auth"]) }
    : value;

export function normaliseFactory(factory: Dict): Dict {
  const { schemaVersion: _warpVersion, workerDefaults, ...rest } = without(factory, WARP_ONLY_KEYS.factory);
  return {
    schemaVersion: "0.1",
    ...rest,
    ...(workerDefaults === undefined
      ? {}
      : { workerDefaults: specAuth(without(workerDefaults, WARP_ONLY_KEYS.workerDefaults)) }),
  };
}

export function normaliseWorker(front: Dict): Dict {
  const lowercased =
    typeof front.workerRole === "string" ? { ...front, workerRole: front.workerRole.toLowerCase() } : front;
  return specAuth(lowercased);
}

export function normaliseScorer(front: Dict, slug: string): Dict {
  const rest = without(front, WARP_ONLY_KEYS.scorer);
  return rest.name === undefined ? { name: slug, ...rest } : rest;
}

const FRONT_MATTER = /^---\n([\s\S]*?)\n?---(\n|$)/;

function rewriteFrontMatter(path: string, edit: (front: Dict) => Dict): void {
  const text = readFileSync(path, "utf8");
  const match = FRONT_MATTER.exec(text);
  if (!match) throw new Error(`${path}: no front matter`);
  writeFileSync(path, `---\n${stringify(edit(parse(match[1] ?? "") ?? {}))}---\n${text.slice(match[0].length)}`);
}

const isDirectory = (path: string): boolean => existsSync(path) && statSync(path).isDirectory();

const subdirectories = (directory: string): Array<string> =>
  isDirectory(directory) ? readdirSync(directory).filter((name) => isDirectory(join(directory, name))) : [];

function rewriteFolder(root: string, folder: string, file: string, edit: (path: string, slug: string) => void): void {
  subdirectories(join(root, folder)).forEach((slug) => edit(join(root, folder, slug, file), slug));
}

export function normaliseTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  cpSync(from, to, { recursive: true });
  const factory = join(to, "factory.yaml");
  writeFileSync(factory, stringify(normaliseFactory(parse(readFileSync(factory, "utf8")))));
  rewriteFolder(to, "workers", "worker.md", (file) => rewriteFrontMatter(file, normaliseWorker));
  rewriteFolder(to, "scorers", "scorer.md", (file, slug) =>
    rewriteFrontMatter(file, (front) => normaliseScorer(front, slug)),
  );
}

if (process.argv[1] !== undefined && import.meta.filename === process.argv[1]) {
  const [from, to] = process.argv.slice(2);
  if (!from || !to) throw new Error(`usage: ${basename(process.argv[1])} <examples dir> <output dir>`);
  subdirectories(from).forEach((name) => normaliseTree(join(from, name), join(to, name)));
}
