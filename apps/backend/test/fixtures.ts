import type { Run } from "../src/db.js";

export function runWith(fields: Partial<Run>): Run {
  return { id: "r-7f3a", fix_attempts: 0, plan: null, verdict: null, feedback: null, ...fields } as Run;
}

import { readFileSync } from "node:fs";

export function golden(name: string): string {
  return readFileSync(new URL(`./golden/${name}.md`, import.meta.url), "utf8").replace(/\n$/, "");
}
