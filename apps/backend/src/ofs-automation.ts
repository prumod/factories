/**
 * The triggers of a 0.1 automation, in Warp's syntax. The schema accepts any `filter` object, so this module holds the
 * rules: the GitHub events and filter keys this factory runs, the matchers (`in`, `not_in`, a plain list), and the
 * `schedule` of a `cron_fired` trigger with our `timezone`.
 */
import { basename, dirname } from "node:path";

import type { Dict } from "./config.js";
import { expandCron, timezoneProblem } from "./cron.js";
import { parseMatcher } from "./matcher.js";

const ASSIGNMENT_KEYS = ["repos", "labels", "assignees", "authors", "skip_bots"];
const COMMENT_KEYS = ["repos", "labels", "authors", "keywords", "skip_bots"];

/** The filter keys Warp documents for each GitHub event this factory runs. */
const GITHUB_EVENTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  issue_assigned: ASSIGNMENT_KEYS,
  issue_labeled: ASSIGNMENT_KEYS,
  issue_commented: COMMENT_KEYS,
  pull_request_commented: COMMENT_KEYS,
};

/** The enumerating filter an event's intake searches by: without values to search for, it can find nothing. */
const SEARCH_KEYS: Readonly<Record<string, { key: string; noun: string }>> = {
  issue_assigned: { key: "assignees", noun: "login" },
  issue_labeled: { key: "labels", noun: "label" },
};

function checkGitHubFilter(file: string, event: string, filter: Dict): void {
  for (const [key, value] of Object.entries(filter)) {
    if (!GITHUB_EVENTS[event]!.includes(key))
      throw new Error(`${file}: unknown filter key '${key}' for github/${event}`);
    if (key === "keywords") throw new Error(`${file}: filter key 'keywords' is not supported yet`);
    if (key === "skip_bots") {
      // Bots' events never start a run, which is what `all` (Warp's default) asks for.
      if (value !== undefined && value !== null && value !== "all")
        throw new Error(`${file}: filter key 'skip_bots' is not supported yet`);
      continue;
    }
    const parsed = parseMatcher(value);
    if ("problem" in parsed) {
      throw new Error(
        parsed.problem === "shape"
          ? `${file}: filter '${key}' must be a list or an in/not_in object of strings`
          : `${file}: filter '${key}': ${parsed.problem}`,
      );
    }
  }
  const search = SEARCH_KEYS[event];
  if (search && parseMatcherIn(filter[search.key]).length === 0) {
    throw new Error(`${file}: ${event} needs filter '${search.key}' to list at least one ${search.noun} in`);
  }
}

function parseMatcherIn(value: unknown): ReadonlyArray<string> {
  const parsed = parseMatcher(value);
  return "matcher" in parsed ? parsed.matcher.in : [];
}

function readScheduleTrigger(file: string, trigger: Dict): Dict {
  if (trigger.filter !== undefined) throw new Error(`${file}: schedule triggers take no filter`);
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

/** The triggers of the automation at `file`, checked, in the shape the engine's intake reads. */
export function readOfsTriggers(file: string, entries: ReadonlyArray<Dict>): Array<Dict> {
  return entries.map((trigger) => {
    const { provider, event } = trigger;
    if (provider === "schedule" && event === "cron_fired") return readScheduleTrigger(file, trigger);
    if (provider !== "github" || GITHUB_EVENTS[event] === undefined) {
      throw new Error(`${file}: trigger '${provider}/${event}' is not supported yet`);
    }
    if (trigger.timezone !== undefined) throw new Error(`${file}: timezone belongs to schedule triggers`);
    checkGitHubFilter(file, event, trigger.filter ?? {});
    return { provider, event, filter: trigger.filter ?? {} };
  });
}
