import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import * as config from "../src/config.js";
import { PgDb } from "../src/db.js";
import { build } from "../src/records.js";
import { waitReplyReason } from "../src/waits.js";
import { doImplement, doPlan, doTriage, doVerify, execute } from "../src/steps.js";
import type { AgentCall } from "./fakes/local-sandboxes.js";
import { read, ROOT, tmpPath, write } from "./helpers.js";
import { GH_TOKEN, moveRun, stepFor } from "./step-harness.js";
import type { Dict } from "./step-harness.js";
import {
  CRITERION_STAKE,
  DAY_MS,
  MINUTE_MS,
  NEW_STAKE,
  RULE,
  RUN_STAKE,
  STORES,
  attachmentsOf,
  dbTest,
  deleteStake,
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
  inMemory,
  inPostgres,
  lapseTimes,
  memorized,
  nextRun,
  onPostgres,
  openPr,
  recalled,
  renameStake,
  stakeOf,
  stakesApi,
  withStakes,
} from "./stakes-harness.js";
import type { Staked } from "./stakes-harness.js";
import { copyEngineDefinition } from "./engine-definition.js";

describe("stakes: loading", () => {
  test("a stake file loads, its file name without extension is its identity", () => {
    const cfg = config.load(withStakes({ "no-any.md": RUN_STAKE, "docs.md": CRITERION_STAKE }));
    expect([...cfg.stakes.keys()].sort()).toEqual(["docs", "no-any"]);
    expect(cfg.stakes.get("no-any")).toEqual({
      name: "no-any",
      check: { run: "./scripts/no-any.sh" },
      suspended: false,
      rule: "Never use `any`.",
    });
    expect(cfg.stakes.get("docs")).toMatchObject({ check: "Every new function has a doc comment.", suspended: true });
  });

  test("a definition without a stakes directory has no stakes", () => {
    expect(config.load(copyEngineDefinition()).stakes.size).toBe(0);
  });

  test("a malformed stake stops the load and names the file", () => {
    const d = withStakes({ "bad.md": "---\ncheck: ''\nsuspended: no\n---\nRule.\n" });
    expect(() => config.load(d)).toThrow(/stakes\/bad\.md/);
  });
});

describe("stakes: only the IMPLEMENT prompt carries an enforced rule", () => {
  test("TRIAGE, PLAN and VERIFY prompts do not", async () => {
    const s = await inMemory({ "no-any.md": NEW_STAKE });
    const { w } = s;
    await doTriage(w.ctx, moveRun(w, "triage"), stepFor(w));
    await doPlan(w.ctx, moveRun(w, "plan"), stepFor(w));
    await doImplement(w.ctx, moveRun(w, "implement"), stepFor(w));
    await doVerify(w.ctx, moveRun(w, "verify"), stepFor(w));
    expect(w.agentCalls.map((c) => [c.skill, c.command.includes(RULE)])).toEqual([
      ["triage", false],
      ["plan", false],
      ["implement", true],
      ["verify", false],
    ]);
  });
});

