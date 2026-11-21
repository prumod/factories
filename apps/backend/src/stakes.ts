/**
 * Stakes: stakes/<name>.md in a definition. The file name without extension is the stake's identity,
 * the front matter holds `check` and `suspended`, and the body is the rule text.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";

import { FRONT_MATTER, loadYaml, type Dict } from "./config.js";
import { findCoreDir, isDir } from "./paths.js";

/** A stake's check, in the same two forms as a deliverable's verification: a command or a criterion. */
export type StakeCheck = string | { run: string };

export interface Stake {
  name: string;
  check: StakeCheck;
  suspended: boolean;
  /** The body of the file: the rule as the agent reads it. */
  rule: string;
}

/** Content hash of a stake's rule text and check (ignoring `suspended` and YAML formatting). */
export function stakeContentHash(stake: Pick<Stake, "rule" | "check">): string {
  const check = typeof stake.check === "string" ? ["criterion", stake.check] : ["run", stake.check.run];
  return createHash("sha256").update(JSON.stringify([stake.rule, check])).digest("hex");
}

export const STAKES_DIR = "stakes";
export const STAKE_SCHEMA = "stake.schema.json";

/** Load every stakes/<name>.md under a definition directory; throws one error that names each bad file. */
export function loadStakes(definitionDir: string, coreDir: string = findCoreDir()): Map<string, Stake> {
  const dir = join(definitionDir, STAKES_DIR);
  const stakes = new Map<string, Stake>();
  if (!isDir(dir)) return stakes;
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(
    JSON.parse(readFileSync(join(coreDir, "schemas", STAKE_SCHEMA), "utf-8")) as Dict,
  );
  const problems: string[] = [];
  for (const file of readdirSync(dir).sort()) {
    const where = `${STAKES_DIR}/${file}`;
    if (!file.endsWith(".md")) {
      problems.push(`${where}: not a stake: ${STAKES_DIR}/ holds only .md files`);
      continue;
    }
    const m = FRONT_MATTER.exec(readFileSync(join(dir, file), "utf-8"));
    if (!m) {
      problems.push(`${where}: missing YAML front matter between --- lines`);
      continue;
    }
    let front: unknown;
    try {
      front = loadYaml(m[1]!);
    } catch (e) {
      problems.push(`${where}: front matter is not valid YAML: ${(e as Error).message}`);
      continue;
    }
    const before = problems.length;
    if (!m[2]!.trim()) problems.push(`${where}: body is empty`);
    if (!validate(front)) {
      for (const e of validate.errors ?? []) problems.push(`${where}: ${e.instancePath || "(root)"} ${e.message} [schema ${STAKE_SCHEMA}]`);
    }
    if (problems.length > before) continue;
    const f = front as Dict;
    const name = basename(file, ".md");
    stakes.set(name, { name, check: f.check, suspended: f.suspended, rule: m[2]!.trim() });
  }
  if (problems.length > 0) throw new Error(`stakes: ${problems.join("; ")}`);
  return stakes;
}
