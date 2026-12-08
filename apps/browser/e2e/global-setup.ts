import { readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

import { DATA_DIR } from "./world";

/** The data directory and the per-worker ones next to it (`<name>-0`, `<name>-1`, ... as `workerDataDir` names them). */
function dataDirs(): Array<string> {
  const parent = dirname(DATA_DIR);
  const prefix = `${basename(DATA_DIR)}-`;
  const isWorkerDir = (name: string): boolean => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length));
  return [
    DATA_DIR,
    ...readdirSync(parent)
      .filter(isWorkerDir)
      .map((name) => join(parent, name)),
  ];
}

/**
 * Removes the data directories this run wrote (world.ts), temp files included, when the Playwright process exits. That is
 * after Playwright has stopped the web servers, so no server writes into a removed directory. It removes every worker
 * directory that exists, not the first `workers`: `--workers=1` still starts one server per configured worker. Global setup
 * runs in the main process only, so the workers do not register the removal. Only directories under the system temp
 * directory are removed: an E2E_DATA_DIR elsewhere is not the suite's to delete.
 */
export default function globalSetup(): void {
  process.on("exit", () => {
    const root = resolve(tmpdir()) + sep;
    for (const dir of dataDirs()) {
      if (resolve(dir).startsWith(root)) rmSync(dir, { recursive: true, force: true });
    }
  });
}
