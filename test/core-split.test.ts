/**
 * Code holds no organization or person data (scripts/check-core.sh), proven on a scratch copy.
 * Ports tests/test_core_split.py 1:1.
 */
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, test } from "vitest";

import { ROOT, tmpPath } from "./helpers.js";

const TREE = ["orchestrator", "adapters", "schemas", "scripts", "docker", "deploy", "Dockerfile",
  "factory.yaml", "agents", "automations", "runners", "skills", "policies"];

function run(cwd: string): SpawnSyncReturns<string> {
  return spawnSync(join(cwd, "scripts", "check-core.sh"), [], { cwd, encoding: "utf-8", env: { PATH: "/usr/bin:/bin" } });
}

function gitAddAll(cwd: string): void {
  execFileSync("git", ["add", "-A"], { cwd });
}

/** A git copy of the code and the definition; violations go here, never into the branch. */
function scratch(): string {
  const dest = tmpPath();
  // Tracked files only: never deploy/.env or run data.
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ...TREE], { cwd: ROOT, encoding: "utf-8" }).split("\0");
  for (const rel of tracked.filter(Boolean)) {
    mkdirSync(dirname(join(dest, rel)), { recursive: true });
    copyFileSync(join(ROOT, rel), join(dest, rel));
  }
  execFileSync("git", ["init", "-q"], { cwd: dest });
  gitAddAll(dest);
  return dest;
}

test("repo code is generic", () => {
  const r = run(ROOT);
  expect(r.status, r.stderr).toBe(0);
});

// One violation per kind the rule names; each is read from the definition or is a fixed pattern.
const VIOLATIONS: Record<string, string> = {
  "target repo": 'REPO = "prumod/factory-test"\n',
  owner: 'OWNER = "prumod"\n',
  alias: 'ALIAS = "Prumod"\n',
  label: 'LABEL = "factory:Prumod"\n',
  login: 'ASSIGNEE = "TiagoJacinto"\n',
  "model id": 'MODEL = "claude-sonnet-5-5"\n',
  "runner image": 'IMAGE = "node:22-bookworm-slim"\n',
  "env target repo": 'import os\nREPO = os.environ.get("FACTORY_TARGET_REPO")\n',
  "env trigger label": 'import os\nLABEL = os.environ["FACTORY_TRIGGER_LABEL"]\n',
  "env other FACTORY_*": 'from orchestrator import config\nX = config.env("FACTORY_ASSIGNEES")\n',
};

describe("violation in code fails then passes when removed", () => {
  let dir: string;
  beforeEach(() => {
    dir = scratch();
  });

  test.each(Object.keys(VIOLATIONS))("%s", (kind) => {
    expect(run(dir).status).toBe(0);
    const leak = join(dir, "orchestrator", "leak.py");
    writeFileSync(leak, VIOLATIONS[kind]!);
    gitAddAll(dir);
    const r = run(dir);
    expect(r.status, kind).not.toBe(0);
    expect(r.stderr).toContain("orchestrator/leak.py");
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
  writeFileSync(join(dir, "adapters", "leak.py"), 'ASSIGNEE = "acme-bot"\n');
  gitAddAll(dir);
  expect(run(dir).status).toBe(0);
  const a = join(dir, "automations/issue-assigned/automation.md");
  writeFileSync(a, readFileSync(a, "utf-8").replace("assignees: [", "assignees: [acme-bot, "));
  gitAddAll(dir);
  const r = run(dir);
  expect(r.status !== 0 && r.stderr.includes("adapters/leak.py")).toBe(true);
});
