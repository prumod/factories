import { readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

import { DATA_DIR } from "./world";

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

export default function globalSetup(): void {
  process.on("exit", () => {
    const root = resolve(tmpdir()) + sep;
    for (const dir of dataDirs()) {
      if (resolve(dir).startsWith(root)) rmSync(dir, { recursive: true, force: true });
    }
  });
}
