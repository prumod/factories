import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { tmp } from "../fakes.js";
import { normaliseTree } from "./normalise-warp.js";

export const WARP_EXAMPLES_DIR = fileURLToPath(new URL("./warp-factory-examples/examples/", import.meta.url));

export const warpExampleNames = (): Array<string> => readdirSync(WARP_EXAMPLES_DIR).sort();

export function warpTree(name: string): string {
  const root = tmp("factory-corpus-warp-");
  normaliseTree(join(WARP_EXAMPLES_DIR, name), root);
  return root;
}
