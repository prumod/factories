import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import { main } from "../src/validate.js";
import { trackTmpDir } from "./tmp-dirs.js";

/** The core directory (apps/backend). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** The repo root: the bun workspace root, which holds the definition, scripts/ and deploy/. */
export const REPO = resolve(ROOT, "..", "..");
/** This repo's factory definitions, one per subdirectory. */
export const DEFINITIONS = join(REPO, "definitions");
/** The factory-test definition: the one most tests load. */
export const DEF = join(DEFINITIONS, "factory-test");
/** Its redaction policy (new Redactor(REDACTION)). */
export const REDACTION = join(DEF, "policies", "redaction.yaml");
export const DEFINITION = ["factory.yaml", "agents", "automations", "runners", "skills", "policies", "messages", "prompts"];
export const AUTOMATION = "automations/issue-assigned/automation.md";

/** A fresh empty directory (the equivalent of pytest's tmp_path). */
export function tmpPath(): string {
  return trackTmpDir(mkdtempSync(join(tmpdir(), "factory-test-")));
}

export function copyDefinition(dest: string = tmpPath()): string {
  for (const name of DEFINITION) cpSync(join(DEF, name), join(dest, name), { recursive: true });
  return dest;
}

export function read(path: string): string {
  return readFileSync(path, "utf-8");
}

export function write(path: string, text: string): void {
  writeFileSync(path, text);
}

export function edit(path: string, old: string, replacement: string): void {
  const text = read(path);
  expect(text).toContain(old);
  write(path, text.replace(old, () => replacement));
}

export interface Result {
  returncode: number;
  stdout: string;
  stderr: string;
}

/** Run the TypeScript validator on a definition directory. */
export function validate(dir: string): Result {
  const out: Array<string> = [];
  const err: Array<string> = [];
  const returncode = main([dir], { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { returncode, stdout: out.map((l) => l + "\n").join(""), stderr: err.map((l) => l + "\n").join("") };
}
