/** The agent tools bundle's incident canary: docker/incident-canary.sh, run by docker/bundle-tools.sh in the image. */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { REPO, tmpPath } from "./helpers.js";

const script = join(REPO, "docker", "incident-canary.sh");
const bundle = join(REPO, "docker", "bundle-tools.sh");
const dockerfile = join(REPO, "Dockerfile");

/** Runs the canary helper on TARGET with CANARY (the image's INCIDENT_CANARY build argument). */
function canary(target: string, name: string) {
  return spawnSync("bash", [script, target, name], { encoding: "utf8" });
}

describe("the agent tools bundle's incident canary", () => {
  test("a CANARY creates the empty file share/incident-canary-CANARY", () => {
    const target = tmpPath();
    const result = canary(target, "p5");
    const file = join(target, "share", "incident-canary-p5");
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).size).toBe(0);
  });

  test("an empty CANARY, as in production, creates nothing", () => {
    const target = tmpPath();
    const result = canary(target, "");
    expect(result.status, result.stderr).toBe(0);
    expect(readdirSync(target)).toEqual([]);
  });

  test.each(["a/b", "..", "P5", "p 5"])("CANARY %j is rejected with exit 2 and creates nothing", (name) => {
    const target = tmpPath();
    const result = canary(target, name);
    expect(result.status, result.stderr).toBe(2);
    expect(readdirSync(target)).toEqual([]);
  });

  test("bundle-tools.sh creates the canary before the .bundle-id hash, so the hash covers it", () => {
    const lines = readFileSync(bundle, "utf8").split("\n");
    const call = lines.indexOf('"$here/incident-canary.sh" "$T" "${INCIDENT_CANARY:-}"');
    const chmod = lines.findIndex((line) => line.startsWith("chmod -R a+rX"));
    const hash = lines.findIndex((line) => line.includes("sha256sum"));
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeLessThan(chmod);
    expect(chmod).toBeLessThan(hash);
  });

  test("the image copies the helper beside bundle-tools.sh and passes INCIDENT_CANARY to the bundle's RUN", () => {
    const text = readFileSync(dockerfile, "utf8");
    expect(text).toMatch(/^COPY .*docker\/incident-canary\.sh .*\/usr\/local\/share\/factory-tools-src\/$/m);
    expect(text).toMatch(/^ARG INCIDENT_CANARY=""$/m);
    expect(text).toMatch(
      /^RUN INCIDENT_CANARY="\$INCIDENT_CANARY" \/usr\/local\/share\/factory-tools-src\/bundle-tools\.sh \/opt\/factory-tools$/m,
    );
  });
});
