import { describe, expect } from "vitest";
import { GH_TOKEN } from "./step-harness.js";
import {
  DAY_MS,
  MINUTE_MS,
  NEW_STAKE,
  RULE,
  STORES,
  attachmentsOf,
  dueAfter,
  editStakes,
  enforced,
  good,
  grade,
  gradedWithLapse,
  graderSays,
  graduate,
  implement,
  implemented,
  lapseTimes,
  memorized,
  nextRun,
  openPr,
} from "./stakes-harness.js";

describe.each(STORES)("stakes: memorize (%s)", (_store, storeTest, start) => {
  storeTest(
    "a new stake gets one enforced attachment: its rule is in the IMPLEMENT prompt and the run record holds it",
    async () => {
      const s = await start({ "no-any.md": NEW_STAKE });
      expect(await implement(s, "run-1")).toContain(RULE);
      expect(await attachmentsOf(s, "run-1")).toEqual(enforced("run-1", "no-any"));
    },
  );

  storeTest(
    "a fix attempt and a retry reuse the attachments: an edited rule and a new stake wait for the next run",
    async () => {
      const s = await start({ "no-any.md": NEW_STAKE });
      await implement(s, "run-1");
      const edited = "Use unknown instead of any.";
      editStakes(s, {
        "no-any.md": NEW_STAKE.replace(RULE, edited),
        "later.md": "---\ncheck: x\nsuspended: false\n---\nA later rule.\n",
      });

      await s.fixAttempt("run-1");
      for (const prompt of [await implement(s, "run-1"), await implement(s, "run-1", 2)]) {
        expect(prompt).toContain(RULE);
        expect(prompt).not.toContain(edited);
        expect(prompt).not.toContain("A later rule.");
      }
      expect(await attachmentsOf(s, "run-1")).toEqual(enforced("run-1", "no-any"));

      await s.newRun("run-2");
      const next = await implement(s, "run-2");
      expect(next).toContain(edited);
      expect(next).toContain("A later rule.");
      expect(await attachmentsOf(s, "run-2")).toEqual(enforced("run-2", "later", "no-any"));
    },
  );

  storeTest("a run that took no stakes takes none on its fix attempt", async () => {
    const s = await start({});
    await implement(s, "run-1");
    editStakes(s, { "no-any.md": NEW_STAKE });
    await s.fixAttempt("run-1");
    expect(await implement(s, "run-1")).not.toContain(RULE);
    expect(await attachmentsOf(s, "run-1")).toEqual([]);
  });

  storeTest("a new stake stays enforced on every run while it is learning", async () => {
    const s = await start({ "no-any.md": NEW_STAKE });
    expect(await implement(s, "run-1")).toContain(RULE);
    for (const id of ["run-2", "run-3"]) {
      s.w.clock.t += 30 * DAY_MS;
      await s.newRun(id);
      expect(await implement(s, id)).toContain(RULE);
      expect(await attachmentsOf(s, id)).toEqual(enforced(id, "no-any"));
    }
  });

  storeTest("a suspended stake does not attach", async () => {
    const s = await start({ "paused.md": `---\ncheck: x\nsuspended: true\n---\n${RULE}\n` });
    expect(await implement(s, "run-1")).not.toContain(RULE);
    expect(await attachmentsOf(s, "run-1")).toEqual([]);
  });

  storeTest("tokens in a stake's rule or check are redacted before storing in stake_attachments", async () => {
    const s = await start({
      "cmd.md": `---\ncheck:\n  run: "lint --token ${GH_TOKEN}"\nsuspended: false\n---\nNever leak ${GH_TOKEN}.\n`,
      "crit.md": `---\ncheck: "No ${GH_TOKEN} in code."\nsuspended: false\n---\nStrip ${GH_TOKEN} from output.\n`,
    });
    const prompt = await implement(s, "run-1");
    expect(prompt).toContain("Never leak [REDACTED].");
    expect(prompt).toContain("Strip [REDACTED] from output.");
    expect(prompt).not.toContain(GH_TOKEN);

    const stored = await s.w.ctx.db.attachmentsForRun("run-1");
    expect(stored).toEqual([
      expect.objectContaining({
        stake: "cmd",
        rule: "Never leak [REDACTED].",
        stake_check: { run: "lint --token [REDACTED]" },
      }),
      expect.objectContaining({
        stake: "crit",
        rule: "Strip [REDACTED] from output.",
        stake_check: "No [REDACTED] in code.",
      }),
    ]);
    expect(JSON.stringify(stored)).not.toContain(GH_TOKEN);
  });
});

