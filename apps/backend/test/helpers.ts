import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect } from "vitest";

import type { Hono } from "hono";

import { listen } from "../src/api.js";
import { main } from "../src/validate.js";
import { DEF } from "./definition-paths.js";
import { trackTmpDir } from "./tmp-dirs.js";

export { DEF };

/** The core directory (apps/backend). */
export const ROOT = resolve(import.meta.dirname, "..");
/** The repo root: the bun workspace root, which holds the definition, scripts/ and deploy/. */
export const REPO = resolve(ROOT, "..", "..");
/** This repo's factory definitions, one per subdirectory. */
export const DEFINITIONS = join(REPO, "definitions");
/** The definition this repo ships under definitions/factory-test. */
export const SHIPPED_DEF = join(DEFINITIONS, "factory-test");
/** Its redaction policy (new Redactor(REDACTION)). */
export const REDACTION = join(DEF, "policies", "redaction.yaml");
export const DEFINITION = ["factory.yaml", "workers", "stages", "automations", "runners", "skills", "policies"];
export const AUTOMATION = "automations/issue-assigned/automation.md";

/**
 * A server already listening on a free port of 127.0.0.1, which answers through the app `handle` sets.
 * The dashboard must know its public URL before it is built, so the port is bound first and the app comes
 * after. Probing a free port, closing it and binding it later lets another process take it in between (#238).
 */
export async function listenFirst(): Promise<{ server: Server; base: string; handle(app: Pick<Hono, "fetch">): void }> {
  let app: Pick<Hono, "fetch"> | null = null;
  const server = await listen(
    {
      fetch: (request, env, ctx) => {
        if (!app) throw new Error("listenFirst: no app yet");
        return app.fetch(request, env, ctx);
      },
    },
    0,
    "127.0.0.1",
  );
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("listenFirst: the server has no TCP address");
  const base = `http://127.0.0.1:${address.port}`;
  return {
    server,
    base,
    handle: (next) => {
      app = next;
    },
  };
}

/** A fresh empty directory (the equivalent of pytest's tmp_path). */
export function tmpPath(): string {
  return trackTmpDir(mkdtempSync(join(tmpdir(), "factory-test-")));
}

/** A copy of a definition: the test definition, or another one (the shipped definition) when `src` names it. */
export function copyDefinition(dest: string = tmpPath(), src: string = DEF): string {
  for (const name of DEFINITION) cpSync(join(src, name), join(dest, name), { recursive: true });
  return dest;
}

export function read(path: string): string {
  return readFileSync(path, "utf8");
}

export function write(path: string, text: string): void {
  writeFileSync(path, text);
}

export function edit(path: string, old: string, replacement: string): void {
  const text = read(path);
  expect(text).toContain(old);
  write(
    path,
    text.replace(old, () => replacement),
  );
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
