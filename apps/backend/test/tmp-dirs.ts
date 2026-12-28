import { AsyncLocalStorage } from "node:async_hooks";
import { rmSync } from "node:fs";

const fileDirs: Array<string> = [];
const testDirs = new AsyncLocalStorage<Array<string>>();

export function trackTmpDir(dir: string): string {
  (testDirs.getStore() ?? fileDirs).push(dir);
  return dir;
}

function remove(dirs: Array<string>): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

export async function withTestTmpDirs(runTest: () => Promise<void>): Promise<void> {
  const dirs: Array<string> = [];
  try {
    await testDirs.run(dirs, runTest);
  } finally {
    remove(dirs);
  }
}

export function removeFileTmpDirs(): void {
  remove(fileDirs.splice(0));
}
