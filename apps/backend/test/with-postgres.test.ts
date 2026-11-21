/**
 * test/with-postgres.sh starts its throwaway Postgres in docker and runs the given command against it. On a slow or
 * busy disk the server must still come up within the script's own wait.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { REPO } from "./helpers.js";

const dockerUp = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

describe("with-postgres.sh", () => {
  test.skipIf(!dockerUp)("starts a docker Postgres and runs the command against it", () => {
    const r = spawnSync("bash", [join(REPO, "apps/backend/test/with-postgres.sh"), "bash", "-c", 'psql "$FACTORY_TEST_DATABASE_URL" -qAtc "SELECT 42"'], {
      encoding: "utf-8",
    });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("42");
  }, 300_000);
});
