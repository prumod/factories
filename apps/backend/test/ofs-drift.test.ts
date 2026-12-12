import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, expect, test } from "vitest";

const vendor = resolve("schemas/open-factory-spec");
const script = resolve("../../scripts/check-ofs-drift.ts");
const directories: Array<string> = [];

function upstream(): string {
  const directory = mkdtempSync(join(tmpdir(), "ofs-drift-"));
  directories.push(directory);
  cpSync(vendor, directory, { recursive: true });
  return directory;
}

function check(directory: string) {
  return spawnSync("bun", [script, directory], { encoding: "utf8" });
}

afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

test("matching schemas pass quietly", () => {
  const result = check(upstream());
  expect(result.status).toBe(0);
  expect(result.stdout + result.stderr).toBe("");
});

test("changed schemas fail and name each file", () => {
  const directory = upstream();
  writeFileSync(join(directory, "common.schema.json"), "{}\n");
  writeFileSync(join(directory, "runner.schema.json"), "{}\n");
  const result = check(directory);
  expect(result.status).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("common.schema.json");
  expect(result.stdout + result.stderr).toContain("runner.schema.json");
});

test("an overlay target that no longer resolves fails", () => {
  const directory = upstream();
  const path = join(directory, "factory.schema.json");
  const schema = JSON.parse(readFileSync(path, "utf8"));
  delete schema.$defs.blueprintStage.properties;
  writeFileSync(path, JSON.stringify(schema));
  const result = check(directory);
  expect(result.status).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("$defs/blueprintStage/properties");
});

test("an upstream key that collides with an overlay key fails and names it", () => {
  const directory = upstream();
  const path = join(directory, "worker.schema.json");
  const schema = JSON.parse(readFileSync(path, "utf8"));
  schema.properties.skills = { type: "array" };
  writeFileSync(path, JSON.stringify(schema));
  const result = check(directory);
  expect(result.status).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("worker.schema.json: /properties already defines skills");
});

test("an upstream Stage that defines comment collides with our overlay and fails", () => {
  const directory = upstream();
  const path = join(directory, "factory.schema.json");
  const schema = JSON.parse(readFileSync(path, "utf8"));
  schema.$defs.blueprintStage.properties.comment = { type: "string" };
  writeFileSync(path, JSON.stringify(schema));
  const result = check(directory);
  expect(result.status).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("/$defs/blueprintStage/properties already defines comment");
});
