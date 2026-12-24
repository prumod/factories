import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function findCoreDir(): string {
  let dir = import.meta.dirname;
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("cannot find the core directory (no package.json above this module)");
    dir = parent;
  }
}

export function repoRoot(coreDir: string = process.env.FACTORY_HOME ?? findCoreDir()): string {
  let dir = resolve(coreDir);
  for (;;) {
    if (existsSync(join(dir, "bun.lock"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`cannot find the repo root (no bun.lock above ${coreDir})`);
    dir = parent;
  }
}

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

export function globStar(
  base: string,
  names: Array<string>,
  accept: (name: string) => boolean = () => true,
  suffix = "",
): Array<string> {
  return names.flatMap((n) => (!n.startsWith(".") && accept(n) ? [join(base, n, suffix)] : [])).sort(codepointCompare);
}

export function codepointCompare(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}
