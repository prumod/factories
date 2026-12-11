/** Files of a repository's default branch that hold a factory folder, for the GitHub fake's world. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { DEF } from "../definition-paths.js";
import { flatOfsWithMeasures } from "../ofs-definition.js";

/** The folder the harness's deployment names in FACTORY_DEFINITIONS_PATH. */
export const FACTORY_FOLDER = ".prumod-factory";

/** Every file under `dir`, by its path relative to `dir`. */
export function filesOf(dir: string, prefix = ""): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory()
        ? Object.entries(filesOf(path, `${prefix}${name}/`))
        : [[`${prefix}${name}`, readFileSync(path, "utf8")]];
    }),
  );
}

/**
 * A valid factory folder (the v1alpha2 test definition). `name` is the factory's `name`; `chat` makes it the
 * factory that writes the dashboard chat's prompt.
 */
export function validFactoryFolder({
  name = "factory-test",
  chat = false,
}: { name?: string; chat?: boolean } = {}): Record<string, string> {
  const files = Object.fromEntries(
    Object.entries(filesOf(DEF)).map(([path, text]) => [`${FACTORY_FOLDER}/${path}`, text]),
  );
  const yaml = `${FACTORY_FOLDER}/factory.yaml`;
  files[yaml] = `${files[yaml]!.replace(/^name: .*$/m, `name: ${name}`).trimEnd()}${chat ? "\nchat: true" : ""}\n`;
  return files;
}

/** A valid 0.1 factory folder that also holds a scorer, a benchmark, a webhook and an integration: features the factory loads but does not run yet. */
export function ofsFactoryFolder({ name = "factory-ofs" }: { name?: string } = {}): Record<string, string> {
  const files = Object.fromEntries(
    Object.entries(filesOf(flatOfsWithMeasures())).map(([path, text]) => [`${FACTORY_FOLDER}/${path}`, text]),
  );
  const yaml = `${FACTORY_FOLDER}/factory.yaml`;
  files[yaml] = files[yaml]!.replace(/^name: .*$/m, `name: ${name}`);
  return files;
}

/** The same folder with a `factory.yaml` that fails validation; its first reason is `INVALID_FIRST_REASON`. */
export function invalidFactoryFolder(): Record<string, string> {
  return {
    ...validFactoryFolder(),
    [`${FACTORY_FOLDER}/factory.yaml`]: "schemaVersion: v1alpha2\nname: broken-factory\n",
  };
}
export const INVALID_FIRST_REASON =
  "factory.yaml: (root): 'description' is a required property [schema factory.schema.json]";

/** A folder that holds a file but no factory.yaml. */
export function folderWithoutFactory(): Record<string, string> {
  return { [`${FACTORY_FOLDER}/notes.md`]: "a folder without factory.yaml" };
}
