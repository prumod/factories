import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { overlaySchema } from "../apps/backend/src/ofs-schema.js";

const vendor = fileURLToPath(new URL("../apps/backend/schemas/open-factory-spec/", import.meta.url));
const upstream = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("Usage: bun scripts/check-ofs-drift.ts <upstream schemas directory>");
const schemaFiles = (directory: string) => readdirSync(directory).filter((name) => name.endsWith(".schema.json"));
const vendorFiles = schemaFiles(vendor);
const upstreamFiles = schemaFiles(upstream);
const files = [...new Set([...vendorFiles, ...upstreamFiles])].sort();
const changed = files.filter(
  (name) =>
    !vendorFiles.includes(name) ||
    !upstreamFiles.includes(name) ||
    !readFileSync(join(vendor, name)).equals(readFileSync(join(upstream, name))),
);
const errors = changed.map((name) => `Changed schema: ${name}`);
for (const name of ["automation.schema.json", "factory.schema.json", "worker.schema.json"]) {
  try {
    overlaySchema(name, JSON.parse(readFileSync(join(upstream, name), "utf8")));
  } catch (error) {
    errors.push(`Overlay: ${name}: ${String(error)}`);
  }
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
