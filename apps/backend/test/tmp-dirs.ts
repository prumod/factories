/**
 * The temp directories the tests make with tmp() (fakes.ts). No vitest import here: the E2E server
 * (test/e2e/server.ts) runs under plain Node and loads fakes.ts.
 * remove-tmp-dirs.ts (a Vitest setup file) deletes them when each test file ends.
 */
import { rmSync } from "node:fs";

const dirs: Array<string> = [];

export function trackTmpDir(dir: string): string {
  dirs.push(dir);
  return dir;
}

export function removeTmpDirs(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
