import type * as AjvModule from "ajv/dist/2020.js";
import { describe, expect, test, vi } from "vitest";

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Checker } from "../src/validate.js";
import { DEF } from "./definition-paths.js";

const built = vi.hoisted(() => ({ ajvs: 0 }));

// Counts every Ajv the validator builds. A new Ajv rebuilds the JSON Schema meta-schema, about 14 ms of CPU each.
vi.mock("ajv/dist/2020.js", async (importOriginal) => {
  const actual = await importOriginal<typeof AjvModule>();
  class CountedAjv extends actual.Ajv2020 {
    constructor(...args: ConstructorParameters<typeof actual.Ajv2020>) {
      super(...args);
      built.ajvs += 1;
    }
  }
  return { ...actual, Ajv2020: CountedAjv };
});

describe("checking the core schemas", () => {
  test("builds one Ajv for all of them, so a definition check stays cheap on a busy host", () => {
    const checker = new Checker(
      DEF,
      () => undefined,
      () => undefined,
    );

    checker.schemas();

    expect(checker.errors).toEqual([]);
    expect(checker.checked).toBeGreaterThan(1);
    expect(built.ajvs).toBe(1);
  });

  test("checks the JSON files in nested folders too, named by their path under the schema root", () => {
    const lines: Array<string> = [];
    const checker = new Checker(
      DEF,
      (line) => lines.push(line),
      () => undefined,
    );

    checker.schemas();

    expect(checker.errors).toEqual([]);
    expect(lines).toContain("ok schemas/open-factory-spec/common.schema.json (JSON Schema 2020-12)");
    expect(lines).toContain("ok schemas/factory-extensions.schema.json (JSON Schema 2020-12)");
  });

  test("reports an invalid schema in a nested folder by its path under the schema root", () => {
    const root = mkdtempSync(join(tmpdir(), "schemas-"));
    mkdirSync(join(root, "vendored", "deeper"), { recursive: true });
    writeFileSync(join(root, "top.schema.json"), JSON.stringify({ type: "object" }));
    writeFileSync(join(root, "vendored", "deeper", "bad.schema.json"), JSON.stringify({ type: 12 }));
    const checker = new Checker(
      DEF,
      () => undefined,
      () => undefined,
    );

    checker.schemas(root);

    expect(checker.checked).toBe(2);
    expect(checker.errors).toHaveLength(1);
    expect(checker.errors[0]).toMatch(/^schemas\/vendored\/deeper\/bad\.schema\.json: not a valid JSON Schema/);
  });
});
