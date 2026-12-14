/** The agent tools bundle's incident canaries (docker/bundle-tools.sh), which the staging acceptance of incidents checks. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const script = readFileSync(fileURLToPath(new URL("../../../docker/bundle-tools.sh", import.meta.url)), "utf8");
const lines = script.split("\n");
const CANARY_P8_LINE = ': >"$T/share/incident-canary-p8"';
const CANARY_P7_LINE = ': >"$T/share/incident-canary-p7"';

describe("the agent tools bundle's incident canary p8 (docker/bundle-tools.sh)", () => {
  test("creates the empty canary file exactly once", () => {
    const matching = lines.filter((line) => line === CANARY_P8_LINE);
    expect(matching).toHaveLength(1);
  });

  test("creates it after the mkdir that makes share/, because the redirect fails under set -e when the directory is missing", () => {
    const shareDirIndex = lines.findIndex((line) => line.startsWith("mkdir -p ") && line.includes('"$T/share"'));
    const canaryIndex = lines.indexOf(CANARY_P8_LINE);
    expect(shareDirIndex).toBeGreaterThanOrEqual(0);
    expect(canaryIndex).toBeGreaterThan(shareDirIndex);
  });

  test("keeps the p7 canary line", () => {
    expect(lines).toContain(CANARY_P7_LINE);
  });
});
