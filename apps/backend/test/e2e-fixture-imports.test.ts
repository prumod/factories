import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { expect, test } from "vitest";

/** Every file a module reaches through relative imports, as its source. */
function reachable(entry: string, seen: Set<string> = new Set()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const imports = [...readFileSync(entry, "utf8").matchAll(/^(?:import|export)\b[^;]*?from "(\.[^"]+)"/gms)];
  for (const [, specifier] of imports) {
    const base = resolve(dirname(entry), specifier!.replace(/\.js$/, ""));
    const source = [".ts", ".tsx"].map((extension) => base + extension).find(existsSync);
    if (source) reachable(source, seen);
  }
  return seen;
}

test("the factory folders the Playwright specs import load no Vitest", () => {
  const importsVitest = [...reachable(resolve(import.meta.dirname, "e2e/factory-folder.ts"))].filter((file) =>
    /from "vitest"/.test(readFileSync(file, "utf8")),
  );
  expect(importsVitest.map((file) => file.slice(resolve(import.meta.dirname, "..").length + 1))).toEqual([]);
});
