import { describe, expect } from "vitest";
import {
  DAY_MS,
  MINUTE_MS,
  NEW_STAKE,
  STORES,
  dueAfter,
  editStakes,
  graduate,
  memorized,
  nextRun,
  recalled,
  stakeOf,
} from "./stakes-harness.js";

describe.each(STORES)("stakes: lapses and relearning (%s)", (_store, storeTest, start) => {
  storeTest(
    "Again sends a stake to relearning as enforced, then returns it to review with a 1-day gap and 20 points less ease",
    async () => {
      const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], graduating_interval_days: 10 });
      let at = await graduate(s);
      at = await dueAfter(s, at, 10, "lapse-1", "again");

      s.w.clock.t = at + 10 * MINUTE_MS - 1;
      expect(await nextRun(s, "relearn-early")).toEqual({ kinds: [], ruleInPrompt: false });

      s.w.clock.t = at + 10 * MINUTE_MS;
      at = await memorized(s, "relearn-1");

      at = await dueAfter(s, at, 1, "rev-1", "good");
      at = await dueAfter(s, at, 3, "rev-2", "good");
      await dueAfter(s, at, 7, "rev-3", "good");
    },
  );

  storeTest("multiple relearning steps each attach as enforced before returning to review", async () => {
    const s = await start(
      { "no-any.md": NEW_STAKE },
      { learning_steps_minutes: [1], relearning_steps_minutes: [5, 30] },
    );
    let at = await graduate(s);
    at = await dueAfter(s, at, 1, "lapse-1", "again");

    s.w.clock.t = at + 5 * MINUTE_MS - 1;
    expect(await nextRun(s, "r1-early")).toEqual({ kinds: [], ruleInPrompt: false });
    s.w.clock.t = at + 5 * MINUTE_MS;
    at = await memorized(s, "r1");

    s.w.clock.t = at + 30 * MINUTE_MS - 1;
    expect(await nextRun(s, "r2-early")).toEqual({ kinds: [], ruleInPrompt: false });
    s.w.clock.t = at + 30 * MINUTE_MS;
    at = await memorized(s, "r2");

    await dueAfter(s, at, 1, "rev-after", "good");
  });

  storeTest(
    "new_interval_percent scales the old gap with a floor at minimum_interval_days, and ease floors at 130%",
    async () => {
      const s = await start(
        { "no-any.md": NEW_STAKE },
        {
          learning_steps_minutes: [1],
          graduating_interval_days: 20,
          starting_ease_percent: 145,
          relearning_steps_minutes: [10],
          new_interval_percent: 50,
          minimum_interval_days: 3,
        },
      );
      let at = await graduate(s);
      for (const [n, expectedGap] of [
        [1, 20],
        [2, 10],
        [3, 5],
        [4, 3],
      ] as const) {
        at = await dueAfter(s, at, expectedGap, `lapse-${n}`, "again");
        s.w.clock.t = at + 10 * MINUTE_MS;
        at = await memorized(s, `relearn-${n}`);
      }
      await dueAfter(s, at, 3, "after-floor", "good");

      const f = await start(
        { "no-any.md": NEW_STAKE },
        {
          learning_steps_minutes: [1],
          graduating_interval_days: 20,
          starting_ease_percent: 145,
          relearning_steps_minutes: [10],
          new_interval_percent: 100,
          minimum_interval_days: 1,
        },
      );
      let fat = await graduate(f);
      for (const n of [1, 2]) {
        fat = await dueAfter(f, fat, 20, `ef-lapse-${n}`, "again");
        f.w.clock.t = fat + 10 * MINUTE_MS;
        fat = await memorized(f, `ef-relearn-${n}`);
      }
      fat = await dueAfter(f, fat, 20, "ef-good-1", "good");
      await dueAfter(f, fat, 26, "ef-good-2", "good");
    },
  );

  storeTest("empty relearning_steps_minutes returns a lapsed stake straight to review after its new gap", async () => {
    const s = await start(
      { "no-any.md": NEW_STAKE },
      {
        learning_steps_minutes: [1],
        graduating_interval_days: 10,
        relearning_steps_minutes: [],
        new_interval_percent: 50,
        minimum_interval_days: 1,
      },
    );
    let at = await graduate(s);
    at = await dueAfter(s, at, 10, "lapse-empty", "again");
    await dueAfter(s, at, 5, "rev-empty", "good");
  });
});

