/**
 * scripts/check-core.sh on a scratch copy: it fails on an organization literal in apps/ or packages/ and on reads of
 * variables outside the allowed list. test/core-split.test.ts covers the other violation kinds.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, test } from "vitest";

import { REPO, tmpPath } from "./helpers.js";

const COPY = [".prumod-factory", "apps", "packages", "scripts", "docker", "deploy", "Dockerfile"];
// Build output, installed dependencies and run data are not code.
const SKIP = [
  join(REPO, "deploy", "data"),
  ...["backend", "browser"].flatMap((app) => [
    join(REPO, "apps", app, "dist"),
    join(REPO, "apps", app, "node_modules"),
  ]),
  join(REPO, "apps", "browser", "test-results"),
  join(REPO, "packages", "api", "node_modules"),
];

let dir: string;

/** A copy of the repo's core and definition in its own git repository, so a planted file never touches the real checkout. */
beforeEach(() => {
  dir = tmpPath();
  for (const name of COPY)
    if (existsSync(join(REPO, name)))
      cpSync(join(REPO, name), join(dir, name), {
        recursive: true,
        filter: (src) => !SKIP.some((s) => src.startsWith(s)),
      });
  symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
  spawnSync("git", ["init", "--quiet"], { cwd: dir });
});

function check(definitionsDir = ""): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("bash", [join(dir, "scripts/check-core.sh")], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, FACTORY_DEFINITIONS_DIR: definitionsDir },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Write `text` to `file`, a path below apps/backend/src unless it names its own place in the repo. */
function plant(file: string, text: string): void {
  const path = file.includes("/") ? join(dir, file) : join(dir, "apps", "backend", "src", file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

describe("check-core.sh", () => {
  test("passes on the real core", () => {
    const r = check();
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("no organization or person data in code");
  });

  test("fails on an organization name planted in src/", () => {
    plant("planted.ts", 'export const owner = "prumod";\n');
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("apps/backend/src/planted.ts:1:");
    expect(r.stderr).toContain("move it to the definition");
  });

  test.each(["apps/browser/src/planted.ts", "packages/api/src/planted.ts"])(
    "fails on an organization name planted in %s",
    (file) => {
      plant(file, 'export const owner = "prumod";\n');
      const r = check();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`${file}:1:`);
    },
  );

  test.each(["apps/browser/src/env.ts", "packages/api/src/env.ts"])(
    "fails on a read of a variable outside the allowed list in %s",
    (file) => {
      plant(file, "export const a = process.env.FACTORY_LOG_LEVEL;\n");
      const r = check();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`${file}:1:`);
    },
  );

  test.each([
    ["process.env.FACTORY_LOG_LEVEL", "export const a = process.env.FACTORY_LOG_LEVEL;\n"],
    ["process.env[...]", 'export const a = process.env["FACTORY_TARGET_OVERRIDE"];\n'],
    ["env.FACTORY_*", "export const a = (env: NodeJS.ProcessEnv) => env.FACTORY_NOPE;\n"],
    ["env(...)", 'export const a = env("FACTORY_NOPE");\n'],
  ])("fails on a read of a variable outside the allowed list: %s", (_name, text) => {
    plant("env.ts", text);
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("apps/backend/src/env.ts:1:");
  });

  test("allows the deployment variables", () => {
    plant(
      "ok.ts",
      [
        "export const a = process.env.FACTORY_GITHUB_TOKEN;",
        'export const b = process.env["FACTORY_SLACK_WEBHOOK_URL"];',
        "export const c = (env: NodeJS.ProcessEnv) => env.FACTORY_SECRETS_DIR;",
        'export const d = (env: (n: string) => string) => env("FACTORY_TOOLS_VOLUME");',
        "",
      ].join("\n"),
    );
    const r = check();
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  test("reads the 0.1 fields: worker, automation and scorer models, and { in, not_in } filters", () => {
    const definition = tmpPath();
    mkdirSync(join(definition, "automations", "intake"), { recursive: true });
    mkdirSync(join(definition, "workers", "coder"), { recursive: true });
    mkdirSync(join(definition, "scorers", "judge"), { recursive: true });
    writeFileSync(
      join(definition, "workers", "coder", "worker.md"),
      ["---", "model: worker-model-acme", "harness:", "  model: worker-harness-model-acme", "---", ""].join("\n"),
    );
    writeFileSync(join(definition, "scorers", "judge", "scorer.md"), "---\nmodel: scorer-file-model-acme\n---\n");
    writeFileSync(
      join(definition, "factory.yaml"),
      [
        "name: acme-core",
        "alias: Acme",
        "workerDefaults:",
        "  harness:",
        "    type: claude-code",
        "    model: harness-model-acme",
        "scorerDefaults:",
        "  model: scorer-model-acme",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(definition, "automations", "intake", "automation.md"),
      [
        "---",
        "model: automation-model-acme",
        "harness:",
        "  model: automation-harness-model-acme",
        "triggers:",
        "  - filter:",
        "      labels:",
        "        in: [label-in-acme]",
        "        not_in: [label-out-acme]",
        "      authors:",
        "        in: [author-acme]",
        "---",
        "",
      ].join("\n"),
    );
    const literals = [
      "harness-model-acme",
      "scorer-model-acme",
      "worker-model-acme",
      "worker-harness-model-acme",
      "automation-model-acme",
      "automation-harness-model-acme",
      "scorer-file-model-acme",
      "label-in-acme",
      "label-out-acme",
      "author-acme",
    ];
    plant("planted.ts", `${literals.map((l, i) => `export const v${i} = "${l}";`).join("\n")}\n`);
    const r = check(definition);
    expect(r.stderr).not.toContain("TypeError");
    expect(r.status).toBe(1);
    literals.forEach((l, i) => expect(r.stderr).toContain(`apps/backend/src/planted.ts:${i + 1}:`));
  });
});
