import { afterAll, aroundEach } from "vitest";

import { removeFileTmpDirs, withTestTmpDirs } from "./tmp-dirs.js";

aroundEach(withTestTmpDirs);
afterAll(removeFileTmpDirs);
