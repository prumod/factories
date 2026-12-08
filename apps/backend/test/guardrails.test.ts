/**
 * The hard core guardrails (src/guardrails.ts) as pure checks. No route choice may bypass them, so each
 * check fails closed: a value it cannot read is a violation, never a pass.
 */
import { describe, expect, test } from "vitest";

import {
  fixAttemptsRemain,
  fnmatch,
  headBindingViolations,
  protectedPathViolations,
  reworkRemains,
  tamperViolations,
} from "../src/guardrails.js";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";

describe("fnmatch character sets", () => {
  test("a ] right after [ is a member of the set, not the end of it", () => {
    expect(() => fnmatch("]", "[]a]")).not.toThrow();
    expect(fnmatch("]", "[]a]")).toBe(true);
    expect(fnmatch("a", "[]a]")).toBe(true);
    expect(fnmatch("b", "[]a]")).toBe(false);
  });
});

describe("fix-attempt limit (max_fix_attempts)", () => {
  test("allows another fix attempt while the count is under the limit", () => {
    expect(fixAttemptsRemain(0, 2)).toBe(true);
    expect(fixAttemptsRemain(1, 2)).toBe(true);
  });

  test("escalates once the count reaches the limit, even when a Worker asks to loop again", () => {
    expect(fixAttemptsRemain(2, 2)).toBe(false);
    expect(fixAttemptsRemain(3, 2)).toBe(false);
  });

  test("a limit of zero allows no fix attempt at all", () => {
    expect(fixAttemptsRemain(0, 0)).toBe(false);
  });

  test("fails closed on a count or limit it cannot read", () => {
    expect(fixAttemptsRemain(-1, 2)).toBe(false);
    expect(fixAttemptsRemain(1.5, 2)).toBe(false);
    expect(fixAttemptsRemain(Number.NaN, 2)).toBe(false);
    expect(fixAttemptsRemain(0, -1)).toBe(false);
    expect(fixAttemptsRemain(0, Number.NaN)).toBe(false);
    expect(fixAttemptsRemain(0, Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe("rework limit (per Stage)", () => {
  test("allows another send-back to a Stage while its count is under its rework limit", () => {
    expect(reworkRemains(0, 1)).toBe(true);
    expect(reworkRemains(1, 2)).toBe(true);
  });

  test("escalates once a Stage's count reaches its rework limit", () => {
    expect(reworkRemains(1, 1)).toBe(false);
    expect(reworkRemains(3, 2)).toBe(false);
  });

  test("a Stage with no rework limit is not capped here", () => {
    expect(reworkRemains(7, null)).toBe(true);
  });

  test("fails closed on a count or limit it cannot read", () => {
    expect(reworkRemains(-1, 2)).toBe(false);
    expect(reworkRemains(1.5, 2)).toBe(false);
    expect(reworkRemains(Number.NaN, 2)).toBe(false);
    expect(reworkRemains(0, 0)).toBe(false);
    expect(reworkRemains(0, -1)).toBe(false);
    expect(reworkRemains(0, Number.NaN)).toBe(false);
    expect(reworkRemains(0, 1.5)).toBe(false);
  });
});

describe("verification evidence bound to the PR head commit", () => {
  test("a verdict that names the head commit passes", () => {
    expect(headBindingViolations(HEAD, HEAD)).toEqual([]);
  });

  test("a verdict on another commit is a violation, however close the sha", () => {
    expect(headBindingViolations(OTHER, HEAD)).toEqual([`verdict names ${OTHER}, head is ${HEAD}`]);
    expect(headBindingViolations(HEAD.slice(0, 12), HEAD)).not.toEqual([]);
    expect(headBindingViolations(HEAD.toUpperCase(), HEAD)).not.toEqual([]);
  });

  test("a verdict with no commit, or a non-string commit, is a violation", () => {
    expect(headBindingViolations(undefined, HEAD)).not.toEqual([]);
    expect(headBindingViolations(null, HEAD)).not.toEqual([]);
    expect(headBindingViolations(["x"], HEAD)).not.toEqual([]);
  });

  test("a run with no head commit has nothing to bind to: every verdict is a violation", () => {
    expect(headBindingViolations(HEAD, "")).not.toEqual([]);
    expect(headBindingViolations("", "")).not.toEqual([]);
  });
});

describe("tamper checks", () => {
  test("a clean verifier verdict with no factory finding passes", () => {
    expect(tamperViolations([], "clean")).toEqual([]);
  });

  test("a factory finding is a violation even when the verifier said clean", () => {
    expect(tamperViolations(["test file deleted: test/a.test.ts"], "clean")).toEqual([
      "factory: test file deleted: test/a.test.ts",
    ]);
  });

  test("a suspicious verifier verdict is a violation", () => {
    expect(tamperViolations([], "suspicious")).not.toEqual([]);
  });

  test("a tamper check that is missing or not one of the known values is a violation", () => {
    expect(tamperViolations([], undefined)).not.toEqual([]);
    expect(tamperViolations([], null)).not.toEqual([]);
    expect(tamperViolations([], "Clean")).not.toEqual([]);
    expect(tamperViolations([], "")).not.toEqual([]);
  });
});

describe("protected paths", () => {
  const PATTERNS = [".github/workflows/**", ".github/CODEOWNERS"];

  test("a change outside every protected path passes", () => {
    expect(protectedPathViolations(["src/index.ts", "README.md"], PATTERNS)).toEqual([]);
  });

  test("a change inside a protected glob is a violation, at any depth", () => {
    expect(protectedPathViolations([".github/workflows/ci.yml", ".github/workflows/nested/x.yml"], PATTERNS)).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/nested/x.yml",
    ]);
  });

  test("a change to an exact protected file is a violation", () => {
    expect(protectedPathViolations([".github/CODEOWNERS"], PATTERNS)).toEqual([".github/CODEOWNERS"]);
  });

  test("a path that only looks like a protected one is not a violation", () => {
    expect(protectedPathViolations([".github/workflowsx/ci.yml", ".github/CODEOWNERS.bak"], PATTERNS)).toEqual([]);
  });

  test("reports each violating file once, in code point order", () => {
    expect(
      protectedPathViolations(
        [".github/workflows/b.yml", ".github/workflows/a.yml", ".github/workflows/a.yml"],
        PATTERNS,
      ),
    ).toEqual([".github/workflows/a.yml", ".github/workflows/b.yml"]);
  });

  test("no configured protected path protects nothing", () => {
    expect(protectedPathViolations([".github/workflows/ci.yml"], [])).toEqual([]);
  });
});
