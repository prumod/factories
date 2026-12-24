import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { DEF } from "../definition-paths.js";
import { flatOfsWithMeasures } from "../ofs-definition.js";

export const FACTORY_FOLDER = ".prumod-factory";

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

export function validFactoryFolder({ name = "factory-test" }: { name?: string } = {}): Record<string, string> {
  const files = Object.fromEntries(
    Object.entries(filesOf(DEF)).map(([path, text]) => [`${FACTORY_FOLDER}/${path}`, text]),
  );
  const yaml = `${FACTORY_FOLDER}/factory.yaml`;
  files[yaml] = `${files[yaml]!.replace(/^name: .*$/m, `name: ${name}`).trimEnd()}\n`;
  return files;
}

export function ofsFactoryFolder({ name = "factory-ofs" }: { name?: string } = {}): Record<string, string> {
  const files = Object.fromEntries(
    Object.entries(filesOf(flatOfsWithMeasures())).map(([path, text]) => [`${FACTORY_FOLDER}/${path}`, text]),
  );
  const yaml = `${FACTORY_FOLDER}/factory.yaml`;
  files[yaml] = files[yaml]!.replace(/^name: .*$/m, `name: ${name}`);
  return files;
}

export function invalidFactoryFolder(): Record<string, string> {
  return {
    ...validFactoryFolder(),
    [`${FACTORY_FOLDER}/factory.yaml`]: 'schemaVersion: "0.1"\n',
  };
}
export const INVALID_FIRST_REASON =
  ".prumod-factory/factory.yaml: /: 'name' must have required property 'name'; " +
  "/: 'repositories' must have required property 'repositories'; " +
  "/: 'workerDefaults' must have required property 'workerDefaults' [OFS factory.schema.json]";

export function folderWithoutFactory(): Record<string, string> {
  return { [`${FACTORY_FOLDER}/notes.md`]: "a folder without factory.yaml" };
}
