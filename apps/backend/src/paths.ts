import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The core directory (apps/backend): the closest parent of this module that holds package.json (src/ or dist/src/ below it). */
export function findCoreDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("cannot find the core directory (no package.json above this module)");
    dir = parent;
  }
}

/** The repo root: the closest parent of the core directory (FACTORY_HOME, else findCoreDir()) that holds the workspace's bun.lock. */
export function repoRoot(coreDir: string = process.env.FACTORY_HOME ?? findCoreDir()): string {
  let dir = resolve(coreDir);
  for (;;) {
    if (existsSync(join(dir, "bun.lock"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`cannot find the repo root (no bun.lock above ${coreDir})`);
    dir = parent;
  }
}

/** The directory of factory definitions, one per subdirectory: FACTORY_DEFINITIONS_DIR, else definitions/ in the repo root. */
export function defaultDefinitionsDir(): string {
  return process.env.FACTORY_DEFINITIONS_DIR || join(repoRoot(), "definitions");
}

export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Entries of `base` that a shell `*` matches (no dotfiles), as full paths sorted like Python's
 * sorted(glob.glob(...)). With `suffix` the paths are base/<name>/suffix, like Python glob of base, star, suffix.
 */
export function globStar(
  base: string,
  names: Array<string>,
  accept: (name: string) => boolean = () => true,
  suffix = "",
): Array<string> {
  return names
    .filter((n) => !n.startsWith(".") && accept(n))
    .map((n) => join(base, n, suffix))
    .sort(codepointCompare);
}

export function codepointCompare(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}
