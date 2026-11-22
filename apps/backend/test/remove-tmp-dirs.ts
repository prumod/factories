/**
 * Vitest runs this before each test file. It deletes the temp directories that file made with tmp().
 * Only Vitest loads it, so the vitest import stays out of fakes.ts.
 */
import { afterAll } from "vitest";

import { removeTmpDirs } from "./tmp-dirs.js";

afterAll(removeTmpDirs);
