/** The agent tools bundle (docker/bundle-tools.sh), as the staging acceptance of incidents needs it. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const lines = readFileSync(fileURLToPath(new URL("../../../docker/bundle-tools.sh", import.meta.url)), "utf8")
  .split("\n")
  .map((line) => line.trim());

describe("the agent tools bundle script", () => {
  test("creates the empty incident canary under the bundle's share folder, after that folder exists", () => {
    const canary = lines.indexOf(': >"$T/share/incident-canary-p7"');
    const mkdir = lines.findIndex((line) => line.startsWith("mkdir -p") && line.includes('"$T/share"'));
    expect(canary).toBeGreaterThan(-1);
    expect(mkdir).toBeGreaterThan(-1);
    expect(canary).toBeGreaterThan(mkdir);
  });
});