describe.each(STORES)("stakes: after the grades (%s)", (_store, storeTest, start) => {
  storeTest("the PR body lists each lapse with its reason, and the PR still opens", async () => {
    const s = await gradedWithLapse(start);
    const body = await openPr(s);
    expect(body).toContain("## Stake lapses");
    expect(body).toContain("- `docs` (2 violations): The new function has no doc comment [REDACTED].");
    expect(body).not.toContain("No new any appears.");
    expect(body).not.toContain("Document functions.");
    expect(s.w.gh.pulls).toHaveLength(1);
  });

  storeTest("a run without a lapse has no lapse section", async () => {
    const s = await start({ "no-any.md": NEW_STAKE });
    await s.unaided("run-1", "no-any");
    await implemented(s, "run-1");
    s.w.results.grade = graderSays(good("no-any"));
    await grade(s, "run-1");
    expect(await openPr(s)).not.toContain("Stake lapses");
  });

  storeTest.each(["ESCALATED", "REJECTED"])(
    "a run that ends %s keeps no grades, even after it reached the PR",
    async (end) => {
      const s = await gradedWithLapse(start);
      await s.w.ctx.db.transition("run-1", "OPEN_PR", "graded");
      expect((await attachmentsOf(s, "run-1")).map((a) => a.grade)).toEqual(["again", "good"]);
      await s.w.ctx.db.transition("run-1", end, "stopped");
      expect(await attachmentsOf(s, "run-1")).toEqual([
        { run_id: "run-1", stake: "docs", kind: "unaided" },
        { run_id: "run-1", stake: "no-any", kind: "unaided" },
      ]);
    },
  );

  storeTest("a fix attempt drops the old commit's grades, and the new commit is graded", async () => {
    const s = await gradedWithLapse(start);
    await s.w.ctx.db.transition("run-1", "OPEN_PR", "graded");
    await s.fixAttemptAfterCi("run-1");
    expect((await attachmentsOf(s, "run-1")).every((a) => a.grade === undefined)).toBe(true);
    await implemented(s, "run-1");
    s.w.results.grade = graderSays(good("docs", { grade: "hard" }), good("no-any"));
    await grade(s, "run-1");
    expect((await attachmentsOf(s, "run-1")).map((a) => a.grade)).toEqual(["hard", "good"]);
  });
});

