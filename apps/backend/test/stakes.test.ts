import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test, vi } from "vitest";

import * as config from "../src/config.js";
import { PgDb, type Run, type Step } from "../src/db.js";
import { build } from "../src/records.js";
import { doGrade, doImplement, doOpenPr, doPlan, doTriage, doVerify, execute } from "../src/steps.js";
import type { AgentCall } from "./fakes.js";
import { copyDefinition, read, ROOT, validate, write } from "./helpers.js";
import { GH_TOKEN, implementResult, moveRun, PLAN_OK, stepFor, usePostgres, world, type Dict, type World } from "./step-harness.js";

// These tests run several IMPLEMENT steps, each with real git work.
vi.setConfig({ testTimeout: 30_000 });

/** A definition copy with the given files under stakes/. */
function withStakes(files: Record<string, string>): string {
  const d = copyDefinition();
  mkdirSync(join(d, "stakes"));
  for (const [name, text] of Object.entries(files)) write(join(d, "stakes", name), text);
  return d;
}

const RUN_STAKE = "---\ncheck:\n  run: ./scripts/no-any.sh\nsuspended: false\n---\nNever use `any`.\n";
const CRITERION_STAKE = "---\ncheck: Every new function has a doc comment.\nsuspended: true\n---\nDocument every new function.\n";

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
    expect(config.load(copyDefinition()).stakes.size).toBe(0);
  });

  test("a malformed stake stops the load and names the file", () => {
    const d = withStakes({ "bad.md": "---\ncheck: ''\nsuspended: no\n---\nRule.\n" });
    expect(() => config.load(d)).toThrow(/stakes\/bad\.md/);
  });
});

describe("stakes: validation", () => {
  test("valid stakes pass", () => {
    const r = validate(withStakes({ "no-any.md": RUN_STAKE, "docs.md": CRITERION_STAKE }));
    expect(r.returncode, r.stderr).toBe(0);
    expect(r.stdout).toContain("stakes/no-any.md (stake.schema.json)");
  });

  const BAD: [string, string, string][] = [
    ["no front matter", "Just a rule.\n", "missing YAML front matter"],
    ["empty body", "---\ncheck: x\nsuspended: false\n---\n  \n", "body is empty"],
    ["missing check", "---\nsuspended: false\n---\nRule.\n", "'check' is a required property"],
    ["missing suspended", "---\ncheck: x\n---\nRule.\n", "'suspended' is a required property"],
    ["empty criterion", "---\ncheck: ''\nsuspended: false\n---\nRule.\n", "check"],
    ["empty command", "---\ncheck:\n  run: ''\nsuspended: false\n---\nRule.\n", "check"],
    ["wrong check type", "---\ncheck: 3\nsuspended: false\n---\nRule.\n", "check"],
    ["non-boolean suspended", "---\ncheck: x\nsuspended: soon\n---\nRule.\n", "suspended"],
    ["unknown key", "---\ncheck: x\nsuspended: false\nease: 2\n---\nRule.\n", "additional property 'ease'"],
  ];
  test.each(BAD)("%s fails and names the file", (_n, text, msg) => {
    const r = validate(withStakes({ "bad.md": text }));
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("INVALID stakes/bad.md: ");
    expect(r.stderr).toContain(msg);
  });

  test("a non-Markdown file in stakes/ fails", () => {
    const r = validate(withStakes({ "notes.txt": "x" }));
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("stakes/notes.txt: not a stake");
  });
});

const RULE = "Never use the any type in new code.";
const NEW_STAKE = `---\ncheck: No new any.\nsuspended: false\n---\n${RULE}\n`;
const DAY_MS = 86_400_000;

