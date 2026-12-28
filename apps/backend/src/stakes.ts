/**
 * Stakes: stakes/<name>.md in a definition. The file name without extension is the stake's identity,
 * the front matter holds `check` and `suspended`, and the body is the rule text.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv/dist/2020.js";
import { YAMLParseError } from "yaml";

import { FRONT_MATTER, loadYaml } from "./config.js";
import type { Dict, SchedulerSettings } from "./config.js";
import { codepointCompare, findCoreDir, isDir } from "./paths.js";
import type { Phase, Schedule } from "./schedule.js";

export const STAKE_GRADING_PROMPT = `Grade each unaided Stake attachment against the change and the implementer's transcript.
The implementer worked without seeing these rules. Judge whether the change kept each rule and how much effort that took.

Read grade-context.json, change.diff and implement-transcript.jsonl in /workspace/.factory.
Write one grade per attachment. Use the command's recorded exit code for command checks and cite the evidence for criterion violations.
Leave the code untouched and write only the grading result.`;

/** A stake's check, in the same two forms as a deliverable's verification: a command or a criterion. */
export type StakeCheck = string | { run: string };

/** Redact secrets from a stake's check (criterion text or command string). */
export function redactStakeCheck(check: StakeCheck, redact: (text: string) => string): StakeCheck {
  return typeof check === "string" ? redact(check) : { run: redact(check.run) };
}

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
  return createHash("sha256")
    .update(JSON.stringify([stake.rule, check]))
    .digest("hex");
}

/** A stake's display/lifecycle state, derived from its file, stored schedule, and scheduler settings. */
export type StakeState = Phase | "suspended" | "stuck" | "ready_to_throw_out";

/** The stored schedule fields needed to derive a stake's state and summary. */
export interface StoredStakeSchedule extends Schedule {
  content_hash: string | null;
}

/** A stake's derived state together with its effective schedule fields (for the dashboard and operators). */
export interface StakeSummary {
  name: string;
  rule: string;
  check: StakeCheck;
  suspended: boolean;
  state: StakeState;
  phase: Phase;
  step_index: number;
  gap_days: number;
  ease_percent: number;
  lapses: number;
  /** Next due time, or null when the stake is stuck (waits until edited) or has not been scheduled yet (attaches on the next run). */
  due_at: Date | null;
}

/** True when a stored schedule row reached the stuck threshold and the stake's rule or check has since changed, so it restarts at learning. */
export function isStuckReset(
  stake: Pick<Stake, "rule" | "check">,
  stored: Pick<StoredStakeSchedule, "lapses" | "content_hash">,
  settings: Pick<SchedulerSettings, "stuck_threshold_lapses">,
): boolean {
  return (
    stored.lapses >= settings.stuck_threshold_lapses &&
    stored.content_hash !== null &&
    stored.content_hash !== stakeContentHash(stake)
  );
}

/**
 * Derive a stake's lifecycle state from its file, its stored schedule (null before its first run),
 * and the factory's scheduler settings.
 */
export function deriveStakeState(
  stake: Pick<Stake, "suspended" | "rule" | "check">,
  stored: StoredStakeSchedule | null,
  settings: Pick<SchedulerSettings, "stuck_threshold_lapses" | "max_gap_days">,
): StakeState {
  if (stake.suspended) return "suspended";
  if (stored === null || isStuckReset(stake, stored, settings)) return "learning";
  if (stored.lapses >= settings.stuck_threshold_lapses) return "stuck";
  if (stored.phase === "review" && stored.gap_days >= settings.max_gap_days) return "ready_to_throw_out";
  return stored.phase;
}

/** Combine an active stake definition with its stored schedule (if any) into its derived state and effective schedule summary. */
export function stakeSummary(
  stake: Stake,
  stored: StoredStakeSchedule | null,
  settings: Pick<SchedulerSettings, "starting_ease_percent" | "stuck_threshold_lapses" | "max_gap_days">,
): StakeSummary {
  const state = deriveStakeState(stake, stored, settings);
  const effective = stored === null || isStuckReset(stake, stored, settings) ? null : stored;
  return {
    name: stake.name,
    rule: stake.rule,
    check: stake.check,
    suspended: stake.suspended,
    state,
    phase: effective?.phase ?? "learning",
    step_index: effective?.step_index ?? 0,
    gap_days: effective?.gap_days ?? 0,
    ease_percent: effective?.ease_percent ?? settings.starting_ease_percent,
    lapses: effective?.lapses ?? 0,
    due_at: state === "stuck" ? null : (effective?.due_at ?? null),
  };
}

