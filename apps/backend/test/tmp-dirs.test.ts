import { existsSync } from "node:fs";
import { afterAll, afterEach, expect, test } from "vitest";

import { tmpPath } from "./helpers.js";

const shared = tmpPath();
let scratch: string;

test("a test can use both its own and the file's temporary directories", () => {
  scratch = tmpPath();
  expect(existsSync(shared)).toBe(true);
  expect(existsSync(scratch)).toBe(true);
});

afterEach(() => {
  expect(existsSync(scratch)).toBe(true);
});

afterAll(() => {
  expect(existsSync(scratch)).toBe(false);
  expect(existsSync(shared)).toBe(true);
});
