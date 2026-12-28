import { basename, dirname } from "node:path";

import type { Dict } from "./config.js";
import { expandCron, timezoneProblem } from "./cron.js";
import { parseMatcher } from "./matcher.js";

const ASSIGNMENT_KEYS = ["repos", "labels", "assignees", "authors", "skip_bots"];
const COMMENT_KEYS = ["repos", "labels", "authors", "keywords", "skip_bots"];

const GITHUB_EVENTS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ["issue_assigned", ASSIGNMENT_KEYS],
  ["issue_labeled", ASSIGNMENT_KEYS],
  ["issue_commented", COMMENT_KEYS],
  ["pull_request_commented", COMMENT_KEYS],
]);

const BOT_EVENTS: ReadonlySet<string> = new Set(["issue_assigned", "issue_labeled"]);

const CASE_INSENSITIVE_KEYS = new Set(["repos", "assignees", "authors"]);

function checkGitHubFilter(file: string, event: string, keys: ReadonlyArray<string>, filter: Dict): void {
  for (const [key, value] of Object.entries(filter)) {
    if (!keys.includes(key)) throw new Error(`${file}: unknown filter key '${key}' for github/${event}`);
    if (key === "keywords") throw new Error(`${file}: filter key 'keywords' is not supported yet`);
    if (key === "skip_bots") {
      const skipped = value === undefined || value === null || value === "all";
      if (!skipped && !(value === "none" && BOT_EVENTS.has(event)))
        throw new Error(`${file}: filter key 'skip_bots' is not supported yet (skip_bots: ${String(value)})`);
      continue;
    }
    const parsed = parseMatcher(value, { ignoreCase: CASE_INSENSITIVE_KEYS.has(key) });
    if ("problem" in parsed) {
      throw new Error(
        parsed.problem === "shape"
          ? `${file}: filter '${key}' must be a list or an in/not_in object of strings`
          : `${file}: filter '${key}': ${parsed.problem}`,
      );
    }
  }
}

const isUnnamed = (schedule: Dict): boolean => schedule.name === undefined || schedule.name === null;

function readScheduleTrigger(file: string, trigger: Dict): Dict {
  if (trigger.filter !== undefined) throw new Error(`${file}: schedule triggers take no filter`);
  if (!isUnnamed(trigger.schedule))
    throw new Error(`${file}: schedule.name is not supported yet (schedule '${trigger.schedule.name}')`);
  const name = basename(dirname(file));
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error(
      `${file}: an automation with a schedule trigger must be named with letters, digits, '.', '_' and '-' only: its runs' keys carry the name`,
    );
  }
  const expanded = expandCron(trigger.schedule.cron);
  if ("problem" in expanded) throw new Error(`${file}: schedule cron '${trigger.schedule.cron}': ${expanded.problem}`);
  const zoneProblem = trigger.timezone === undefined ? null : timezoneProblem(trigger.timezone);
  if (zoneProblem) throw new Error(`${file}: schedule ${zoneProblem}`);
  return {
    provider: "schedule",
    event: "cron_fired",
    cron: expanded.cron,
    ...(trigger.timezone === undefined ? {} : { timezone: trigger.timezone }),
  };
}

export function readOfsTriggers(file: string, entries: ReadonlyArray<Dict>): Array<Dict> {
  const schedules = entries.filter(({ provider, event }) => provider === "schedule" && event === "cron_fired");
  if (schedules.filter(({ schedule }) => isUnnamed(schedule)).length > 1)
    throw new Error(`${file}: at most one schedule trigger may omit schedule.name`);
  if (schedules.length > 1)
    throw new Error(`${file}: more than one schedule trigger in an automation is not supported yet`);
  return entries.map((trigger) => {
    const { provider, event } = trigger;
    if (provider === "schedule" && event === "cron_fired") return readScheduleTrigger(file, trigger);
    const keys = provider === "github" ? GITHUB_EVENTS.get(event) : undefined;
    if (keys === undefined) throw new Error(`${file}: trigger '${provider}/${event}' is not supported yet`);
    if (trigger.timezone !== undefined) throw new Error(`${file}: timezone belongs to schedule triggers`);
    checkGitHubFilter(file, event, keys, trigger.filter ?? {});
    return { provider, event, filter: trigger.filter ?? {} };
  });
}
