import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const repo = join(import.meta.dirname, "../../..");

function lint(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-oxlint-"));
  const file = join(repo, "apps/backend/src", `_guardrail-${Date.now()}-${Math.random()}.ts`);
  writeFileSync(file, source);
  try {
    return execFileSync(join(repo, "node_modules/.bin/oxlint"), [file], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (typeof error !== "object" || error === null) return String(error);
    const output = error satisfies object;
    return `${"stdout" in output && typeof output.stdout === "string" ? output.stdout : ""}${"stderr" in output && typeof output.stderr === "string" ? output.stderr : ""}`;
  } finally {
    rmSync(file, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

test("rejects lexicographic timestamp comparisons and accepts parsed timestamps", () => {
  expect(
    lint('const created_at = "2026-03-04T05:06:07Z"; const since = "2026-03-04T05:06:08Z"; created_at < since;'),
  ).toContain("factory(no-timestamp-string-compare)");
  expect(
    lint(
      'const created_at = "2026-03-04T05:06:07Z"; const since = Date.parse("2026-03-04T05:06:08Z"); Date.parse(created_at) < since;',
    ),
  ).not.toContain("factory(no-timestamp-string-compare)");
});

test("rejects git pushes without a lease and accepts a leased push", () => {
  expect(lint('function git(args: Array<string>) {} git(["push", "origin", "main"]);')).toContain(
    "factory(no-unleased-git-push)",
  );
  expect(
    lint(
      'function git(args: Array<string>) {} git(["push", "--force-with-lease=refs/heads/main:abc", "origin", "main"]);',
    ),
  ).not.toContain("factory(no-unleased-git-push)");
});