/** A world in IMPLEMENT on one store, and the moves the engine would make on that store. */
interface Staked {
  w: World;
  dir: string;
  /** A run of the same factory that has just entered IMPLEMENT. */
  newRun(id: string): Promise<Run>;
  /** The run goes back to IMPLEMENT for a fix attempt. */
  fixAttempt(id: string): Promise<void>;
  /** The next try of the run's current step. */
  step(id: string, tryNo?: number): Promise<Step>;
  /** The engine's move back to IMPLEMENT after CI failed on the PR. */
  fixAttemptAfterCi(id: string): Promise<void>;
  /** The run holds these stakes as unaided attachments before its first IMPLEMENT. Only #65 schedules this in production. */
  unaided(id: string, ...stakes: string[]): Promise<void>;
}

/** Each implement session adds its own file, so every step has a change to push. */
function changingAgent(w: World): void {
  let n = 0;
  w.results.implement = (c) => implementResult(c, (repo) => writeFileSync(join(repo, `src/change-${++n}.js`), "module.exports = 1;\n"));
}

async function inMemory(files: Record<string, string>): Promise<Staked> {
  const w = await world("IMPLEMENT", { plan: PLAN_OK });
  const dir = withStakes(files);
  w.ctx.cfg = config.load(dir);
  changingAgent(w);
  return {
    w,
    dir,
    newRun: async (id) => w.mem.addRun({ id, ticket: w.run.ticket, state: "IMPLEMENT", plan: PLAN_OK }),
    fixAttempt: async (id) => {
      const r = w.mem.runs.get(id)!;
      Object.assign(r, { state_seq: r.state_seq + 1, fix_attempts: r.fix_attempts + 1, feedback: { source: "implement", reason: "again" } });
    },
    step: async (id, tryNo = 1) => {
      const r = w.mem.runs.get(id)!;
      return w.mem.addStep(r, { id: `${id}-s${r.state_seq}-t${tryNo}`, try: tryNo });
    },
    fixAttemptAfterCi: (id) => w.ctx.db.transition(id, "IMPLEMENT", "fix attempt 1: CI failed", 2, { fix_attempts: 1, feedback: { source: "ci", checks: [] } }),
    unaided: async (id, ...stakes) => {
      w.mem.stakesAttached.add(id);
      for (const name of stakes) {
        const { rule, check } = w.ctx.cfg.stakes.get(name)!;
        w.mem.attachments.push({ run_id: id, stake: name, kind: "unaided", rule, stake_check: check, grade: null, violation_count: null, cited_lines: null, reason: null, attached_at: new Date(w.clock.now()) });
      }
    },
  };
}

const { dbTest, freshDb } = usePostgres("stakes.test.ts");

/** The same moves on a real database, through the calls the engine makes. */
function onPostgres(w: World, db: PgDb, dir: string): Staked {
  w.ctx.db = db;
  const newRun = async (id: string) => {
    await db.createRun(id, w.run.factory, w.run.ticket, "v", w.run.automation!);
    await db.transition(id, "IMPLEMENT", "plan ready", 1, { plan: PLAN_OK });
    return (await db.getRun(id))!;
  };
  return {
    w,
    dir,
    newRun,
    fixAttempt: async (id) => {
      const r = (await db.getRun(id))!;
      await db.transition(id, "IMPLEMENT", "fix", r.fix_attempts + 2, { fix_attempts: r.fix_attempts + 1, feedback: { source: "implement", reason: "again" } });
    },
    step: async (id, tryNo = 1) => {
      const r = (await db.getRun(id))!;
      return db.createStep(r, config.STATE_AGENT[r.state]?.[1] ?? null, "m", tryNo);
    },
    fixAttemptAfterCi: (id) => db.transition(id, "IMPLEMENT", "fix attempt 1: CI failed", 2, { fix_attempts: 1, feedback: { source: "ci", checks: [] } }),
    unaided: async (id, ...stakes) => {
      const at = new Date(w.clock.now());
      await db.q("UPDATE runs SET stakes_attached_at = $2 WHERE id = $1", id, at);
      for (const name of stakes) {
        const { rule, check } = w.ctx.cfg.stakes.get(name)!;
        await db.q("INSERT INTO stake_attachments (run_id, stake, kind, rule, stake_check, attached_at) VALUES ($1, $2, 'unaided', $3, $4, $5)", id, name, rule, JSON.stringify(check), at);
      }
    },
  };
}

