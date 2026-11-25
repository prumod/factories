import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import { main } from "../src/validate.js";
import { DEF, LEGACY_DEF } from "./definition-paths.js";
import { trackTmpDir } from "./tmp-dirs.js";

export { DEF, LEGACY_DEF };

/** The core directory (apps/backend). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** The repo root: the bun workspace root, which holds the definition, scripts/ and deploy/. */
export const REPO = resolve(ROOT, "..", "..");
/** This repo's factory definitions, one per subdirectory. */
export const DEFINITIONS = join(REPO, "definitions");
/** The definition this repo ships under definitions/factory-test (v1alpha1 until the cutover). */
export const SHIPPED_DEF = join(DEFINITIONS, "factory-test");
/** Its redaction policy (new Redactor(REDACTION)). */
export const REDACTION = join(DEF, "policies", "redaction.yaml");
export const DEFINITION = ["factory.yaml", "workers", "stages", "automations", "runners", "skills", "policies"];
const LEGACY_DEFINITION = ["factory.yaml", "agents", "automations", "runners", "skills", "policies", "messages", "prompts"];
export const AUTOMATION = "automations/issue-assigned/automation.md";

/** A fresh empty directory (the equivalent of pytest's tmp_path). */
export function tmpPath(): string {
  return trackTmpDir(mkdtempSync(join(tmpdir(), "factory-test-")));
}

/** A copy of a definition (the v1alpha2 test definition unless `src` says another). */
export function copyDefinition(dest: string = tmpPath(), src: string = DEF): string {
  const names = src === DEF ? DEFINITION : LEGACY_DEFINITION;
  for (const name of names) cpSync(join(src, name), join(dest, name), { recursive: true });
  return dest;
}

/** A copy of the frozen v1alpha1 snapshot (see LEGACY_DEF). */
export function copyLegacyDefinition(dest: string = tmpPath()): string {
  return copyDefinition(dest, LEGACY_DEF);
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
  const out: string[] = [];
  const err: string[] = [];
  const returncode = main([dir], { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { returncode, stdout: out.map((l) => l + "\n").join(""), stderr: err.map((l) => l + "\n").join("") };
}
