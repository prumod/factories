import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { sep } from "node:path";

import type { FullConfig } from "@playwright/test";

import { DATA_DIR, workerDataDir } from "./world";

/**
 * Removes the data directories this run wrote (world.ts), temp files included, when the Playwright process exits. That is
 * after Playwright has stopped the web servers, so no server writes into a removed directory. Global setup runs in the
 * main process only, so the workers do not register the removal. Only directories under the system temp directory are
 * removed: an E2E_DATA_DIR elsewhere is not the suite's to delete.
 */
export default function globalSetup(config: FullConfig): void {
  process.on("exit", () => {
    const dirs = [DATA_DIR];
    for (let index = 0; index < config.workers; index++) dirs.push(workerDataDir(index));
    for (const dir of dirs) {
      if (dir.startsWith(tmpdir() + sep)) rmSync(dir, { recursive: true, force: true });
    }
  });
}