/** Build summaries for every active stake in a definition, ordered by stake name. */
export function summarizeStakes(
  stakes: ReadonlyMap<string, Stake>,
  schedules: ReadonlyArray<StoredStakeSchedule & { stake: string }>,
  settings: Pick<SchedulerSettings, "starting_ease_percent" | "stuck_threshold_lapses" | "max_gap_days">,
): Array<StakeSummary> {
  const byName = new Map(schedules.map((s) => [s.stake, s]));
  return [...stakes.values()]
    .sort((a, b) => codepointCompare(a.name, b.name))
    .map((stake) => stakeSummary(stake, byName.get(stake.name) ?? null, settings));
}

export const STAKES_DIR = "stakes";
export const STAKE_SCHEMA = "stake.schema.json";

const stakeValidators = new Map<string, ValidateFunction>();

function stakeValidator(coreDir: string): ValidateFunction {
  const path = join(coreDir, "schemas", STAKE_SCHEMA);
  let validate = stakeValidators.get(path);
  if (validate === undefined) {
    validate = new Ajv2020({ allErrors: true, strict: false }).compile(JSON.parse(readFileSync(path, "utf8")) as Dict);
    stakeValidators.set(path, validate);
  }
  return validate;
}

function pathSegments(e: ErrorObject): Array<string> {
  return e.instancePath
    .split("/")
    .slice(1)
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function compareSegments(a: Array<string>, b: Array<string>): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i]!;
    const y = b[i]!;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
      continue;
    }
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

function describeSchemaError(e: ErrorObject): string {
  const p = e.params as Record<string, unknown>;
  if (e.keyword === "required") return `'${p.missingProperty}' is a required property`;
  if (e.keyword === "additionalProperties") return `additional property '${p.additionalProperty}' is not allowed`;
  return e.message ?? e.keyword;
}

export interface ReadStakesResult {
  stakes: Map<string, Stake>;
  /** Relative paths (`stakes/<file>`) of files whose front matter was schema-checked. */
  checked: Array<string>;
  /** Relative paths (`stakes/<file>`) of files whose front matter passed schema validation. */
  ok: Array<string>;
  /** Errors formatted as `stakes/<file>: <message>`. */
  errors: Array<string>;
}

/** Walk and validate every file under stakes/ in a definition directory. Shared by config loading and validate.ts. */
export function readStakes(definitionDir: string, coreDir: string = findCoreDir()): ReadStakesResult {
  const dir = join(definitionDir, STAKES_DIR);
  const stakes = new Map<string, Stake>();
  const checked: Array<string> = [];
  const ok: Array<string> = [];
  const errors: Array<string> = [];
  if (!isDir(dir)) return { stakes, checked, ok, errors };
  const validate = stakeValidator(coreDir);
  for (const file of readdirSync(dir).sort(codepointCompare)) {
    const where = `${STAKES_DIR}/${file}`;
    if (!file.endsWith(".md")) {
      errors.push(`${where}: not a stake: ${STAKES_DIR}/ holds only .md files`);
      continue;
    }
    const m = FRONT_MATTER.exec(readFileSync(join(dir, file), "utf8"));
    if (!m) {
      errors.push(`${where}: missing YAML front matter between --- lines`);
      continue;
    }
    let front: unknown;
    try {
      front = loadYaml(m[1]!);
    } catch (error) {
      if (!(error instanceof YAMLParseError)) throw error;
      errors.push(`${where}: front matter is not valid YAML: ${error.message}`);
      continue;
    }
    const before = errors.length;
    if (!m[2]!.trim()) errors.push(`${where}: body is empty`);
    checked.push(where);
    const doc = front ?? null;
    if (validate(doc)) {
      ok.push(where);
    } else {
      const sorted = [...(validate.errors ?? [])].sort((a, b) => compareSegments(pathSegments(a), pathSegments(b)));
      for (const e of sorted) {
        const at = pathSegments(e).join("/") || "(root)";
        errors.push(`${where}: ${at}: ${describeSchemaError(e)} [schema ${STAKE_SCHEMA}]`);
      }
    }
    if (errors.length > before) continue;
    const f = doc as Dict;
    const name = basename(file, ".md");
    stakes.set(name, { name, check: f.check, suspended: f.suspended, rule: m[2]!.trim() });
  }
  return { stakes, checked, ok, errors };
}

/** Load every stakes/<name>.md under a definition directory; throws one error that names each bad file. */
export function loadStakes(definitionDir: string, coreDir: string = findCoreDir()): Map<string, Stake> {
  const { stakes, errors } = readStakes(definitionDir, coreDir);
  if (errors.length > 0) throw new Error(`stakes: ${errors.join("; ")}`);
  return stakes;
}