describe.each(STORES)("stakes: the GRADE step (%s)", (_store, storeTest, start) => {
  storeTest(
    "the grader gets the change, the redacted IMPLEMENT transcript and the rule; its grade is stored with the attachment",
    async () => {
      const s = await start({ "no-any.md": NEW_STAKE });
      await s.unaided("run-1", "no-any");
      expect(await implemented(s, "run-1")).not.toContain(RULE);

      let seen: { context: Dict; diff: string; transcript: string; prompt: string } | null = null;
      s.w.results.grade = (c: AgentCall) => {
        seen = {
          context: JSON.parse(read(join(c.root, "workspace/.factory/grade-context.json"))),
          diff: read(join(c.root, "workspace/.factory/change.diff")),
          transcript: read(join(c.root, "workspace/.factory/implement-transcript.jsonl")),
          prompt: c.command,
        };
        return graderSays(good("no-any"))();
      };
      await grade(s, "run-1");

      const { context, diff, transcript, prompt } = seen!;
      expect(context.attachments).toEqual([{ stake: "no-any", rule: RULE, check: "No new any.", command: null }]);
      expect(context.head_sha).toBe((await s.w.ctx.db.getRun("run-1"))!.head_sha);
      expect(diff).toContain("src/change-1.js");
      expect(transcript).toContain("[REDACTED]");
      expect(transcript).not.toContain(GH_TOKEN);
      expect(prompt).not.toContain(RULE);
      expect(await attachmentsOf(s, "run-1")).toEqual([
        {
          run_id: "run-1",
          stake: "no-any",
          kind: "unaided",
          grade: "good",
          violation_count: 0,
          cited_lines: [],
          reason: "The change follows the rule.",
        },
      ]);
    },
  );

  storeTest(
    "a failing command check runs at the head commit before the grader, is Again whatever the grader answers, and its output is stored redacted",
    async () => {
      const command = `echo found ${GH_TOKEN}; test ! -f src/change-1.js`;
      const s = await start({ "no-any.md": `---\ncheck:\n  run: "${command}"\nsuspended: false\n---\n${RULE}\n` });
      await s.unaided("run-1", "no-any");
      await implemented(s, "run-1");

      let attachment: Dict = {};
      s.w.results.grade = (c: AgentCall) => {
        attachment = JSON.parse(read(join(c.root, "workspace/.factory/grade-context.json"))).attachments[0];
        return graderSays(good("no-any"))();
      };
      await grade(s, "run-1");

      expect(attachment.command.exit_code).not.toBe(0);
      expect(attachment.command.output).toContain("found [REDACTED]");
      expect(await attachmentsOf(s, "run-1")).toEqual([
        expect.objectContaining({
          grade: "again",
          violation_count: 1,
          cited_lines: [],
          reason: `The command check exited ${attachment.command.exit_code}.`,
        }),
      ]);
      const steps = await s.w.ctx.db.stepsForRun("run-1");
      const evidence = steps.at(-1)!.evidence!;
      expect(evidence.map((p) => p.split("/").at(-1))).toEqual(["stake-check-no-any.txt"]);
      expect(read(evidence[0]!)).toContain("found [REDACTED]");
      expect(read(evidence[0]!)).not.toContain(GH_TOKEN);
    },
  );

  describe("the grader's transcript of a Stage that asked", () => {
    /** The run asked in `implement` and a move with `reason` resumed it; the transcript the grader got. */
    const transcriptAfter = async (reason: string) => {
      const s = await start({ "no-any.md": NEW_STAKE });
      await s.unaided("run-1", "no-any");
      const db = s.w.ctx.db;
      /** A coder step that ended with `outcome` and left a transcript of one line. */
      const coderStep = async (outcome: Dict, line: string) => {
        const step = await s.step("run-1");
        await db.claimStep(step.id);
        const file = join(tmpPath(), `${step.id}-coder.jsonl`);
        write(file, `${line}\n`);
        await db.updateStep(step.id, { transcripts: [file] });
        await db.completeStep(step.id, { status: "succeeded", outcome, finished_at: new Date() });
      };
      await coderStep({ ok: true }, "earlier attempt");
      await s.fixAttempt("run-1");
      await coderStep({ skill: "gate", gate: "check-in", outputs: {} }, "before the wait");
      await db.move("run-1", "AWAIT_GATE", "the coder asked");
      await db.move("run-1", "implement", reason);
      await implemented(s, "run-1");

      let seen = "";
      s.w.results.grade = (c: AgentCall) => {
        seen = read(join(c.root, "workspace/.factory/implement-transcript.jsonl"));
        return graderSays(good("no-any"))();
      };
      await grade(s, "run-1");
      return seen;
    };

    storeTest(
      "a Stage the operator's reply resumed gives every coder turn of the attempt that made the head: the turns before the wait and after it, not an earlier attempt",
      async () => {
        const seen = await transcriptAfter(waitReplyReason("replied", "go on"));
        expect(seen).toContain("before the wait");
        expect(seen.indexOf("before the wait")).toBeLessThan(seen.indexOf("[REDACTED]"));
        expect(seen).not.toContain("earlier attempt");
      },
    );

    storeTest.each(["rerun from implement by operator", "resumed by operator"])(
      "a Stage that asked and then ran again by a move that was no reply (%s) leaves the abandoned turns out",
      async (reason) => {
        const seen = await transcriptAfter(reason);
        expect(seen).not.toContain("before the wait");
        expect(seen).not.toContain("earlier attempt");
        expect(seen).toContain("[REDACTED]");
      },
    );
  });

  storeTest("a passing command check keeps the grader's effort grade", async () => {
    const s = await start({
      "no-any.md": `---\ncheck:\n  run: test -f src/change-1.js\nsuspended: false\n---\n${RULE}\n`,
    });
    await s.unaided("run-1", "no-any");
    await implemented(s, "run-1");
    s.w.results.grade = graderSays(good("no-any", { grade: "easy", reason: "It held the rule." }));
    await grade(s, "run-1");
    expect(await attachmentsOf(s, "run-1")).toEqual([
      expect.objectContaining({ grade: "easy", violation_count: 0, reason: "It held the rule." }),
    ]);
  });

  storeTest("a command check that changes the checkout affects neither the next check nor the grader", async () => {
    const s = await start({
      "a-dirty.md": `---\ncheck:\n  run: "echo broken > src/index.js; echo untracked > stray.txt"\nsuspended: false\n---\nFirst rule.\n`,
      "b-clean.md": `---\ncheck:\n  run: "grep -q 'a + b' src/index.js && test ! -f stray.txt"\nsuspended: false\n---\nSecond rule.\n`,
    });
    await s.unaided("run-1", "a-dirty", "b-clean");
    await implemented(s, "run-1");
    let index = "";
    let exits: Array<number> = [];
    s.w.results.grade = (c: AgentCall) => {
      index = read(join(c.root, "workspace/repo/src/index.js"));
      exits = JSON.parse(read(join(c.root, "workspace/.factory/grade-context.json"))).attachments.map(
        (a: Dict) => a.command.exit_code,
      );
      return graderSays(good("a-dirty"), good("b-clean"))();
    };
    await grade(s, "run-1");
    expect(exits).toEqual([0, 0]);
    expect(index).toContain("a + b");
  });

  describe("a grader failure", () => {
    const criterion = async () => {
      const s = await start({
        "no-any.md": NEW_STAKE,
        "docs.md": `---\ncheck: Every function has a doc comment.\nsuspended: false\n---\nDocument functions.\n`,
      });
      await s.unaided("run-1", "docs", "no-any");
      await implemented(s, "run-1");
      await s.w.ctx.db.move("run-1", "GRADE", "verifier passed");
      return s;
    };
    /** Run GRADE through the step executor; the step's status and error, and whether any grade was stored. */
    const tryGrade = async (s: Staked) => {
      const step = await s.step("run-1");
      await s.w.ctx.db.claimStep(step.id); // the engine claims a step before it executes it
      await execute(s.w.ctx, step.id);
      const row = (await s.w.ctx.db.getStep(step.id))!;
      const graded = (await s.w.ctx.db.attachmentsForRun("run-1")).filter((a) => a.grade !== null);
      return { status: row.status, error: row.error, graded: graded.length };
    };

    const INVALID: Array<[string, Dict, RegExp]> = [
      [
        "a result that breaks the schema",
        { skill: "grade", grades: [{ stake: "docs", grade: "great" }] },
        /does not match its schema/,
      ],
      [
        "a passed grade with a violation",
        { skill: "grade", grades: [good("docs", { violation_count: 1 }), good("no-any")] },
        /does not match its schema/,
      ],
      [
        "a reason on two lines",
        { skill: "grade", grades: [good("docs", { reason: "One.\nTwo." }), good("no-any")] },
        /does not match its schema/,
      ],
      ["a missing attachment", { skill: "grade", grades: [good("docs")] }, /one result each/],
      ["a stake the run does not carry", { skill: "grade", grades: [good("docs"), good("other")] }, /one result each/],
      [
        "two results for one attachment",
        { skill: "grade", grades: [good("docs"), good("docs"), good("no-any")] },
        /one result each/,
      ],
      [
        "a criterion violation without cited lines",
        { skill: "grade", grades: [good("docs", { grade: "again", violation_count: 1 }), good("no-any")] },
        /cited lines/,
      ],
    ];
    storeTest.each(INVALID)("%s fails the step and stores no grade", async (_name, answer, error) => {
      const s = await criterion();
      s.w.results.grade = () => answer;
      const out = await tryGrade(s);
      expect(out).toMatchObject({ status: "failed", graded: 0 });
      expect(out.error).toMatch(error);
    });

    storeTest("no result file fails the step, even when a command check planted one", async () => {
      const planted = JSON.stringify({ skill: "grade", grades: [good("no-any")] }).replaceAll('"', String.raw`\"`);
      const s = await start({
        "no-any.md": `---\ncheck:\n  run: 'echo "${planted}" > /workspace/.factory/result.json'\nsuspended: false\n---\n${RULE}\n`,
      });
      await s.unaided("run-1", "no-any");
      await implemented(s, "run-1");
      await s.w.ctx.db.move("run-1", "GRADE", "verifier passed");
      s.w.sb.agent = () => 0;
      const out = await tryGrade(s);
      expect(out).toMatchObject({ status: "failed", graded: 0 });
      expect(out.error).toMatch(/no result file/);
    });

    storeTest("a passing command check graded Again fails the step", async () => {
      const s = await start({ "no-any.md": `---\ncheck:\n  run: "true"\nsuspended: false\n---\n${RULE}\n` });
      await s.unaided("run-1", "no-any");
      await implemented(s, "run-1");
      await s.w.ctx.db.move("run-1", "GRADE", "verifier passed");
      s.w.results.grade = graderSays(good("no-any", { grade: "again", violation_count: 1 }));
      const out = await tryGrade(s);
      expect(out).toMatchObject({ status: "failed", graded: 0 });
      expect(out.error).toMatch(/passed/);
    });

    storeTest("a run that left GRADE while the grader worked stores no grade", async () => {
      const s = await criterion();
      s.w.results.grade = graderSays(good("docs"), good("no-any"));
      const turn = s.w.sb.holdNextTurn(); // the grader's command is still running when the step finds the run gone
      const start = s.w.sb.startCommand.bind(s.w.sb);
      s.w.sb.startCommand = async (id, command, opts) => {
        if (command.startsWith("unset ANTHROPIC_API_KEY;")) await s.w.ctx.db.move("run-1", "ESCALATED", "timed out");
        return start(id, command, opts);
      };
      const out = await tryGrade(s);
      expect(out).toMatchObject({ status: "interrupted", graded: 0 });
      expect(s.w.sb.interrupted).toHaveLength(1); // the step interrupted the grader's command it had just started
      await turn.finish();
    });
  });
});