async function inPostgres(files: Record<string, string>): Promise<Staked & { url: string }> {
  const w = await world("IMPLEMENT", { plan: PLAN_OK });
  const dir = withStakes(files);
  w.ctx.cfg = config.load(dir);
  changingAgent(w);
  const { db, url } = await freshDb();
  const s = onPostgres(w, db, dir);
  w.run = await s.newRun("run-1");
  return { ...s, url };
}

/** Run one IMPLEMENT step of the run; returns the prompt its agent received. */
async function implement(s: Staked, id: string, tryNo = 1): Promise<string> {
  const before = s.w.agentCalls.length;
  await doImplement(s.w.ctx, (await s.w.ctx.db.getRun(id))!, await s.step(id, tryNo));
  return s.w.agentCalls[before]!.command;
}

const attachmentsOf = async (s: Staked, id: string) => (await build((await s.w.ctx.db.getRun(id))!, s.w.ctx.db)).attachments as Dict[];
const enforced = (id: string, ...stakes: string[]) => stakes.map((stake) => ({ run_id: id, stake, kind: "enforced" }));

/** Replace the definition's stake files, as a maintainer's edit and a config reload do. */
function editStakes(s: Staked, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) write(join(s.dir, "stakes", name), text);
  s.w.ctx.cfg = config.load(s.dir);
}

const STORES: [string, typeof test.skip, (files: Record<string, string>) => Promise<Staked>][] = [
  ["in memory", test, inMemory],
  ["Postgres", dbTest, inPostgres],
];

describe.each(STORES)("stakes: memorize (%s)", (_store, storeTest, start) => {
  storeTest("a new stake gets one enforced attachment: its rule is in the IMPLEMENT prompt and the run record holds it", async () => {
    const s = await start({ "no-any.md": NEW_STAKE });
    expect(await implement(s, "run-1")).toContain(RULE);
    expect(await attachmentsOf(s, "run-1")).toEqual(enforced("run-1", "no-any"));
  });

  storeTest("a fix attempt and a retry reuse the attachments: an edited rule and a new stake wait for the next run", async () => {
    const s = await start({ "no-any.md": NEW_STAKE });
    await implement(s, "run-1");
    const edited = "Use unknown instead of any.";
    editStakes(s, { "no-any.md": NEW_STAKE.replace(RULE, edited), "later.md": "---\ncheck: x\nsuspended: false\n---\nA later rule.\n" });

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
  });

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
});

describe("stakes: only the IMPLEMENT prompt carries an enforced rule", () => {
  test("TRIAGE, PLAN and VERIFY prompts do not", async () => {
    const s = await inMemory({ "no-any.md": NEW_STAKE });
    const { w } = s;
    await doTriage(w.ctx, moveRun(w, "TRIAGE"), stepFor(w));
    await doPlan(w.ctx, moveRun(w, "PLAN"), stepFor(w));
    await doImplement(w.ctx, moveRun(w, "IMPLEMENT"), stepFor(w));
    await doVerify(w.ctx, moveRun(w, "VERIFY"), stepFor(w));
    expect(w.agentCalls.map((c) => [c.skill, c.command.includes(RULE)])).toEqual([
      ["triage", false],
      ["plan", false],
      ["implement", true],
      ["verify", false],
    ]);
  });
});

/** Run the run's IMPLEMENT through the step executor, as the engine does; returns the prompt its agent received. */
async function implemented(s: Staked, id: string): Promise<string> {
  const before = s.w.agentCalls.length;
  const step = await s.step(id);
  await execute(s.w.ctx, step.id);
  expect((await s.w.ctx.db.getStep(step.id))!.status).toBe("succeeded");
  return s.w.agentCalls[before]!.command;
}

