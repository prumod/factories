/** The agent tools bundle script (docker/bundle-tools.sh), which the image builds into /opt/factory-tools. */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

import { tmpPath } from "./helpers.js";

const script = readFileSync(fileURLToPath(new URL("../../../docker/bundle-tools.sh", import.meta.url)), "utf8");
const lines = script.split("\n");
const writesBundleId = (line: string) => line.endsWith('>"$T/.bundle-id"');

describe("the agent tools bundle's incident canary", () => {
  test("the bundle ID is written once and no acceptance marker ships in the image", () => {
    expect(lines.filter(writesBundleId)).toHaveLength(1);
    expect(script).not.toContain("incident-canary-prod120");
  });

  test("the bundle ID is generated after the shared tools directory is populated", () => {
    const shareLine = lines.findIndex((line) => line.startsWith("mkdir -p ") && line.includes('"$T/share"'));
    const fontsLine = lines.findIndex((line) => line.includes('"$T/share/fonts"'));
    const idLine = lines.findIndex(writesBundleId);
    expect(shareLine).toBeGreaterThanOrEqual(0);
    expect(fontsLine).toBeGreaterThan(shareLine);
    expect(idLine).toBeGreaterThan(fontsLine);
  });

  test("adding an empty marker changes the ID that triggers a tools volume refresh", () => {
    // Each image build starts with an empty target. Reuse the script's actual ID command.
    const build = (canary: boolean) => {
      const dir = tmpPath();
      mkdirSync(join(dir, "share"));
      if (canary) writeFileSync(join(dir, "share/incident-canary-prod120"), "");
      execFileSync("bash", ["-euo", "pipefail", "-c", lines.find(writesBundleId)!], {
        env: { ...process.env, T: dir },
      });
      return readFileSync(join(dir, ".bundle-id"), "utf8").trim();
    };
    const before = build(false);
    const after = build(true);
    expect(before).toMatch(/^[a-f0-9]{16}$/);
    expect(after).toMatch(/^[a-f0-9]{16}$/);
    expect(after).not.toBe(before);
  });
});
