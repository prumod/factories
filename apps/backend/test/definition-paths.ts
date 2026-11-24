/**
 * Where the test definitions live. Paths come from the repo root, not from this file, so the built copy
 * of a test harness (apps/backend/dist/test/, which the dashboard E2E runs) finds the same files.
 */
import { join } from "node:path";

import { repoRoot } from "../src/paths.js";

const TEST_DIR = join(repoRoot(), "apps", "backend", "test");

/** The v1alpha2 test definition (a minimal valid one): the one tests validate, copy and break. */
export const DEF = join(TEST_DIR, "definition");
/**
 * A frozen v1alpha1 snapshot for the tests of the engine, which still runs one agent per state and
 * renders per-repo templates. Load it only; the validator rejects it. It goes when the engine runs blueprints.
 */
export const LEGACY_DEF = join(TEST_DIR, "legacy-definition");
