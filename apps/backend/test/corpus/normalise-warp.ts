/**
 * Turns one of Warp's example factories (warpdotdev/warp-factory-examples, `v1alpha1`, Warp's dialect) into an
 * Open Factory Spec 0.1 tree, so the conformance corpus can load it. `README.md` in this folder says what each rule
 * does and why. The rules change keys and nothing else: every other file, and every prompt, is copied byte for byte,
 * so a normalised example says what Warp's example said.
 *
 * Run it by hand: `bun apps/backend/test/corpus/normalise-warp.ts <examples dir> <output dir>`.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse, stringify } from "yaml";

type Dict = Record<string, any>;

/** Where the pinned source comes from. `ofs-corpus.test.ts` hashes the vendored files and names this commit. */
export const WARP_EXAMPLES = {
  repository: "https://github.com/warpdotdev/warp-factory-examples",
  commit: "bcf817ab410f8e418128fdf4bc7ba1213c4ab6a2",
} as const;

/** Keys that exist only in Warp's `v1alpha1` dialect: the spec's schemas have no place for them. */
export const WARP_ONLY_KEYS = {
  factory: ["alias", "credentialStrategy"],
  workerDefaults: ["workerHost"],
  scorer: ["selfImprovement"],
} as const;

/** The only values the spec gives `harness.auth.source`; Warp's dialect adds `managed` and `managedSecret`. */
const SPEC_AUTH_SOURCES = new Set(["secret", "environment"]);

const without = (value: Dict, keys: ReadonlyArray<string>): Dict =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

/** A harness whose `auth` names a source the spec does not have loses that `auth`; the rest of the harness stays. */
const specAuth = (value: Dict): Dict =>
  value.harness?.auth && !SPEC_AUTH_SOURCES.has(value.harness.auth.source)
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

/** Warp's scorer files take their identity from the folder; the spec wants a `name`. */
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

/** Rewrite `<root>/<folder>/<slug>/<file>` for every slug that has one. */
function rewriteFolder(root: string, folder: string, file: string, edit: (path: string, slug: string) => void): void {
  subdirectories(join(root, folder)).forEach((slug) => edit(join(root, folder, slug, file), slug));
}

/** Copy the example tree at `from` to `to` and rewrite the files whose keys differ from the spec's. */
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
