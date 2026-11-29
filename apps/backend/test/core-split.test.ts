/**
 * Code holds no organization or person data (scripts/check-core.sh), proven on a scratch copy.
 * Ports tests/test_core_split.py 1:1, on the TypeScript core (apps/backend/src/).
 */
import { execFileSync, spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, test } from "vitest";

import { REPO, tmpPath } from "./helpers.js";

const TREE = ["apps", "packages", "scripts", "docker", "deploy", "Dockerfile", "definitions"];

function run(cwd: string): SpawnSyncReturns<string> {
  return spawnSync(join(cwd, "scripts", "check-core.sh"), [], {
    cwd,
    encoding: "utf8",
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
  });
}

function gitAddAll(cwd: string): void {
  execFileSync("git", ["add", "-A"], { cwd });
}

/** A git copy of the code and the definition; violations go here, never into the branch. */
function scratch(): string {
  const dest = tmpPath();
  // Tracked files only: never deploy/.env or run data.
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ...TREE], { cwd: REPO, encoding: "utf8" }).split("\0");
  for (const rel of tracked.filter(Boolean)) {
    mkdirSync(dirname(join(dest, rel)), { recursive: true });
    copyFileSync(join(REPO, rel), join(dest, rel));
  }
  // check-core.sh reads the definition with the "yaml" package.
  symlinkSync(join(REPO, "node_modules"), join(dest, "node_modules"));
  execFileSync("git", ["init", "-q"], { cwd: dest });
  gitAddAll(dest);
  return dest;
}

test("repo code is generic", () => {
  const r = run(REPO);
  expect(r.status, r.stderr).toBe(0);
});

// One violation per kind the rule names; each is read from the definition or is a fixed pattern.
const VIOLATIONS: Record<string, string> = {
  "target repo": 'export const REPO = "prumod/factory-test";\n',
  owner: 'export const OWNER = "prumod";\n',
  alias: 'export const ALIAS = "Prumod";\n',
  label: 'export const LABEL = "factory:Prumod";\n',
  login: 'export const ASSIGNEE = "TiagoJacinto";\n',
  "model id": 'export const MODEL = "claude-sonnet-5-5";\n',
  "runner image": 'export const IMAGE = "node:22-bookworm-slim";\n',
  "env target repo": "export const REPO = process.env.FACTORY_TARGET_REPO;\n",
  "env trigger label": 'export const LABEL = process.env["FACTORY_TRIGGER_LABEL"];\n',
  "env other FACTORY_*": 'import { env } from "./config.js";\nexport const X = env("FACTORY_ASSIGNEES");\n',
  "env FACTORY_LOG_LEVEL": "export const X = process.env.FACTORY_LOG_LEVEL;\n",
  "env from an env object": "export const X = (env: NodeJS.ProcessEnv) => env.FACTORY_ASSIGNEES;\n",
};

describe("violation in code fails then passes when removed", () => {
  let dir: string;
  beforeEach(() => {
    dir = scratch();
  });

  test.each(Object.keys(VIOLATIONS))("%s", (kind) => {
    expect(run(dir).status).toBe(0);
    const leak = join(dir, "apps", "backend", "src", "leak.ts");
    writeFileSync(leak, VIOLATIONS[kind]!);
    gitAddAll(dir);
    const r = run(dir);
    expect(r.status, kind).not.toBe(0);
    expect(r.stderr).toContain("apps/backend/src/leak.ts");
    unlinkSync(leak);
    gitAddAll(dir);
    expect(run(dir).status).toBe(0);
  });
});

test("shell env read fails", () => {
  const dir = scratch();
  writeFileSync(join(dir, "scripts", "leak.sh"), '#!/bin/sh\necho "${FACTORY_TRIGGER_LABEL:-x}"\n');
  gitAddAll(dir);
  const r = run(dir);
  expect(r.status !== 0 && r.stderr.includes("scripts/leak.sh")).toBe(true);
});

test("literal list follows the definition", () => {
  // A value is found because the definition sets it, not because the script names it.
  const dir = scratch();
  writeFileSync(join(dir, "apps", "backend", "src", "adapters", "leak.ts"), 'export const ASSIGNEE = "acme-bot";\n');
  gitAddAll(dir);
  expect(run(dir).status).toBe(0);
  const a = join(dir, "definitions/factory-test/automations/issue-assigned/automation.md");
  writeFileSync(a, readFileSync(a, "utf8").replace("assignees: [", "assignees: [acme-bot, "));
  gitAddAll(dir);
  const r = run(dir);
  expect(r.status !== 0 && r.stderr.includes("apps/backend/src/adapters/leak.ts")).toBe(true);
});
