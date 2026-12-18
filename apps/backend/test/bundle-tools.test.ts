/** The agent tools bundle script (docker/bundle-tools.sh), which the image builds into /opt/factory-tools. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const script = readFileSync(fileURLToPath(new URL("../../../docker/bundle-tools.sh", import.meta.url)), "utf8");
const lines = script.split("\n");

// The empty marker that the incident canary checks for at /opt/factory-tools/share/incident-canary-prod120.
const marker = ': >"$T/share/incident-canary-prod120"';

describe("the agent tools bundle's incident canary", () => {
  test("is created once, as an empty file under $T/share", () => {
    expect(lines.filter((line) => line.trim() === marker)).toHaveLength(1);
  });

  test("is created after the mkdir -p that makes $T/share", () => {
    const shareLine = lines.findIndex((line) => line.startsWith("mkdir -p ") && line.includes('"$T/share"'));
    const markerLine = lines.findIndex((line) => line.trim() === marker);
    expect(shareLine).toBeGreaterThanOrEqual(0);
    expect(markerLine).toBeGreaterThan(shareLine);
  });
});