describe.each(STORES)("stakes: ready to throw out (%s)", (_store, storeTest, start) => {
  storeTest(
    "a stake shows as ready_to_throw_out once its gap reaches 60 days (the default maximum), and leaves that state if it lapses",
    async () => {
      // Defaults: starting ease 250%, max_gap_days 60.
      // 1d -> Good 3d -> Good 8d -> Good 20d -> Good 50d (< 60: still review) -> Good 125d (>= 60: ready_to_throw_out).
      const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1, 10] });
      expect(await stakeOf(s)).toMatchObject({
        state: "learning",
        gapDays: 0,
        easePercent: 250,
        lapses: 0,
        dueAt: null,
      });

      let at = await memorized(s, "run-1");
      expect(await stakeOf(s)).toMatchObject({
        state: "learning",
        gapDays: 0,
        dueAt: new Date(at + 10 * MINUTE_MS).toISOString(),
      });

      s.w.clock.t = at + 10 * MINUTE_MS;
      at = await memorized(s, "learn-2");
      expect(await stakeOf(s)).toMatchObject({
        state: "review",
        gapDays: 1,
        easePercent: 250,
        lapses: 0,
        dueAt: new Date(at + DAY_MS).toISOString(),
      });

      for (const [id, wait, nextGap] of [
        ["rev-1", 1, 3],
        ["rev-2", 3, 8],
        ["rev-3", 8, 20],
        ["rev-4", 20, 50],
      ] as const) {
        at = await dueAfter(s, at, wait, id, "good");
        expect(await stakeOf(s)).toMatchObject({
          state: "review",
          gapDays: nextGap,
          dueAt: new Date(at + nextGap * DAY_MS).toISOString(),
        });
      }

      at = await dueAfter(s, at, 50, "rev-5", "good");
      expect(await stakeOf(s)).toMatchObject({
        state: "ready_to_throw_out",
        gapDays: 125,
        easePercent: 250,
        lapses: 0,
        dueAt: new Date(at + 125 * DAY_MS).toISOString(),
      });

      // A ready_to_throw_out stake still attaches unaided if its gap passes before the maintainer deletes it;
      // a lapse moves it out of ready_to_throw_out into relearning and then back to review.
      at = await dueAfter(s, at, 125, "rev-6-lapse", "again");
      expect(await stakeOf(s)).toMatchObject({ state: "relearning", gapDays: 1, easePercent: 230, lapses: 1 });

      s.w.clock.t = at + 10 * MINUTE_MS;
      await memorized(s, "relearn-after-ready");
      expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 1, easePercent: 230, lapses: 1 });
    },
  );

  storeTest(
    "exact boundary at max_gap_days: 59 days is review, 60 days is ready_to_throw_out, and custom max_gap_days is respected",
    async () => {
      // 24d at 250% ease -> Good = round(24 * 2.5) = 60d (exact default threshold).
      const exact = await start(
        { "no-any.md": NEW_STAKE },
        { learning_steps_minutes: [1], graduating_interval_days: 24 },
      );
      const at = await graduate(exact);
      expect(await stakeOf(exact)).toMatchObject({ state: "review", gapDays: 24 });
      await dueAfter(exact, at, 24, "hit-60", "good");
      expect(await stakeOf(exact)).toMatchObject({ state: "ready_to_throw_out", gapDays: 60 });

      // 59d stays review (graduating 59d < 60d), and custom max_gap_days: 10 marks 10d ready_to_throw_out.
      const under = await start(
        { "no-any.md": NEW_STAKE },
        { learning_steps_minutes: [1], graduating_interval_days: 59 },
      );
      await graduate(under);
      expect(await stakeOf(under)).toMatchObject({ state: "review", gapDays: 59 });

      const custom = await start(
        { "no-any.md": NEW_STAKE },
        { learning_steps_minutes: [1], graduating_interval_days: 10, max_gap_days: 10 },
      );
      await graduate(custom);
      expect(await stakeOf(custom)).toMatchObject({ state: "ready_to_throw_out", gapDays: 10 });
    },
  );

  storeTest("derived state distinguishes stuck, pending stuck reset on file edit, and suspended", async () => {
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], stuck_threshold_lapses: 2 });
    await lapseTimes(s, 2);
    expect(await stakeOf(s)).toMatchObject({ state: "stuck", lapses: 2, dueAt: null });

    // Suspending a stuck stake shows suspended; unsuspending without editing rule/check shows stuck again.
    editStakes(s, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
    expect(await stakeOf(s)).toMatchObject({ state: "suspended", lapses: 2 });
    editStakes(s, { "no-any.md": NEW_STAKE });
    expect(await stakeOf(s)).toMatchObject({ state: "stuck", lapses: 2, dueAt: null });

    // Editing the rule text immediately derives learning (restarted) even before the next run starts.
    editStakes(s, { "no-any.md": NEW_STAKE.replace(RULE, "Prefer unknown over any.") });
    expect(await stakeOf(s)).toMatchObject({ state: "learning", gapDays: 0, easePercent: 250, lapses: 0, dueAt: null });
  });
});

