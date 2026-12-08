import type * as AjvModule from "ajv/dist/2020.js";
import { describe, expect, test, vi } from "vitest";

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
});