/** Move the run to GRADE and run one GRADE step. */
async function grade(s: Staked, id: string): Promise<Dict> {
  await s.w.ctx.db.transition(id, "GRADE", "verifier passed");
  return doGrade(s.w.ctx, (await s.w.ctx.db.getRun(id))!, await s.step(id));
}

const good = (stake: string, over: Dict = {}): Dict => ({ stake, grade: "good", violation_count: 0, cited_lines: [], reason: "The change follows the rule.", ...over });
const graderSays = (...grades: Dict[]) => (): Dict => ({ skill: "grade", grades });

describe.each(STORES)("stakes: the GRADE step (%s)", (_store, storeTest, start) => {
  storeTest("the grader gets the change, the redacted IMPLEMENT transcript and the rule; its grade is stored with the attachment", async () => {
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
      { run_id: "run-1", stake: "no-any", kind: "unaided", grade: "good", violation_count: 0, cited_lines: [], reason: "The change follows the rule." },
    ]);
  });

  storeTest("a failing command check runs at the head commit before the grader, is Again whatever the grader answers, and its output is stored redacted", async () => {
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
      expect.objectContaining({ grade: "again", violation_count: 1, cited_lines: [], reason: `The command check exited ${attachment.command.exit_code}.` }),
    ]);
    const steps = await s.w.ctx.db.stepsForRun("run-1");
    const evidence = steps.at(-1)!.evidence!;
    expect(evidence.map((p) => p.split("/").at(-1))).toEqual(["stake-check-no-any.txt"]);
    expect(read(evidence[0]!)).toContain("found [REDACTED]");
    expect(read(evidence[0]!)).not.toContain(GH_TOKEN);
  });

  storeTest("a passing command check keeps the grader's effort grade", async () => {
    const s = await start({ "no-any.md": `---\ncheck:\n  run: test -f src/change-1.js\nsuspended: false\n---\n${RULE}\n` });
    await s.unaided("run-1", "no-any");
    await implemented(s, "run-1");
    s.w.results.grade = graderSays(good("no-any", { grade: "easy", reason: "It held the rule." }));
    await grade(s, "run-1");
    expect(await attachmentsOf(s, "run-1")).toEqual([expect.objectContaining({ grade: "easy", violation_count: 0, reason: "It held the rule." })]);
  });

  storeTest("a command check that changes the checkout affects neither the next check nor the grader", async () => {
    const s = await start({
      "a-dirty.md": `---\ncheck:\n  run: "echo broken > src/index.js; echo untracked > stray.txt"\nsuspended: false\n---\nFirst rule.\n`,
      "b-clean.md": `---\ncheck:\n  run: "grep -q 'a + b' src/index.js && test ! -f stray.txt"\nsuspended: false\n---\nSecond rule.\n`,
    });
    await s.unaided("run-1", "a-dirty", "b-clean");
    await implemented(s, "run-1");
    let index = "";
    let exits: number[] = [];
    s.w.results.grade = (c: AgentCall) => {
      index = read(join(c.root, "workspace/repo/src/index.js"));
      exits = JSON.parse(read(join(c.root, "workspace/.factory/grade-context.json"))).attachments.map((a: Dict) => a.command.exit_code);
      return graderSays(good("a-dirty"), good("b-clean"))();
    };
    await grade(s, "run-1");
    expect(exits).toEqual([0, 0]);
    expect(index).toContain("a + b");
  });

  describe("a grader failure", () => {
    const criterion = async () => {
      const s = await start({ "no-any.md": NEW_STAKE, "docs.md": `---\ncheck: Every function has a doc comment.\nsuspended: false\n---\nDocument functions.\n` });
      await s.unaided("run-1", "docs", "no-any");
      await implemented(s, "run-1");
      await s.w.ctx.db.transition("run-1", "GRADE", "verifier passed");
      return s;
    };
    /** Run GRADE through the step executor; the step's status and error, and whether any grade was stored. */
    const tryGrade = async (s: Staked) => {
      const step = await s.step("run-1");
      await execute(s.w.ctx, step.id);
      const row = (await s.w.ctx.db.getStep(step.id))!;
      const graded = (await s.w.ctx.db.attachmentsForRun("run-1")).filter((a) => a.grade !== null);
      return { status: row.status, error: row.error, graded: graded.length };
    };

    const INVALID: [string, Dict, RegExp][] = [
      ["a result that breaks the schema", { skill: "grade", grades: [{ stake: "docs", grade: "great" }] }, /does not match its schema/],
      ["a passed grade with a violation", { skill: "grade", grades: [good("docs", { violation_count: 1 }), good("no-any")] }, /does not match its schema/],
      ["a reason on two lines", { skill: "grade", grades: [good("docs", { reason: "One.\nTwo." }), good("no-any")] }, /does not match its schema/],
      ["a missing attachment", { skill: "grade", grades: [good("docs")] }, /one result each/],
      ["a stake the run does not carry", { skill: "grade", grades: [good("docs"), good("other")] }, /one result each/],
      ["two results for one attachment", { skill: "grade", grades: [good("docs"), good("docs"), good("no-any")] }, /one result each/],
      ["a criterion violation without cited lines", { skill: "grade", grades: [good("docs", { grade: "again", violation_count: 1 }), good("no-any")] }, /cited lines/],
    ];
    storeTest.each(INVALID)("%s fails the step and stores no grade", async (_name, answer, error) => {
      const s = await criterion();
      s.w.results.grade = () => answer;
      const out = await tryGrade(s);
      expect(out).toMatchObject({ status: "failed", graded: 0 });
      expect(out.error).toMatch(error);
    });

    storeTest("no result file fails the step, even when a command check planted one", async () => {
      const planted = JSON.stringify({ skill: "grade", grades: [good("no-any")] }).replaceAll('"', '\\"');
      const s = await start({ "no-any.md": `---\ncheck:\n  run: 'echo "${planted}" > /workspace/.factory/result.json'\nsuspended: false\n---\n${RULE}\n` });
      await s.unaided("run-1", "no-any");
      await implemented(s, "run-1");
      await s.w.ctx.db.transition("run-1", "GRADE", "verifier passed");
      s.w.sb.agent = () => 0;
      const out = await tryGrade(s);
      expect(out).toMatchObject({ status: "failed", graded: 0 });
      expect(out.error).toMatch(/no result file/);
    });

    storeTest("a passing command check graded Again fails the step", async () => {
      const s = await start({ "no-any.md": `---\ncheck:\n  run: "true"\nsuspended: false\n---\n${RULE}\n` });
      await s.unaided("run-1", "no-any");
      await implemented(s, "run-1");
      await s.w.ctx.db.transition("run-1", "GRADE", "verifier passed");
      s.w.results.grade = graderSays(good("no-any", { grade: "again", violation_count: 1 }));
      const out = await tryGrade(s);
      expect(out).toMatchObject({ status: "failed", graded: 0 });
      expect(out.error).toMatch(/passed/);
    });

    storeTest("a run that left GRADE while the grader worked stores no grade", async () => {
      const s = await criterion();
      s.w.results.grade = graderSays(good("docs"), good("no-any"));
      const run = s.w.sb.run.bind(s.w.sb);
      s.w.sb.run = async (id, command, opts) => {
        if (command.startsWith("unset ANTHROPIC_API_KEY;")) await s.w.ctx.db.transition("run-1", "ESCALATED", "timed out");
        return run(id, command, opts);
      };
      const out = await tryGrade(s);
      expect(out).toMatchObject({ status: "interrupted", graded: 0 });
    });
  });
});

