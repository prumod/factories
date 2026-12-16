import { afterAll, aroundEach } from "vitest";

import { removeFileTmpDirs, withTestTmpDirs } from "./tmp-dirs.js";

aroundEach(withTestTmpDirs);
// Module-level and beforeAll fixtures can be shared by every test in the file.
afterAll(removeFileTmpDirs);
