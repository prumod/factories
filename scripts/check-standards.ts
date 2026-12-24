// Enforces the CODING_STANDARDS.md rules that a script can check: strict, parseable shell scripts and exact dependency
// versions. Also: a linked issue on every TODO or FIXME, and a .prettierrc.json that matches .oxfmtrc.json.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Shell scripts that may skip `set -euo pipefail`, with the reason. Fix one, then delete its entry; never add one.
const strictModeExceptions = new Map([
  ["scripts/parallel.sh", "collects each job's exit status itself, so it cannot stop at the first failure"],
  ["scripts/pinned-tool.sh", "is sourced, so setting shell options would change the scripts that source it"],
]);

const tracked = (pattern: string) =>
  spawnSync("git", ["ls-files", "-z", pattern], { encoding: "utf8" }).stdout.split("\0").filter(Boolean);

function shellErrors(path: string): Array<string> {
  const text = readFileSync(path, "utf8");
  const shebang = text.split("\n", 1)[0] ?? "";
  const posix = /^#!\s*\/bin\/sh\b/.test(shebang);
  if (!posix && !/^#!.*\bbash\b/.test(shebang)) return [`${path}: starts with neither a bash nor a /bin/sh shebang`];
  const parsed = spawnSync(posix ? "sh" : "bash", ["-n", path], { encoding: "utf8" });
  const strict = posix ? /^set -eu\b/m : /^set -euo pipefail\b/m;
  return [
    ...(parsed.status === 0 ? [] : [`${path}: does not parse: ${parsed.stderr.trim()}`]),
    ...(strict.test(text) || strictModeExceptions.has(path)
      ? []
      : [`${path}: add \`${posix ? "set -eu" : "set -euo pipefail"}\` near the top`]),
  ];
}

// An exact semver, or a protocol that names one place (workspace:, catalog:, file:, link:).
const exact = /^(?:\d+\.\d+\.\d+(?:-[\w.-]+)?|(?:workspace|catalog|file|link):.*)$/;

function dependencyErrors(path: string): Array<string> {
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((field) =>
    Object.entries((manifest[field] ?? {}) as Record<string, string>)
      .filter(([, version]) => !exact.test(version))
      .map(([name, version]) => `${path}: ${field}.${name} is "${version}"; pin an exact version`),
  );
}

const staleExceptions = [...strictModeExceptions.keys()]
  .filter((path) => !tracked(path).length || /^set -euo pipefail\b/m.test(readFileSync(path, "utf8")))
  .map((path) => `${path}: listed in strictModeExceptions but no longer needs it; delete the entry`);

// A TODO or FIXME names its issue: `#123` or an issues URL.
const unlinkedTodos = spawnSync(
  "git",
  [
    "grep",
    "-nE",
    "\\b(TODO|FIXME)\\b",
    "--",
    "apps",
    "packages",
    "scripts",
    "deploy",
    "docker",
    ":!**/test/corpus/**",
    ":!scripts/check-standards.ts",
  ],
  { encoding: "utf8" },
)
  .stdout.split("\n")
  .filter((line) => line && !/#\d+|\/issues\/\d+/.test(line))
  .map((line) => `${line}: link the GitHub issue (#123) on a TODO or FIXME`);

// The repo formats with oxfmt, but agents reach for the transitive `prettier` binary. With oxfmt's options it changes
// almost nothing; with Prettier's defaults (printWidth 80) it rewraps whole files. Keep the shared options equal.
const oxfmt = JSON.parse(readFileSync(".oxfmtrc.json", "utf8")) as Record<string, unknown>;
const prettier = JSON.parse(readFileSync(".prettierrc.json", "utf8")) as Record<string, unknown>;
const formatterDrift = ["printWidth", "trailingComma"]
  .filter((option) => oxfmt[option] !== prettier[option])
  .map((option) => `.prettierrc.json: ${option} must equal .oxfmtrc.json's (${String(oxfmt[option])})`);

const errors = [
  // reports/ archives one-off evidence (oxfmt ignores it too); it is not tooling the repository runs.
  ...tracked("*.sh")
    .filter((path) => !path.startsWith("reports/"))
    .flatMap(shellErrors),
  ...tracked("*package.json")
    .filter((path) => !path.includes("/test/corpus/"))
    .flatMap(dependencyErrors),
  ...staleExceptions,
  ...unlinkedTodos,
  ...formatterDrift,
];
for (const error of errors) process.stderr.write(`check-standards: ${error}\n`);
process.exit(errors.length === 0 ? 0 : 1);