describe.each(STORES)("stakes: file changes (%s)", (_store, storeTest, start) => {
  storeTest("deleting a stake file stops its scheduling and keeps its grade history", async () => {
    const docsRule = "Document every exported function.";
    const s = await start(
      {
        "no-any.md": NEW_STAKE,
        "docs.md": `---\ncheck: Every exported function has a doc comment.\nsuspended: false\n---\n${docsRule}\n`,
      },
      { learning_steps_minutes: [1] },
    );
    await implemented(s, "run-1");
    await openPr(s, "run-1");
    let at = s.w.clock.now();

    // First recall: both stakes pass (no-any good -> 3d, docs easy -> 4d).
    s.w.clock.t = at + DAY_MS;
    await s.newRun("rev-1");
    await implemented(s, "rev-1");
    s.w.results.grade = graderSays(good("docs", { grade: "easy" }), good("no-any", { grade: "good" }));
    await grade(s, "rev-1");
    await openPr(s, "rev-1");
    at = s.w.clock.now();

    // Second recall for no-any: lapses with 2 violations -> relearning (10m).
    s.w.clock.t = at + 3 * DAY_MS;
    await s.newRun("rev-2");
    await implemented(s, "rev-2");
    s.w.results.grade = graderSays(
      good("no-any", {
        grade: "again",
        violation_count: 2,
        cited_lines: [{ path: "src/change-1.js", line: 1 }],
        reason: "Used any twice.",
      }),
    );
    await grade(s, "rev-2");
    await openPr(s, "rev-2");
    const lapsedAt = s.w.clock.now();

    // An escalated run for docs drops its grade and must not appear in grade history.
    s.w.clock.t = at + 4 * DAY_MS;
    await s.newRun("esc-docs");
    await implemented(s, "esc-docs");
    s.w.results.grade = graderSays(good("docs", { grade: "hard" }));
    await grade(s, "esc-docs");
    await s.w.ctx.db.move("esc-docs", "ESCALATED", "timed out");

    // Delete no-any.md: it stops scheduling, even past its relearning due time and far in the future.
    deleteStake(s, "no-any.md");
    s.w.clock.t = lapsedAt + 30 * DAY_MS;
    await s.newRun("after-delete");
    const prompt = await implemented(s, "after-delete");
    expect(prompt).not.toContain(RULE);
    expect((await attachmentsOf(s, "after-delete")).map((a) => [a.stake, a.kind])).toEqual([["docs", "unaided"]]);

    // Dashboard API lists only active stakes under `stakes` and keeps the deleted stake's grade history under `deletedStakes` (newest first).
    const api = await stakesApi(s);
    expect(api.stakes.map((x) => x.name)).toEqual(["docs"]);
    expect(api.stakes[0]!.grades.map((h) => [h.runId, h.grade])).toEqual([["rev-1", "easy"]]);

    expect(api.deletedStakes.map((x) => x.name)).toEqual(["no-any"]);
    const noAnyHistory = api.deletedStakes[0]!.grades;
    expect(
      noAnyHistory.map((h) => ({ runId: h.runId, grade: h.grade, violationCount: h.violationCount, reason: h.reason })),
    ).toEqual([
      { runId: "rev-2", grade: "again", violationCount: 2, reason: "Used any twice." },
      { runId: "rev-1", grade: "good", violationCount: 0, reason: "The change follows the rule." },
    ]);
    expect(noAnyHistory[0]!.citedLines).toEqual([{ path: "src/change-1.js", line: 1 }]);
    expect(noAnyHistory[0]!.issue.ref).toBe(s.w.run.issue_ref);

    // Past run records still hold the deleted stake's grades.
    expect((await attachmentsOf(s, "rev-2")).map((a) => [a.stake, a.grade, a.violation_count])).toEqual([
      ["no-any", "again", 2],
    ]);
  });

  storeTest(
    "editing rule text keeps the schedule in learning and in review while delivering the updated text on future runs",
    async () => {
      const s = await start(
        { "no-any.md": NEW_STAKE },
        { learning_steps_minutes: [1, 10], graduating_interval_days: 4 },
      );
      // Finish learning step 0 -> waiting 10m for step 1.
      const first = await memorized(s, "run-1");
      const v2 = "Prefer unknown over any in every new module.";
      editStakes(s, { "no-any.md": NEW_STAKE.replace(RULE, v2) });

      // Schedule is kept: still waits out the 10-minute step, then attaches enforced with the new text and graduates.
      s.w.clock.t = first + 10 * MINUTE_MS - 1;
      expect(await nextRun(s, "edit-learn-early")).toEqual({ kinds: [], ruleInPrompt: false });

      s.w.clock.t = first + 10 * MINUTE_MS;
      await s.newRun("edit-learn-step-1");
      const prompt = await implemented(s, "edit-learn-step-1");
      expect(prompt).toContain(v2);
      expect(prompt).not.toContain(RULE);
      await openPr(s, "edit-learn-step-1");
      const graduated = s.w.clock.now();
      expect(await stakeOf(s)).toMatchObject({
        state: "review",
        gapDays: 4,
        dueAt: new Date(graduated + 4 * DAY_MS).toISOString(),
      });

      // Edit rule text again while in review gap: schedule is kept and GRADE receives the updated text at due time.
      const v3 = "Forbid explicit any types across src/.";
      editStakes(s, { "no-any.md": NEW_STAKE.replace(RULE, v3) });
      s.w.clock.t = graduated + 4 * DAY_MS - 1;
      expect(await nextRun(s, "edit-rev-early")).toEqual({ kinds: [], ruleInPrompt: false });

      s.w.clock.t = graduated + 4 * DAY_MS;
      await s.newRun("edit-rev-due");
      expect(await implemented(s, "edit-rev-due")).not.toContain(v3);
      let gradedRule = "";
      s.w.results.grade = (c: AgentCall) => {
        gradedRule = JSON.parse(read(join(c.root, "workspace/.factory/grade-context.json"))).attachments[0].rule;
        return graderSays(good("no-any", { grade: "good" }))();
      };
      await grade(s, "edit-rev-due");
      await openPr(s, "edit-rev-due");
      expect(gradedRule).toBe(v3);
      // Schedule advanced from the kept 4d gap at 250% ease -> 10d (not restarted).
      expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 10, easePercent: 250 });
    },
  );

  storeTest(
    "renaming a stake file starts a new schedule under the new name while old history stays under the old name",
    async () => {
      const s = await start(
        { "no-any.md": NEW_STAKE },
        { learning_steps_minutes: [1, 10], graduating_interval_days: 4 },
      );
      let at = await graduate(s);
      // Recall 1: good (4d -> 10d, ease 250%). Recall 2: again (lapse -> relearning, ease 230%, lapses 1).
      at = await dueAfter(s, at, 4, "old-good", "good");
      at = await dueAfter(s, at, 10, "old-lapse", "again");

      // Rename no-any.md -> strict-types.md (same rule text and check).
      renameStake(s, "no-any.md", "strict-types.md");

      // Dashboard API now shows only strict-types as active, starting fresh at learning (250% ease, 0 lapses, dueAt null).
      expect((await stakesApi(s)).stakes).toEqual([
        expect.objectContaining({
          name: "strict-types",
          state: "learning",
          gapDays: 0,
          easePercent: 250,
          lapses: 0,
          dueAt: null,
        }),
      ]);

      // Next run takes ONLY strict-types as enforced (learning step 0), NOT no-any.
      s.w.clock.t = at + 10 * MINUTE_MS;
      await s.newRun("renamed-learn-0");
      expect(await implemented(s, "renamed-learn-0")).toContain(RULE);
      expect(await attachmentsOf(s, "renamed-learn-0")).toEqual(enforced("renamed-learn-0", "strict-types"));
      await openPr(s, "renamed-learn-0");
      const step0At = s.w.clock.now();

      // strict-types goes through its second learning step (10m) and graduates with fresh 250% ease (not 230%).
      s.w.clock.t = step0At + 10 * MINUTE_MS;
      await s.newRun("renamed-learn-1");
      await implemented(s, "renamed-learn-1");
      expect(await attachmentsOf(s, "renamed-learn-1")).toEqual(enforced("renamed-learn-1", "strict-types"));
      await openPr(s, "renamed-learn-1");
      const newGrad = s.w.clock.now();
      expect(await stakeOf(s, "strict-types")).toMatchObject({
        state: "review",
        gapDays: 4,
        easePercent: 250,
        lapses: 0,
      });

      // strict-types gets its own recall and grade history under the new name.
      s.w.clock.t = newGrad + 4 * DAY_MS;
      await s.newRun("new-recall");
      await implemented(s, "new-recall");
      expect((await attachmentsOf(s, "new-recall")).map((a) => [a.stake, a.kind])).toEqual([
        ["strict-types", "unaided"],
      ]);
      s.w.results.grade = graderSays(good("strict-types", { grade: "easy" }));
      await grade(s, "new-recall");
      await openPr(s, "new-recall");

      // Old history stays under no-any (deletedStakes); new history lives under strict-types (active stakes).
      const api = await stakesApi(s);
      expect(api.deletedStakes).toEqual([
        {
          name: "no-any",
          grades: [
            expect.objectContaining({ runId: "old-lapse", grade: "again" }),
            expect.objectContaining({ runId: "old-good", grade: "good" }),
          ],
        },
      ]);
      expect(api.stakes[0]!.grades.map((h) => [h.runId, h.grade])).toEqual([["new-recall", "easy"]]);
    },
  );
});

