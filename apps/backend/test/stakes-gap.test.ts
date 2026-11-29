import { describe, expect } from "vitest";
import { doOpenPr, Superseded } from "../src/steps.js";
import type { Dict } from "./step-harness.js";
import {
  DAY_MS,
  MINUTE_MS,
  NEW_STAKE,
  RULE,
  STORES,
  attachmentsOf,
  dueAfter,
  editStakes,
  good,
  grade,
  graderSays,
  graduate,
  implemented,
  memorized,
  nextRun,
  openPr,
} from "./stakes-harness.js";

describe.each(STORES)("stakes: the gap (%s)", (_store, storeTest, start) => {
  storeTest(
    "a new stake stays enforced through its learning steps, then waits out the graduating interval and comes back unaided",
    async () => {
      const s = await start({ "no-any.md": NEW_STAKE });
      // Anki's defaults: learning steps 1 and 10 minutes, graduating interval 1 day.
      const first = await memorized(s, "run-1");
      s.w.clock.t = first + 10 * MINUTE_MS - 1;
      expect(await nextRun(s, "run-2")).toEqual({ kinds: [], ruleInPrompt: false });

      s.w.clock.t = first + 10 * MINUTE_MS;
      const graduated = await memorized(s, "run-3");

      s.w.clock.t = graduated + DAY_MS - 1;
      expect(await nextRun(s, "run-4")).toEqual({ kinds: [], ruleInPrompt: false });

      s.w.clock.t = graduated + DAY_MS;
      expect(await nextRun(s, "run-5")).toEqual({ kinds: ["unaided"], ruleInPrompt: false });
    },
  );

  storeTest("Good and Hard grow the gap and Hard lowers ease by 15 points", async () => {
    // Default ease 250%: 1d -> Good 3d -> Good 8d -> Hard 10d (ease 235%) -> Good 24d (not 25d).
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1] });
    let at = await graduate(s);
    at = await dueAfter(s, at, 1, "rev-1", "good");
    at = await dueAfter(s, at, 3, "rev-2", "good");
    at = await dueAfter(s, at, 8, "rev-3", "hard");
    at = await dueAfter(s, at, 10, "rev-4", "good");
    await dueAfter(s, at, 24, "rev-5", "good");
  });

  storeTest(
    "Hard at 1 day floors at 2 days, and Easy grows by the easy bonus and raises ease by 15 points",
    async () => {
      // Hard from 1d: round(1 * 1.2) = 1, floored at current + 1 = 2d.
      const h = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1] });
      let hat = await graduate(h);
      hat = await dueAfter(h, hat, 1, "hard-1", "hard");
      await dueAfter(h, hat, 2, "hard-2", "good");

      // Easy from 1d: round(1 * 2.5 * 1.3) = 3, floored at good + 1 = 4d, ease 265% -> Good 11d -> Easy 38d.
      const e = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1] });
      let eat = await graduate(e);
      eat = await dueAfter(e, eat, 1, "easy-1", "easy");
      eat = await dueAfter(e, eat, 4, "easy-2", "good");
      eat = await dueAfter(e, eat, 11, "easy-3", "easy");
      await dueAfter(e, eat, 38, "easy-4", "good");
    },
  );

  storeTest("ease stops dropping at the 130% floor", async () => {
    // Starting 140% on 20d -> Hard 24d (130%) -> Hard 29d (stays 130%, not 115%) -> Good 38d (not 36d).
    const s = await start(
      { "no-any.md": NEW_STAKE },
      { learning_steps_minutes: [1], graduating_interval_days: 20, starting_ease_percent: 140 },
    );
    let at = await graduate(s);
    at = await dueAfter(s, at, 20, "floor-1", "hard");
    at = await dueAfter(s, at, 24, "floor-2", "hard");
    at = await dueAfter(s, at, 29, "floor-3", "good");
    await dueAfter(s, at, 38, "floor-4", "good");
  });

  storeTest(
    "an idle factory waits for the next run, and overdue reviews widen Good and Easy (not Hard) by Anki's arithmetic",
    async () => {
      const s = await start(
        { "a-hard.md": NEW_STAKE, "b-good.md": NEW_STAKE, "c-easy.md": NEW_STAKE },
        { learning_steps_minutes: [1], graduating_interval_days: 4 },
      );
      await implemented(s, "run-1");
      await openPr(s, "run-1");
      const graduated = s.w.clock.now();

      // Factory stays idle 10 days past the 4-day gap (14 days total); all three wait in the queue for the next run.
      s.w.clock.t = graduated + 14 * DAY_MS;
      await s.newRun("overdue");
      expect(await implemented(s, "overdue")).not.toContain(RULE);
      expect((await attachmentsOf(s, "overdue")).map((a) => [a.stake, a.kind])).toEqual([
        ["a-hard", "unaided"],
        ["b-good", "unaided"],
        ["c-easy", "unaided"],
      ]);
      s.w.results.grade = graderSays(
        good("a-hard", { grade: "hard" }),
        good("b-good", { grade: "good" }),
        good("c-easy", { grade: "easy" }),
      );
      await grade(s, "overdue");
      await openPr(s, "overdue");
      const at = s.w.clock.now();

      // With gap 4d, ease 250%, 10 days late: Hard = round(4 * 1.2) = 5d; Good = round((4 + 5) * 2.5) = 23d; Easy = round((4 + 10) * 2.5 * 1.3) = 46d.
      const dueAt = async (id: string, ms: number) => {
        s.w.clock.t = ms;
        await s.newRun(id);
        await implemented(s, id);
        return (await attachmentsOf(s, id)).map((a) => a.stake);
      };
      expect(await dueAt("p-1", at + 5 * DAY_MS - 1)).toEqual([]);
      expect(await dueAt("p-2", at + 5 * DAY_MS)).toEqual(["a-hard"]);
      expect(await dueAt("p-3", at + 23 * DAY_MS - 1)).toEqual(["a-hard"]);
      expect(await dueAt("p-4", at + 23 * DAY_MS)).toEqual(["a-hard", "b-good"]);
      expect(await dueAt("p-5", at + 46 * DAY_MS - 1)).toEqual(["a-hard", "b-good"]);
      expect(await dueAt("p-6", at + 46 * DAY_MS)).toEqual(["a-hard", "b-good", "c-easy"]);
    },
  );

  storeTest("scheduler settings (hard interval, easy bonus, interval modifier) govern the gaps", async () => {
    const s = await start(
      { "a-hard.md": NEW_STAKE, "b-good.md": NEW_STAKE, "c-easy.md": NEW_STAKE },
      {
        learning_steps_minutes: [1],
        graduating_interval_days: 10,
        hard_interval_percent: 100,
        easy_bonus_percent: 150,
        interval_modifier_percent: 80,
      },
    );
    await implemented(s, "run-1");
    await openPr(s, "run-1");
    s.w.clock.t += 10 * DAY_MS;

    await s.newRun("rev");
    await implemented(s, "rev");
    s.w.results.grade = graderSays(
      good("a-hard", { grade: "hard" }),
      good("b-good", { grade: "good" }),
      good("c-easy", { grade: "easy" }),
    );
    await grade(s, "rev");
    await openPr(s, "rev");
    const at = s.w.clock.now();

    // hardFactor=1.0 -> no current+1 floor: Hard = round(10 * 1.0 * 0.8) = 8d; Good = round(10 * 2.5 * 0.8) = 20d; Easy = round(10 * 2.5 * 1.5 * 0.8) = 30d.
    const dueAt = async (id: string, ms: number) => {
      s.w.clock.t = ms;
      await s.newRun(id);
      await implemented(s, id);
      return (await attachmentsOf(s, id)).map((a) => a.stake);
    };
    expect(await dueAt("m-1", at + 8 * DAY_MS - 1)).toEqual([]);
    expect(await dueAt("m-2", at + 8 * DAY_MS)).toEqual(["a-hard"]);
    expect(await dueAt("m-3", at + 20 * DAY_MS - 1)).toEqual(["a-hard"]);
    expect(await dueAt("m-4", at + 20 * DAY_MS)).toEqual(["a-hard", "b-good"]);
    expect(await dueAt("m-5", at + 30 * DAY_MS - 1)).toEqual(["a-hard", "b-good"]);
    expect(await dueAt("m-6", at + 30 * DAY_MS)).toEqual(["a-hard", "b-good", "c-easy"]);
  });

  storeTest("hard_interval_percent below 100 shrinks the Hard gap while Good still floors at current + 1", async () => {
    const s = await start(
      { "a-hard.md": NEW_STAKE, "b-good.md": NEW_STAKE },
      {
        learning_steps_minutes: [1],
        graduating_interval_days: 10,
        hard_interval_percent: 80,
        interval_modifier_percent: 40,
      },
    );
    await implemented(s, "run-1");
    await openPr(s, "run-1");
    s.w.clock.t += 10 * DAY_MS;

    await s.newRun("rev");
    await implemented(s, "rev");
    s.w.results.grade = graderSays(good("a-hard", { grade: "hard" }), good("b-good", { grade: "good" }));
    await grade(s, "rev");
    await openPr(s, "rev");
    const at = s.w.clock.now();

    // hardFactor=0.8 (<=1): Hard = round(10 * 0.8 * 0.4) = 3d (no current+1 floor); Good = max(round(10 * 2.5 * 0.4)=10, current+1=11) = 11d.
    const dueAt = async (id: string, ms: number) => {
      s.w.clock.t = ms;
      await s.newRun(id);
      await implemented(s, id);
      return (await attachmentsOf(s, id)).map((a) => a.stake);
    };
    expect(await dueAt("h-1", at + 3 * DAY_MS - 1)).toEqual([]);
    expect(await dueAt("h-2", at + 3 * DAY_MS)).toEqual(["a-hard"]);
    expect(await dueAt("h-3", at + 11 * DAY_MS - 1)).toEqual(["a-hard"]);
    expect(await dueAt("h-4", at + 11 * DAY_MS)).toEqual(["a-hard", "b-good"]);
  });

  storeTest(
    "one run carries enforced and unaided stakes at once, prompts only the enforced rule, and advances both at OPEN_PR",
    async () => {
      const secondRule = "Document every exported function.";
      const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1, 10] });
      const graduated = await graduate(s);
      editStakes(s, {
        "docs.md": `---\ncheck: Every exported function has a doc comment.\nsuspended: false\n---\n${secondRule}\n`,
      });

      s.w.clock.t = graduated + DAY_MS;
      await s.newRun("mixed");
      const prompt = await implemented(s, "mixed");
      expect(prompt).toContain(secondRule);
      expect(prompt).not.toContain(RULE);
      expect((await attachmentsOf(s, "mixed")).map((a) => [a.stake, a.kind])).toEqual([
        ["docs", "enforced"],
        ["no-any", "unaided"],
      ]);

      s.w.results.grade = graderSays(good("no-any", { grade: "good" }));
      await grade(s, "mixed");
      await openPr(s, "mixed");
      const at = s.w.clock.now();

      // `docs` waits its 10-minute learning step; `no-any` waits its 3-day review gap.
      s.w.clock.t = at + 10 * MINUTE_MS - 1;
      await s.newRun("p-1");
      await implemented(s, "p-1");
      expect(await attachmentsOf(s, "p-1")).toEqual([]);
      s.w.clock.t = at + 10 * MINUTE_MS;
      await s.newRun("p-2");
      await implemented(s, "p-2");
      expect((await attachmentsOf(s, "p-2")).map((a) => [a.stake, a.kind])).toEqual([["docs", "enforced"]]);
      s.w.clock.t = at + 3 * DAY_MS - 1;
      await s.newRun("p-3");
      await implemented(s, "p-3");
      expect((await attachmentsOf(s, "p-3")).map((a) => [a.stake, a.kind])).toEqual([["docs", "enforced"]]);
      s.w.clock.t = at + 3 * DAY_MS;
      await s.newRun("p-4");
      await implemented(s, "p-4");
      expect((await attachmentsOf(s, "p-4")).map((a) => [a.stake, a.kind])).toEqual([
        ["docs", "enforced"],
        ["no-any", "unaided"],
      ]);
    },
  );

  storeTest("an escalated or rejected run does not move the schedule, even after GRADE", async () => {
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1] });
    const graduated = await graduate(s);

    s.w.clock.t = graduated + DAY_MS;
    expect(await nextRun(s, "esc")).toEqual({ kinds: ["unaided"], ruleInPrompt: false });
    s.w.results.grade = graderSays(good("no-any", { grade: "easy" }));
    await grade(s, "esc");
    await s.w.ctx.db.transition("esc", "ESCALATED", "stopped");

    // Still due at once on the next run: the schedule never moved.
    expect(await nextRun(s, "after-esc")).toEqual({ kinds: ["unaided"], ruleInPrompt: false });
    s.w.results.grade = graderSays(good("no-any", { grade: "good" }));
    await grade(s, "after-esc");
    await s.w.ctx.db.transition("after-esc", "REJECTED", "closed");

    expect(await nextRun(s, "after-rej")).toEqual({ kinds: ["unaided"], ruleInPrompt: false });
  });

  storeTest(
    "CI failure on OPEN_PR does not move the schedule; a fix attempt's new grade moves it when CI passes",
    async () => {
      const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1] });
      const graduated = await graduate(s);

      s.w.clock.t = graduated + DAY_MS;
      expect(await nextRun(s, "ci-run")).toEqual({ kinds: ["unaided"], ruleInPrompt: false });
      s.w.results.grade = graderSays(good("no-any", { grade: "easy" }));
      await grade(s, "ci-run");

      // First OPEN_PR hits CI failure: schedule must stay untouched.
      s.w.gh.workflowRuns = async () => [
        { id: 9, name: "ci", status: "completed", conclusion: "failure", html_url: "https://ci.example.test/fail" },
      ];
      await openPr(s, "ci-run");

      // Fix attempt drops old grades, re-grades as Hard (2d, not Easy's 4d), then CI passes.
      await s.fixAttemptAfterCi("ci-run");
      await implemented(s, "ci-run");
      s.w.results.grade = graderSays(good("no-any", { grade: "hard" }));
      await grade(s, "ci-run");
      s.w.gh.workflowRuns = async () => [
        { name: "ci", status: "completed", conclusion: "success", html_url: "https://ci.example.test/ok" },
      ];
      await openPr(s, "ci-run");
      const at = s.w.clock.now();

      await dueAfter(s, at, 2, "after-ci", "good");
    },
  );

  storeTest("retrying OPEN_PR and concurrent runs do not double-advance a stake's schedule", async () => {
    const s = await start({ "no-any.md": NEW_STAKE });
    // Two runs for separate issues enter IMPLEMENT concurrently while the stake is at learning step 0.
    expect(await nextRun(s, "run-1")).toEqual({ kinds: ["enforced"], ruleInPrompt: true });
    s.w.gh.issue(8, { title: "Second feature", labels: s.w.run.ticket.labels });
    const ticket8 = (await s.w.ctx.intake.get(`${s.w.ctx.cfg.targetRepo}#8`)) as unknown as Dict;
    await s.newRun("concurrent", ticket8);
    expect(await implemented(s, "concurrent")).toContain(RULE);
    expect((await attachmentsOf(s, "concurrent")).map((a) => a.kind)).toEqual(["enforced"]);

    // run-1 finishes OPEN_PR (moves stake to step 1, due in 10m), then retries OPEN_PR on the same state_seq.
    await openPr(s, "run-1");
    const first = s.w.clock.now();
    await doOpenPr(s.w.ctx, (await s.w.ctx.db.getRun("run-1"))!, await s.step("run-1", 2));
    // concurrent run also finishes OPEN_PR after run-1 already moved the stake.
    await openPr(s, "concurrent");

    // At +10m, the stake is still at step 1 (enforced), not graduated to review.
    s.w.clock.t = first + 10 * MINUTE_MS;
    expect(await nextRun(s, "after")).toEqual({ kinds: ["enforced"], ruleInPrompt: true });
  });

  storeTest(
    "a run that leaves OPEN_PR while waiting for CI throws Superseded and does not move the schedule",
    async () => {
      const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1] });
      expect(await nextRun(s, "run-1")).toEqual({ kinds: ["enforced"], ruleInPrompt: true });
      const { db } = s.w.ctx;
      const head = (await db.getRun("run-1"))!.head_sha!;
      await db.updateRun("run-1", {
        verdict: { verdict: "pass", commit_sha: head, model: "m", tamper_check: "clean", summary: "ok", checks: [] },
      });
      await db.transition("run-1", "OPEN_PR", "verified");
      const run = (await db.getRun("run-1"))!;
      const step = await s.step("run-1");
      s.w.gh.workflowRuns = async () => {
        await db.transition("run-1", "ESCALATED", "timed out");
        return [{ name: "ci", status: "completed", conclusion: "success", html_url: "https://ci.example.test/ok" }];
      };
      await expect(doOpenPr(s.w.ctx, run, step)).rejects.toBeInstanceOf(Superseded);

      // Still enforced on the next run: never graduated.
      expect(await nextRun(s, "after")).toEqual({ kinds: ["enforced"], ruleInPrompt: true });
    },
  );
});
