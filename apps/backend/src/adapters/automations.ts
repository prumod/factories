/** The intake adapters a factory's automations call for: GitHub events on its target repository, and schedules. */
import type { Config } from "../config.js";
import { DEFAULT_GRACE_S, isScheduleRef, ScheduleIntake } from "./schedule.js";
import { GitHubIntake } from "./github.js";
import type { EventTrigger, GitHubApi, Trigger } from "./github.js";
import { CompositeIntake } from "./intake.js";
import type { IntakeAdapter } from "./intake.js";

/** An intake for the refs `matches` accepts. */
export interface IntakeSource {
  matches: (ref: string) => boolean;
  adapter: IntakeAdapter;
}

/**
 * The intake of a factory's automations. The GitHub triggers of every automation (in the order of their automation's
 * name) become one GitHubIntake, which takes every ref the other sources do not; the schedule triggers become a
 * ScheduleIntake; `extra` sources (the Board) come before the GitHub one. A firing may start its run up to two poll
 * intervals late (at least DEFAULT_GRACE_S), so a slow poll never skips one.
 */
export function automationIntake(
  cfg: Config,
  gh: GitHubApi,
  opts: { now?: () => Date; extra?: ReadonlyArray<IntakeSource> } = {},
): IntakeAdapter {
  const triggers: Array<Trigger | EventTrigger> = cfg
    .githubTriggers()
    .map((t) =>
      t.event === "issue_assigned" ? ([t.name, t.assignees, t.labels, t.authors] as const) : { ...t, event: t.event },
    );
  const github = new GitHubIntake(gh, cfg.targetRepo, triggers, opts.now ? { now: opts.now } : {});
  const schedules = cfg.scheduleTriggers();
  const sources: Array<IntakeSource> = [];
  if (schedules.length > 0) {
    const graceS = Math.max(DEFAULT_GRACE_S, 2 * cfg.pollIntervalS);
    sources.push({
      matches: isScheduleRef,
      adapter: new ScheduleIntake({
        repo: cfg.targetRepo,
        triggers: schedules,
        graceS,
        ...(opts.now ? { now: opts.now } : {}),
      }),
    });
  }
  sources.push(...(opts.extra ?? []));
  return sources.length === 0 ? github : new CompositeIntake([...sources, { matches: () => true, adapter: github }]);
}
