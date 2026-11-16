import type { Run } from "../src/db.js";
import type { Context } from "../src/template.js";

/** A run with only the fields templates read; everything else is absent on purpose. */
export function runWith(fields: Partial<Run>): Run {
  return { id: "r-7f3a", fix_attempts: 0, plan: null, verdict: null, feedback: null, ...fields } as Run;
}

export function ctxWith(fields: Partial<Run>, maxFixAttempts = 3): Context {
  return { run: runWith(fields), maxFixAttempts };
}

import { readFileSync } from "node:fs";

/** The expected Markdown in test/golden/<name>.md, without its final newline. */
export function golden(name: string): string {
  return readFileSync(new URL(`./golden/${name}.md`, import.meta.url), "utf-8").replace(/\n$/, "");
}