describe("stakes: the run record", () => {
  dbTest("holds each grade and matches its schema", async () => {
    const s = await gradedWithLapse(inPostgres);
    const record = await build((await s.w.ctx.db.getRun("run-1"))!, s.w.ctx.db, s.w.ctx.cfg);
    expect(record.attachments).toEqual([
      {
        run_id: "run-1",
        stake: "docs",
        kind: "unaided",
        grade: "again",
        violation_count: 2,
        cited_lines: [{ path: "src/change-1.js", line: 1 }],
        reason: "The new function has no doc comment [REDACTED].",
      },
      {
        run_id: "run-1",
        stake: "no-any",
        kind: "unaided",
        grade: "good",
        violation_count: 0,
        cited_lines: [],
        reason: "No new any appears.",
      },
    ]);
    const check = new Ajv2020({ strict: false, validateFormats: false })
      .addSchema(JSON.parse(read(join(ROOT, "schemas/risk.schema.json"))), "risk.schema.json")
      .compile(JSON.parse(read(join(ROOT, "schemas/run-record.schema.json"))));
    expect(check(JSON.parse(JSON.stringify(record))), JSON.stringify(check.errors)).toBe(true);
  });
});

describe("stakes: the schedule survives a restart", () => {
  dbTest("after a restart, a run's attachments stand and a stake still waits out its stored due time", async () => {
    const s = await inPostgres({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1] });
    const graduated = await graduate(s);
    s.w.clock.t = graduated + DAY_MS;
    const reviewed = await recalled(s, "rev-1", "good");
    const dueMs = reviewed + 3 * DAY_MS;
    // Start a run in flight before the restart so its attachments (none while in the gap) must stand across it.
    s.w.clock.t = dueMs - 1;
    await s.newRun("in-flight");
    expect(await implement(s, "in-flight")).not.toContain(RULE);

    const after = new PgDb({ connectionString: s.url });
    try {
      await after.migrate();
      const r = onPostgres(s.w, after, s.dir);
      await r.fixAttempt("in-flight");
      expect(await implement(r, "in-flight")).not.toContain(RULE);
      expect(await attachmentsOf(r, "in-flight")).toEqual([]);

      await r.newRun("run-2");
      expect(await implement(r, "run-2")).not.toContain(RULE);
      expect(await attachmentsOf(r, "run-2")).toEqual([]);

      s.w.clock.t = dueMs;
      await r.newRun("run-3");
      expect(await implement(r, "run-3")).not.toContain(RULE);
      expect(await attachmentsOf(r, "run-3")).toEqual([{ run_id: "run-3", stake: "no-any", kind: "unaided" }]);
    } finally {
      await after.close();
    }
  });

  dbTest("after a restart, a stuck stake stays stuck until its file changes", async () => {
    const s = await inPostgres({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], stuck_threshold_lapses: 2 });
    const at = await lapseTimes(s, 2);

    const after = new PgDb({ connectionString: s.url });
    try {
      await after.migrate();
      const r = onPostgres(s.w, after, s.dir);
      s.w.clock.t = at + 10 * MINUTE_MS;
      expect(await nextRun(r, "after-restart-stuck")).toEqual({ kinds: [], ruleInPrompt: false });

      const rewritten = "Use strict types instead of any.";
      editStakes(r, { "no-any.md": NEW_STAKE.replace(RULE, rewritten) });
      await r.newRun("after-restart-reset");
      expect(await implemented(r, "after-restart-reset")).toContain(rewritten);
      expect(await attachmentsOf(r, "after-restart-reset")).toEqual(enforced("after-restart-reset", "no-any"));
    } finally {
      await after.close();
    }
  });

  dbTest(
    "after a restart, ready_to_throw_out state, suspended schedules, and deleted grade history persist",
    async () => {
      const s = await inPostgres(
        { "no-any.md": NEW_STAKE },
        { learning_steps_minutes: [1], graduating_interval_days: 24 },
      );
      const at = await graduate(s);
      await dueAfter(s, at, 24, "hit-60", "good");
      editStakes(s, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });

      const after = new PgDb({ connectionString: s.url });
      try {
        await after.migrate();
        const r = onPostgres(s.w, after, s.dir);
        expect(await stakeOf(r)).toMatchObject({ state: "suspended", gapDays: 60, easePercent: 250 });

        editStakes(r, { "no-any.md": NEW_STAKE });
        expect(await stakeOf(r)).toMatchObject({ state: "ready_to_throw_out", gapDays: 60, easePercent: 250 });

        deleteStake(r, "no-any.md");
        const api = await stakesApi(r);
        expect(api.stakes).toEqual([]);
        expect(api.deletedStakes).toEqual([
          { name: "no-any", grades: [expect.objectContaining({ runId: "hit-60", grade: "good" })] },
        ]);
      } finally {
        await after.close();
      }
    },
  );
});
