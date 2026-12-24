import { join } from "node:path";

import { repoRoot } from "../src/paths.js";

const TEST_DIR = join(repoRoot(), "apps", "backend", "test");

export const DEF = join(TEST_DIR, "definition");
