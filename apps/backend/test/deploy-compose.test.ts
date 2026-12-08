/** The Orchestrator's compose service (deploy/docker-compose.yml), as a deploy stops it. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";

import { SHUTDOWN_PUSH_WAIT_MS } from "../src/cli.js";

const compose = parse(
  readFileSync(fileURLToPath(new URL("../../../deploy/docker-compose.yml", import.meta.url)), "utf8"),
);

describe("the Orchestrator's compose service", () => {
  test("gets 60 s to stop, which is longer than the wait for a push in progress, so a deploy never kills a push", () => {
    const grace: string = compose.services.factory.stop_grace_period;
    expect(grace).toBe("60s");
    expect(Number.parseInt(grace) * 1000).toBeGreaterThan(SHUTDOWN_PUSH_WAIT_MS);
  });
});