describe.each(STORES)("stakes: stuck stakes (%s)", (_store, storeTest, start) => {
  storeTest("after 8 lapses (the default stuck threshold), a stake stops attaching", async () => {
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1] });
    const at = await lapseTimes(s, 8);

    s.w.clock.t = at + 10 * MINUTE_MS;
    expect(await nextRun(s, "stuck-relearn")).toEqual({ kinds: [], ruleInPrompt: false });
    s.w.clock.t = at + 30 * DAY_MS;
    expect(await nextRun(s, "stuck-later")).toEqual({ kinds: [], ruleInPrompt: false });
  });

  storeTest(
    "toggling suspended alone does not restart a stuck stake, while editing its rule text restarts it at learning with ease and lapses cleared",
    async () => {
      const s = await start(
        { "no-any.md": NEW_STAKE },
        { learning_steps_minutes: [1, 10], graduating_interval_days: 10, stuck_threshold_lapses: 2 },
      );
      const at = await lapseTimes(s, 2);

      s.w.clock.t = at + 10 * MINUTE_MS;
      expect(await nextRun(s, "stuck-1")).toEqual({ kinds: [], ruleInPrompt: false });

      // Toggling suspended true -> false without changing rule or check leaves the stake stuck.
      editStakes(s, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
      expect(await nextRun(s, "susp-on")).toEqual({ kinds: [], ruleInPrompt: false });
      editStakes(s, { "no-any.md": NEW_STAKE });
      s.w.clock.t += 10 * DAY_MS;
      expect(await nextRun(s, "susp-off")).toEqual({ kinds: [], ruleInPrompt: false });

      // Editing the rule text restarts the stake at learning immediately, with fresh learning steps, ease 250%, and 0 lapses.
      const rewritten = "Use unknown instead of any in new code.";
      editStakes(s, { "no-any.md": NEW_STAKE.replace(RULE, rewritten) });
      await s.newRun("restarted-1");
      const prompt = await implemented(s, "restarted-1");
      expect(prompt).toContain(rewritten);
      expect(await attachmentsOf(s, "restarted-1")).toEqual(enforced("restarted-1", "no-any"));
      await openPr(s, "restarted-1");
      const first = s.w.clock.now();

      // Still has its 10-minute second learning step.
      s.w.clock.t = first + 10 * MINUTE_MS - 1;
      await s.newRun("restarted-early");
      await implemented(s, "restarted-early");
      expect(await attachmentsOf(s, "restarted-early")).toEqual([]);

      s.w.clock.t = first + 10 * MINUTE_MS;
      await s.newRun("restarted-2");
      expect(await implemented(s, "restarted-2")).toContain(rewritten);
      expect(await attachmentsOf(s, "restarted-2")).toEqual(enforced("restarted-2", "no-any"));
      await openPr(s, "restarted-2");
      const graduated = s.w.clock.now();

      // Graduates to 10d with starting ease 250% (not 210% from the old lapses): Good -> 25d (not 21d).
      const rev1 = await dueAfter(s, graduated, 10, "after-reset-1", "good");
      // Lapse count was cleared: one lapse after reset still relearns; a second lapse makes it stuck again.
      const l1 = await dueAfter(s, rev1, 25, "after-reset-lapse-1", "again");
      s.w.clock.t = l1 + 10 * MINUTE_MS;
      await s.newRun("after-reset-relearn-1");
      expect(await implemented(s, "after-reset-relearn-1")).toContain(rewritten);
      expect(await attachmentsOf(s, "after-reset-relearn-1")).toEqual(enforced("after-reset-relearn-1", "no-any"));
      await openPr(s, "after-reset-relearn-1");
      const relearned = s.w.clock.now();

      const l2 = await dueAfter(s, relearned, 1, "after-reset-lapse-2", "again");
      s.w.clock.t = l2 + 10 * MINUTE_MS;
      expect(await nextRun(s, "stuck-again")).toEqual({ kinds: [], ruleInPrompt: false });
    },
  );

  storeTest("editing a stuck stake's check (criterion or command) restarts it at learning", async () => {
    // Criterion check edited.
    const c = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], stuck_threshold_lapses: 2 });
    const cat = await lapseTimes(c, 2);
    c.w.clock.t = cat + 10 * MINUTE_MS;
    expect(await nextRun(c, "crit-stuck")).toEqual({ kinds: [], ruleInPrompt: false });

    editStakes(c, { "no-any.md": `---\ncheck: Never write explicit any.\nsuspended: false\n---\n${RULE}\n` });
    expect(await nextRun(c, "crit-reset")).toEqual({ kinds: ["enforced"], ruleInPrompt: true });

    // Command check edited.
    const cmd = await start(
      { "no-any.md": `---\ncheck:\n  run: "false"\nsuspended: false\n---\n${RULE}\n` },
      { learning_steps_minutes: [1], stuck_threshold_lapses: 2 },
    );
    let kat = await graduate(cmd);
    for (const i of [1, 2]) {
      cmd.w.clock.t = kat + DAY_MS;
      expect(await nextRun(cmd, `cmd-lapse-${i}`)).toEqual({ kinds: ["unaided"], ruleInPrompt: false });
      cmd.w.results.grade = graderSays(good("no-any"));
      await grade(cmd, `cmd-lapse-${i}`);
      await openPr(cmd, `cmd-lapse-${i}`);
      kat = cmd.w.clock.now();
      if (i === 1) {
        cmd.w.clock.t = kat + 10 * MINUTE_MS;
        kat = await memorized(cmd, "cmd-relearn-1");
      }
    }
    cmd.w.clock.t = kat + 10 * MINUTE_MS;
    expect(await nextRun(cmd, "cmd-stuck")).toEqual({ kinds: [], ruleInPrompt: false });

    editStakes(cmd, { "no-any.md": `---\ncheck:\n  run: "true"\nsuspended: false\n---\n${RULE}\n` });
    expect(await nextRun(cmd, "cmd-reset")).toEqual({ kinds: ["enforced"], ruleInPrompt: true });
  });

  storeTest(
    "editing the rule text or check of a non-stuck stake keeps its schedule and still lets it become stuck at the threshold",
    async () => {
      const s = await start(
        { "no-any.md": NEW_STAKE },
        { learning_steps_minutes: [1], graduating_interval_days: 10, stuck_threshold_lapses: 2 },
      );
      let at = await graduate(s);
      // One lapse (not stuck yet): ease 230%, relearns -> review 1d -> Good -> review 3d.
      at = await dueAfter(s, at, 10, "ns-lapse-1", "again");
      s.w.clock.t = at + 10 * MINUTE_MS;
      at = await memorized(s, "ns-relearn-1");
      at = await dueAfter(s, at, 1, "ns-good-1", "good");

      // Edit both rule text and check while in the 3-day review gap (non-stuck).
      const reworded = "Avoid the any type everywhere.";
      editStakes(s, { "no-any.md": `---\ncheck: Zero uses of any.\nsuspended: false\n---\n${reworded}\n` });

      // Schedule is kept: stays in its 3-day gap (not restarted at learning), returns unaided, Good -> 7d at 230% ease.
      at = await dueAfter(s, at, 3, "ns-good-2", "good");
      // A second lapse reaches stuck_threshold_lapses (2) and sticks (the earlier non-stuck edit does not reset it).
      at = await dueAfter(s, at, 7, "ns-lapse-2", "again");
      s.w.clock.t = at + 10 * MINUTE_MS;
      expect(await nextRun(s, "ns-stuck")).toEqual({ kinds: [], ruleInPrompt: false });
    },
  );
});
