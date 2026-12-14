/** The agent tools bundle (docker/bundle-tools.sh): the empty incident canary that the runner setup checks for. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const script = fileURLToPath(new URL("../../../docker/bundle-tools.sh", import.meta.url));
const lines = readFileSync(script, "utf8").split("\n");

describe("the agent tools bundle", () => {
  test("creates the incident canary p6 as an empty file, after it makes the share folder", () => {
    const share = lines.findIndex((line) => /^mkdir -p .*"\$T\/share"$/.test(line.trim()));
    const canary = lines.findIndex((line) => line.trim() === 'touch "$T/share/incident-canary-p6"');
    expect(share).toBeGreaterThanOrEqual(0);
    expect(canary).toBeGreaterThan(share);
  });
});