/** Two unaided attachments, graded: `docs` lapsed and `no-any` passed. The run is in GRADE. */
async function gradedWithLapse(start: (files: Record<string, string>) => Promise<Staked>): Promise<Staked> {
  const s = await start({ "no-any.md": NEW_STAKE, "docs.md": `---\ncheck: Every function has a doc comment.\nsuspended: false\n---\nDocument functions.\n` });
  await s.unaided("run-1", "docs", "no-any");
  await implemented(s, "run-1");
  s.w.results.grade = graderSays(
    good("docs", { grade: "again", violation_count: 2, cited_lines: [{ path: "src/change-1.js", line: 1 }], reason: `The new function has no doc comment ${GH_TOKEN}.` }),
    good("no-any", { reason: "No new any appears." }),
  );
  await grade(s, "run-1");
  return s;
}

/** Open the PR for the run's head; returns its body. */
async function openPr(s: Staked): Promise<string> {
  const { db } = s.w.ctx;
  const head = (await db.getRun("run-1"))!.head_sha!;
  await db.updateRun("run-1", { verdict: { verdict: "pass", commit_sha: head, model: "m", tamper_check: "clean", summary: "ok", checks: [] } });
  await db.transition("run-1", "OPEN_PR", "graded");
  await doOpenPr(s.w.ctx, (await db.getRun("run-1"))!, await s.step("run-1"));
  return s.w.gh.pulls[0]!.body;
}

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

  storeTest.each(["ESCALATED", "REJECTED"])("a run that ends %s keeps no grades, even after it reached the PR", async (end) => {
    const s = await gradedWithLapse(start);
    await s.w.ctx.db.transition("run-1", "OPEN_PR", "graded");
    expect((await attachmentsOf(s, "run-1")).map((a) => a.grade)).toEqual(["again", "good"]);
    await s.w.ctx.db.transition("run-1", end, "stopped");
    expect(await attachmentsOf(s, "run-1")).toEqual([
      { run_id: "run-1", stake: "docs", kind: "unaided" },
      { run_id: "run-1", stake: "no-any", kind: "unaided" },
    ]);
  });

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