describe.each(STORES)("stakes: suspend and resume (%s)", (_store, storeTest, start) => {
  storeTest(
    "suspending in learning keeps the learning step and due time; resuming continues where it stopped",
    async () => {
      const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1, 10] });
      const first = await memorized(s, "run-1");
      expect(await stakeOf(s)).toMatchObject({
        state: "learning",
        dueAt: new Date(first + 10 * MINUTE_MS).toISOString(),
      });

      editStakes(s, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
      expect(await stakeOf(s)).toMatchObject({
        state: "suspended",
        dueAt: new Date(first + 10 * MINUTE_MS).toISOString(),
      });

      s.w.clock.t = first + 5 * MINUTE_MS;
      expect(await nextRun(s, "while-suspended")).toEqual({ kinds: [], ruleInPrompt: false });
      editStakes(s, { "no-any.md": NEW_STAKE });
      expect(await stakeOf(s)).toMatchObject({
        state: "learning",
        dueAt: new Date(first + 10 * MINUTE_MS).toISOString(),
      });

      s.w.clock.t = first + 10 * MINUTE_MS - 1;
      expect(await nextRun(s, "resumed-early")).toEqual({ kinds: [], ruleInPrompt: false });

      s.w.clock.t = first + 10 * MINUTE_MS;
      const graduated = await memorized(s, "resumed-step-1");
      expect(await stakeOf(s)).toMatchObject({
        state: "review",
        gapDays: 1,
        dueAt: new Date(graduated + DAY_MS).toISOString(),
      });

      const s2 = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1, 10] });
      const f2 = await memorized(s2, "run-1");
      editStakes(s2, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
      s2.w.clock.t = f2 + 5 * DAY_MS;
      expect(await nextRun(s2, "past-due-suspended")).toEqual({ kinds: [], ruleInPrompt: false });

      editStakes(s2, { "no-any.md": NEW_STAKE });
      const g2 = await memorized(s2, "past-due-resumed");
      expect(await stakeOf(s2)).toMatchObject({
        state: "review",
        gapDays: 1,
        dueAt: new Date(g2 + DAY_MS).toISOString(),
      });
    },
  );

  storeTest(
    "suspending in review keeps gap, ease, and due time; resuming respects not-due and overdue timing",
    async () => {
      const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], graduating_interval_days: 4 });
      const graduated = await graduate(s);
      const afterHard = await dueAfter(s, graduated, 4, "rev-hard", "hard");
      expect(await stakeOf(s)).toMatchObject({
        state: "review",
        gapDays: 5,
        easePercent: 235,
        dueAt: new Date(afterHard + 5 * DAY_MS).toISOString(),
      });

      s.w.clock.t = afterHard + DAY_MS;
      editStakes(s, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
      expect(await stakeOf(s)).toMatchObject({
        state: "suspended",
        gapDays: 5,
        easePercent: 235,
        dueAt: new Date(afterHard + 5 * DAY_MS).toISOString(),
      });

      s.w.clock.t = afterHard + 3 * DAY_MS;
      expect(await nextRun(s, "rev-susp-1")).toEqual({ kinds: [], ruleInPrompt: false });
      editStakes(s, { "no-any.md": NEW_STAKE });
      expect(await stakeOf(s)).toMatchObject({
        state: "review",
        gapDays: 5,
        easePercent: 235,
        dueAt: new Date(afterHard + 5 * DAY_MS).toISOString(),
      });

      const afterGood = await dueAfter(s, afterHard, 5, "rev-good", "good");
      expect(await stakeOf(s)).toMatchObject({
        state: "review",
        gapDays: 12,
        easePercent: 235,
        dueAt: new Date(afterGood + 12 * DAY_MS).toISOString(),
      });

      editStakes(s, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
      s.w.clock.t = afterGood + 12 * DAY_MS;
      expect(await nextRun(s, "rev-susp-due")).toEqual({ kinds: [], ruleInPrompt: false });
      s.w.clock.t = afterGood + 16 * DAY_MS;
      expect(await nextRun(s, "rev-susp-overdue")).toEqual({ kinds: [], ruleInPrompt: false });

      editStakes(s, { "no-any.md": NEW_STAKE });
      const afterOverdue = await recalled(s, "rev-resumed-overdue", "good");
      expect(await stakeOf(s)).toMatchObject({
        state: "review",
        gapDays: 33,
        easePercent: 235,
        dueAt: new Date(afterOverdue + 33 * DAY_MS).toISOString(),
      });
      await dueAfter(s, afterOverdue, 33, "rev-after-overdue", "good");
    },
  );

  storeTest(
    "suspending in relearning pauses relearning and resumes with the preserved post-lapse gap, ease, and lapses",
    async () => {
      const s = await start(
        { "no-any.md": NEW_STAKE },
        {
          learning_steps_minutes: [1],
          graduating_interval_days: 10,
          relearning_steps_minutes: [10],
          new_interval_percent: 50,
          minimum_interval_days: 1,
        },
      );
      const graduated = await graduate(s);
      const lapsed = await dueAfter(s, graduated, 10, "lapse-1", "again");
      expect(await stakeOf(s)).toMatchObject({ state: "relearning", gapDays: 5, easePercent: 230, lapses: 1 });

      editStakes(s, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
      expect(await stakeOf(s)).toMatchObject({ state: "suspended", gapDays: 5, easePercent: 230, lapses: 1 });

      s.w.clock.t = lapsed + 2 * DAY_MS;
      expect(await nextRun(s, "relearn-susp")).toEqual({ kinds: [], ruleInPrompt: false });

      editStakes(s, { "no-any.md": NEW_STAKE });
      expect(await stakeOf(s)).toMatchObject({ state: "relearning", gapDays: 5, easePercent: 230, lapses: 1 });
      const relearned = await memorized(s, "relearn-resumed");
      expect(await stakeOf(s)).toMatchObject({
        state: "review",
        gapDays: 5,
        easePercent: 230,
        lapses: 1,
        dueAt: new Date(relearned + 5 * DAY_MS).toISOString(),
      });
      await dueAfter(s, relearned, 5, "review-after-relearn-resume", "good");
    },
  );

  storeTest("a stake created suspended stays suspended until resumed, then starts learning", async () => {
    const s = await start(
      { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") },
      { learning_steps_minutes: [1] },
    );
    expect(await stakeOf(s)).toMatchObject({
      state: "suspended",
      gapDays: 0,
      easePercent: 250,
      lapses: 0,
      dueAt: null,
    });
    expect(await nextRun(s, "run-1")).toEqual({ kinds: [], ruleInPrompt: false });

    editStakes(s, { "no-any.md": NEW_STAKE });
    expect(await stakeOf(s)).toMatchObject({ state: "learning", dueAt: null });
    const graduated = await memorized(s, "run-2");
    expect(await stakeOf(s)).toMatchObject({
      state: "review",
      gapDays: 1,
      dueAt: new Date(graduated + DAY_MS).toISOString(),
    });
  });
});
