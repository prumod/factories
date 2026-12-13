import { join } from "node:path";
import { expect, test } from "vitest";

import { load } from "../src/config.js";
import { tmpPath, validate, write } from "./helpers.js";

test("the loader and validator point removed v1alpha2 definitions to the migration guide", () => {
  const root = tmpPath();
  write(join(root, "factory.yaml"), "schemaVersion: v1alpha2\nname: old-factory\n");
  const reason =
    /v1alpha2 was removed. Migrate to Open Factory Spec 0\.1.*docs\/running\.md#migrate-a-definition-to-open-factory-spec-01/;

  expect(() => load(root)).toThrow(reason);
  const result = validate(root);
  expect(result.returncode).toBe(1);
  expect(result.stderr).toMatch(reason);
});
