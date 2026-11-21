/**
 * Stakes: stakes/<name>.md in a definition. The file name without extension is the stake's identity,
 * the front matter holds `check` and `suspended`, and the body is the rule text.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";

import { FRONT_MATTER, loadYaml, type Dict, type SchedulerSettings } from "./config.js";
import { codepointCompare, findCoreDir, isDir } from "./paths.js";
import type { Phase, Schedule } from "./schedule.js";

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
  /** Next due time, or null when the stake has not been scheduled yet (or is pending a stuck reset) and attaches on the next run. */
  due_at: Date | null;
}

/** True when a stored schedule row reached the stuck threshold and the stake's rule or check has since changed, so it restarts at learning. */
export function isStuckReset(
  stake: Pick<Stake, "rule" | "check">,
  stored: Pick<StoredStakeSchedule, "lapses" | "content_hash">,
  settings: Pick<SchedulerSettings, "stuck_threshold_lapses">,
): boolean {
  return stored.lapses >= settings.stuck_threshold_lapses && stored.content_hash !== null && stored.content_hash !== stakeContentHash(stake);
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
    due_at: effective?.due_at ?? null,
  };
}

/** Build summaries for every active stake in a definition, ordered by stake name. */
export function summarizeStakes(
  stakes: ReadonlyMap<string, Stake>,
  schedules: readonly (StoredStakeSchedule & { stake: string })[],
  settings: Pick<SchedulerSettings, "starting_ease_percent" | "stuck_threshold_lapses" | "max_gap_days">,
): StakeSummary[] {
  const byName = new Map(schedules.map((s) => [s.stake, s]));
  return [...stakes.values()]
    .sort((a, b) => codepointCompare(a.name, b.name))
    .map((stake) => stakeSummary(stake, byName.get(stake.name) ?? null, settings));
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
