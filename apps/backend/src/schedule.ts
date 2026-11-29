/**
 * The stake schedule: SM-2 as Anki's v3 scheduler implements it (https://docs.ankiweb.net/deck-options.html),
 * without fuzz. Takes a stake's schedule, a grade and the scheduler settings, and returns the new schedule.
 * Pure: the caller reads and stores the schedule and supplies the time.
 */
import type { SchedulerSettings } from "./config.js";

export type Phase = "learning" | "review" | "relearning";
export type Grade = "again" | "hard" | "good" | "easy";
export type AttachmentKind = "enforced" | "unaided";

export interface Schedule {
  phase: Phase;
  /** In learning or relearning: the index of the step the stake is on. */
  step_index: number;
  /** In review: the gap in whole days. */
  gap_days: number;
  ease_percent: number;
  lapses: number;
  due_at: Date;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** Anki's floor on ease. */
const MINIMUM_EASE_PERCENT = 130;
/** Ease change per grade in a review, in percentage points. */
const EASE_DELTA: Readonly<Record<Grade, number>> = { again: -20, hard: -15, good: 0, easy: 15 };

/** The attachment a due stake gets: enforced while it is learning or relearning, unaided (an active recall) in review. */
export function attachmentKind(phase: Phase): AttachmentKind {
  return phase === "review" ? "unaided" : "enforced";
}

/** The schedule after `grade`, answered at `at`. */
export function next(s: Schedule, grade: Grade, settings: SchedulerSettings, at: Date): Schedule {
  if (s.phase === "learning" && (grade === "good" || grade === "easy")) return learn(s, grade, settings, at);
  if (s.phase === "review") return grade === "again" ? lapse(s, settings, at) : review(s, grade, settings, at);
  if (s.phase === "relearning" && grade === "good") return relearn(s, settings, at);
  return s;
}

/** A stake on its learning steps (Anki's learning card). */
function learn(s: Schedule, grade: "good" | "easy", settings: SchedulerSettings, at: Date): Schedule {
  const steps = settings.learning_steps_minutes;
  const i = Math.min(s.step_index, steps.length - 1);
  if (grade === "good" && i + 1 < steps.length) {
    return { ...s, step_index: i + 1, due_at: new Date(at.getTime() + steps[i + 1]! * MINUTE_MS) };
  }
  const gap_days = grade === "good" ? settings.graduating_interval_days : settings.easy_interval_days;
  return {
    ...s,
    phase: "review",
    step_index: 0,
    gap_days,
    ease_percent: settings.starting_ease_percent,
    due_at: new Date(at.getTime() + gap_days * DAY_MS),
  };
}

/** A stake in review passed its recall: Anki's passing intervals for a review that is on time or late. */
function review(s: Schedule, grade: "hard" | "good" | "easy", settings: SchedulerSettings, at: Date): Schedule {
  const current = s.gap_days;
  const daysLate = Math.max(0, Math.floor((at.getTime() - s.due_at.getTime()) / DAY_MS));
  const ease = s.ease_percent / 100;
  const hardFactor = settings.hard_interval_percent / 100;
  const constrain = (days: number, minimum: number) =>
    Math.max(Math.round(days * (settings.interval_modifier_percent / 100)), minimum, 1);
  const hard = constrain(current * hardFactor, hardFactor <= 1 ? 0 : current + 1);
  const good = constrain((current + daysLate / 2) * ease, hardFactor <= 1 ? current + 1 : hard + 1);
  const easy = constrain((current + daysLate) * ease * (settings.easy_bonus_percent / 100), good + 1);
  const gap_days = { hard, good, easy }[grade];
  return {
    ...s,
    gap_days,
    ease_percent: Math.max(MINIMUM_EASE_PERCENT, s.ease_percent + EASE_DELTA[grade]),
    due_at: new Date(at.getTime() + gap_days * DAY_MS),
  };
}

/** A stake in review lapsed (graded Again): drop ease, compute the post-relearning gap, and enter relearning. */
function lapse(s: Schedule, settings: SchedulerSettings, at: Date): Schedule {
  const gap_days = Math.max(
    Math.round(s.gap_days * (settings.new_interval_percent / 100)),
    settings.minimum_interval_days,
    1,
  );
  const ease_percent = Math.max(MINIMUM_EASE_PERCENT, s.ease_percent + EASE_DELTA.again);
  const lapses = s.lapses + 1;
  const steps = settings.relearning_steps_minutes;
  if (steps.length === 0) {
    return {
      ...s,
      phase: "review",
      step_index: 0,
      gap_days,
      ease_percent,
      lapses,
      due_at: new Date(at.getTime() + gap_days * DAY_MS),
    };
  }
  return {
    ...s,
    phase: "relearning",
    step_index: 0,
    gap_days,
    ease_percent,
    lapses,
    due_at: new Date(at.getTime() + steps[0]! * MINUTE_MS),
  };
}

/** A stake on its relearning steps: advance to the next step, or return to review with the lapsed gap. */
function relearn(s: Schedule, settings: SchedulerSettings, at: Date): Schedule {
  const steps = settings.relearning_steps_minutes;
  const i = Math.min(s.step_index, steps.length - 1);
  if (i + 1 < steps.length) {
    return { ...s, step_index: i + 1, due_at: new Date(at.getTime() + steps[i + 1]! * MINUTE_MS) };
  }
  return { ...s, phase: "review", step_index: 0, due_at: new Date(at.getTime() + s.gap_days * DAY_MS) };
}