describe("stakes: the run record", () => {
  dbTest("holds each grade and matches its schema", async () => {
    const s = await gradedWithLapse(inPostgres);
    const record = await build((await s.w.ctx.db.getRun("run-1"))!, s.w.ctx.db, s.w.ctx.cfg);
    expect(record.attachments).toEqual([
      { run_id: "run-1", stake: "docs", kind: "unaided", grade: "again", violation_count: 2, cited_lines: [{ path: "src/change-1.js", line: 1 }], reason: "The new function has no doc comment [REDACTED]." },
      { run_id: "run-1", stake: "no-any", kind: "unaided", grade: "good", violation_count: 0, cited_lines: [], reason: "No new any appears." },
    ]);
    const check = new Ajv2020({ strict: false, validateFormats: false }).compile(JSON.parse(read(join(ROOT, "schemas/run-record.schema.json"))));
    expect(check(JSON.parse(JSON.stringify(record))), JSON.stringify(check.errors)).toBe(true);
  });
});

describe("stakes: the schedule survives a restart", () => {
  dbTest("after a restart, a run's attachments stand and a stake still waits out its stored due time", async () => {
    const s = await inPostgres({ "no-any.md": NEW_STAKE });
    await implement(s, "run-1");
    const dueMs = s.w.clock.now() + 5 * DAY_MS;
    // No grade can move a schedule yet (ticket #65), so the test stores a due time as a graded stake would have one.
    await (s.w.ctx.db as PgDb).q("UPDATE stake_schedules SET due_at = $1 WHERE stake = 'no-any'", new Date(dueMs));

    const after = new PgDb({ connectionString: s.url });
    try {
      await after.migrate();
      const r = onPostgres(s.w, after, s.dir);
      await r.fixAttempt("run-1");
      expect(await implement(r, "run-1")).toContain(RULE);

      await r.newRun("run-2");
      expect(await implement(r, "run-2")).not.toContain(RULE);
      expect(await attachmentsOf(r, "run-2")).toEqual([]);

      s.w.clock.t = dueMs;
      await r.newRun("run-3");
      expect(await implement(r, "run-3")).toContain(RULE);
    } finally {
      await after.close();
    }
  });
});
