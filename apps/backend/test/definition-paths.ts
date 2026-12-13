/**
 * Where the test definitions live. Paths come from the repo root, not from this file, so the built copy
 * of a test harness (apps/backend/dist/test/, which the dashboard E2E runs) finds the same files.
 */
import { join } from "node:path";

import { repoRoot } from "../src/paths.js";

const TEST_DIR = join(repoRoot(), "apps", "backend", "test");

/** The Open Factory Spec test definition (a minimal valid one): the one tests validate, copy and break. */
export const DEF = join(TEST_DIR, "definition");
