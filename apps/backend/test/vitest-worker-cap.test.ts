import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "vitest/node";

// Several checks on one host run this suite at once (#201); docs/testing.md tells them to set VITEST_MAX_WORKERS.
// This fails if a Vitest upgrade stops honoring that variable.
const backendRoot = fileURLToPath(new URL("..", import.meta.url));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("VITEST_MAX_WORKERS", () => {
  it("caps the worker count the backend's test run resolves to", async () => {
    vi.stubEnv("VITEST_MAX_WORKERS", "3");
    const { vitestConfig } = await resolveConfig({ root: backendRoot });
    expect(vitestConfig.maxWorkers).toBe(3);
  });
});
