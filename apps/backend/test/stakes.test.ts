import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StakeList, StakeSummary as ApiStakeSummary } from "@factory/api";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Hono } from "hono";
import { setSignedCookie } from "hono/cookie";
import { describe, expect, test, vi } from "vitest";

import * as config from "../src/config.js";
import { createDashboardApp } from "../src/dashboard.js";
import { PgDb, type Run, type Step } from "../src/db.js";
import { build } from "../src/records.js";
import { doGrade, doImplement, doOpenPr, doPlan, doTriage, doVerify, execute, Superseded } from "../src/steps.js";
import type { AgentCall } from "./fakes.js";
import { copyDefinition, read, ROOT, tmpPath, write } from "./helpers.js";
import { GH_TOKEN, implementResult, moveRun, PLAN_OK, stepFor, usePostgres, world, type Dict, type World } from "./step-harness.js";

// These tests run several IMPLEMENT steps, each with real git work.
vi.setConfig({ testTimeout: 30_000 });

/** A definition copy with the given files under stakes/ and optional `scheduler` overrides in factory.yaml. */
function withStakes(files: Record<string, string>, scheduler?: Dict): string {
  const d = copyDefinition();
  mkdirSync(join(d, "stakes"));
  for (const [name, text] of Object.entries(files)) write(join(d, "stakes", name), text);
  if (scheduler) {
    const f = join(d, "factory.yaml");
    write(f, `${read(f)}\nscheduler:\n${Object.entries(scheduler).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`).join("\n")}\n`);
  }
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

const RULE = "Never use the any type in new code.";
const NEW_STAKE = `---\ncheck: No new any.\nsuspended: false\n---\n${RULE}\n`;
const DAY_MS = 86_400_000;

/** A world in IMPLEMENT on one store, and the moves the engine would make on that store. */
interface Staked {
  w: World;
  dir: string;
  /** A run of the same factory that has just entered IMPLEMENT. */
  newRun(id: string, ticket?: Dict): Promise<Run>;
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

async function inMemory(files: Record<string, string>, scheduler?: Dict): Promise<Staked> {
  const w = await world("IMPLEMENT", { plan: PLAN_OK });
  const dir = withStakes(files, scheduler);
  w.ctx.cfg = config.load(dir);
  changingAgent(w);
  return {
    w,
    dir,
    newRun: async (id, ticket = w.run.ticket) => w.mem.addRun({ id, ticket, state: "IMPLEMENT", plan: PLAN_OK }),
    fixAttempt: async (id) => {
      const r = w.mem.runs.get(id)!;
      Object.assign(r, { state_seq: r.state_seq + 1, fix_attempts: r.fix_attempts + 1, feedback: { source: "implement", reason: "again" } });
    },
    step: async (id, tryNo = 1) => {
      const r = w.mem.runs.get(id)!;
      return w.mem.addStep(r, { id: `${id}-s${r.state_seq}-t${tryNo}`, try: tryNo });
    },
    fixAttemptAfterCi: async (id) => {
      await w.ctx.db.transition(id, "IMPLEMENT", "fix attempt 1: CI failed", 2, { fix_attempts: 1, feedback: { source: "ci", checks: [] } });
    },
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
  const newRun = async (id: string, ticket = w.run.ticket) => {
    await db.createRun(id, w.run.factory, ticket, "v", w.run.automation!);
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
    fixAttemptAfterCi: async (id) => {
      await db.transition(id, "IMPLEMENT", "fix attempt 1: CI failed", 2, { fix_attempts: 1, feedback: { source: "ci", checks: [] } });
    },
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

async function inPostgres(files: Record<string, string>, scheduler?: Dict): Promise<Staked & { url: string }> {
  const w = await world("IMPLEMENT", { plan: PLAN_OK });
  const dir = withStakes(files, scheduler);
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

/** Delete a stake file and reload the definition, as a maintainer throwing out a stake does. */
function deleteStake(s: Staked, file: string): void {
  rmSync(join(s.dir, "stakes", file));
  s.w.ctx.cfg = config.load(s.dir);
}

/** Rename a stake file (optionally updating its contents) and reload the definition. */
function renameStake(s: Staked, from: string, to: string, text?: string): void {
  const dest = join(s.dir, "stakes", to);
  renameSync(join(s.dir, "stakes", from), dest);
  if (text !== undefined) write(dest, text);
  s.w.ctx.cfg = config.load(s.dir);
}

const STORES: [string, typeof test.skip, (files: Record<string, string>, scheduler?: Dict) => Promise<Staked>][] = [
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
      expect.objectContaining({ stake: "cmd", rule: "Never leak [REDACTED].", stake_check: { run: "lint --token [REDACTED]" } }),
      expect.objectContaining({ stake: "crit", rule: "Strip [REDACTED] from output.", stake_check: "No [REDACTED] in code." }),
    ]);
    expect(JSON.stringify(stored)).not.toContain(GH_TOKEN);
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
async function openPr(s: Staked, id = "run-1"): Promise<string> {
  const { db } = s.w.ctx;
  const head = (await db.getRun(id))!.head_sha!;
  await db.updateRun(id, { verdict: { verdict: "pass", commit_sha: head, model: "m", tamper_check: "clean", summary: "ok", checks: [] } });
  await db.transition(id, "OPEN_PR", "graded");
  await doOpenPr(s.w.ctx, (await db.getRun(id))!, await s.step(id));
  const pr = (await db.getRun(id))!.pr!;
  return s.w.gh.pulls.find((p) => p.number === pr.number)!.body;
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

const MINUTE_MS = 60_000;

/** Enter IMPLEMENT on the run (creating it if it is not run-1): its attachment kinds and whether RULE is in its prompt. */
async function nextRun(s: Staked, id: string): Promise<{ kinds: string[]; ruleInPrompt: boolean }> {
  if (id !== "run-1") await s.newRun(id);
  const prompt = await implemented(s, id);
  return { kinds: (await attachmentsOf(s, id)).map((a) => a.kind), ruleInPrompt: prompt.includes(RULE) };
}

/** Take the stake enforced and finish OPEN_PR; returns the clock time when OPEN_PR finished. */
async function memorized(s: Staked, id: string): Promise<number> {
  expect(await nextRun(s, id)).toEqual({ kinds: ["enforced"], ruleInPrompt: true });
  await openPr(s, id);
  return s.w.clock.now();
}

/** Graduate a single stake through its configured learning steps; returns when the graduating OPEN_PR finished. */
async function graduate(s: Staked): Promise<number> {
  const steps = s.w.ctx.cfg.scheduler.learning_steps_minutes;
  let at = await memorized(s, "run-1");
  for (let i = 1; i < steps.length; i++) {
    s.w.clock.t = at + steps[i]! * MINUTE_MS;
    at = await memorized(s, `learn-${i}`);
  }
  return at;
}

/** Take the stake unaided, grade it, and finish OPEN_PR; returns the clock time when OPEN_PR finished. */
async function recalled(s: Staked, id: string, answer: "again" | "hard" | "good" | "easy", stake = "no-any"): Promise<number> {
  expect(await nextRun(s, id)).toEqual({ kinds: ["unaided"], ruleInPrompt: false });
  const graded =
    answer === "again"
      ? good(stake, { grade: "again", violation_count: 1, cited_lines: [{ path: "src/change-1.js", line: 1 }], reason: "The change broke the rule." })
      : good(stake, { grade: answer });
  s.w.results.grade = graderSays(graded);
  await grade(s, id);
  await openPr(s, id);
  return s.w.clock.now();
}

/** Assert the stake stays in its gap until `fromMs + days`, then comes back unaided and finishes OPEN_PR with `answer`. */
async function dueAfter(s: Staked, fromMs: number, days: number, id: string, answer: "again" | "hard" | "good" | "easy"): Promise<number> {
  s.w.clock.t = fromMs + days * DAY_MS - 1;
  expect(await nextRun(s, `${id}-early`)).toEqual({ kinds: [], ruleInPrompt: false });
  s.w.clock.t = fromMs + days * DAY_MS;
  return recalled(s, id, answer);
}

describe.each(STORES)("stakes: the gap (%s)", (_store, storeTest, start) => {
  storeTest("a new stake stays enforced through its learning steps, then waits out the graduating interval and comes back unaided", async () => {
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
  });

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

  storeTest("Hard at 1 day floors at 2 days, and Easy grows by the easy bonus and raises ease by 15 points", async () => {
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
  });

  storeTest("ease stops dropping at the 130% floor", async () => {
    // Starting 140% on 20d -> Hard 24d (130%) -> Hard 29d (stays 130%, not 115%) -> Good 38d (not 36d).
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], graduating_interval_days: 20, starting_ease_percent: 140 });
    let at = await graduate(s);
    at = await dueAfter(s, at, 20, "floor-1", "hard");
    at = await dueAfter(s, at, 24, "floor-2", "hard");
    at = await dueAfter(s, at, 29, "floor-3", "good");
    await dueAfter(s, at, 38, "floor-4", "good");
  });

  storeTest("an idle factory waits for the next run, and overdue reviews widen Good and Easy (not Hard) by Anki's arithmetic", async () => {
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
    s.w.results.grade = graderSays(good("a-hard", { grade: "hard" }), good("b-good", { grade: "good" }), good("c-easy", { grade: "easy" }));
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
  });

  storeTest("scheduler settings (hard interval, easy bonus, interval modifier) govern the gaps", async () => {
    const s = await start(
      { "a-hard.md": NEW_STAKE, "b-good.md": NEW_STAKE, "c-easy.md": NEW_STAKE },
      { learning_steps_minutes: [1], graduating_interval_days: 10, hard_interval_percent: 100, easy_bonus_percent: 150, interval_modifier_percent: 80 },
    );
    await implemented(s, "run-1");
    await openPr(s, "run-1");
    s.w.clock.t += 10 * DAY_MS;

    await s.newRun("rev");
    await implemented(s, "rev");
    s.w.results.grade = graderSays(good("a-hard", { grade: "hard" }), good("b-good", { grade: "good" }), good("c-easy", { grade: "easy" }));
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
      { learning_steps_minutes: [1], graduating_interval_days: 10, hard_interval_percent: 80, interval_modifier_percent: 40 },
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

  storeTest("one run carries enforced and unaided stakes at once, prompts only the enforced rule, and advances both at OPEN_PR", async () => {
    const secondRule = "Document every exported function.";
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1, 10] });
    const graduated = await graduate(s);
    editStakes(s, { "docs.md": `---\ncheck: Every exported function has a doc comment.\nsuspended: false\n---\n${secondRule}\n` });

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
  });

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

  storeTest("CI failure on OPEN_PR does not move the schedule; a fix attempt's new grade moves it when CI passes", async () => {
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1] });
    const graduated = await graduate(s);

    s.w.clock.t = graduated + DAY_MS;
    expect(await nextRun(s, "ci-run")).toEqual({ kinds: ["unaided"], ruleInPrompt: false });
    s.w.results.grade = graderSays(good("no-any", { grade: "easy" }));
    await grade(s, "ci-run");

    // First OPEN_PR hits CI failure: schedule must stay untouched.
    s.w.gh.workflowRuns = async () => [{ name: "ci", status: "completed", conclusion: "failure", html_url: "https://ci.example.test/fail" }];
    await openPr(s, "ci-run");

    // Fix attempt drops old grades, re-grades as Hard (2d, not Easy's 4d), then CI passes.
    await s.fixAttemptAfterCi("ci-run");
    await implemented(s, "ci-run");
    s.w.results.grade = graderSays(good("no-any", { grade: "hard" }));
    await grade(s, "ci-run");
    s.w.gh.workflowRuns = async () => [{ name: "ci", status: "completed", conclusion: "success", html_url: "https://ci.example.test/ok" }];
    await openPr(s, "ci-run");
    const at = s.w.clock.now();

    await dueAfter(s, at, 2, "after-ci", "good");
  });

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

  storeTest("a run that leaves OPEN_PR while waiting for CI throws Superseded and does not move the schedule", async () => {
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1] });
    expect(await nextRun(s, "run-1")).toEqual({ kinds: ["enforced"], ruleInPrompt: true });
    const { db } = s.w.ctx;
    const head = (await db.getRun("run-1"))!.head_sha!;
    await db.updateRun("run-1", { verdict: { verdict: "pass", commit_sha: head, model: "m", tamper_check: "clean", summary: "ok", checks: [] } });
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
  });
});

describe.each(STORES)("stakes: lapses and relearning (%s)", (_store, storeTest, start) => {
  storeTest("Again sends a stake to relearning as enforced, then returns it to review with a 1-day gap and 20 points less ease", async () => {
    // Defaults: relearning_steps_minutes [10], new_interval_percent 0, minimum_interval_days 1, starting_ease_percent 250.
    // Graduate at 10d -> lapse -> relearn after 10m (enforced) -> review at 1d (ease 230%) -> Good 3d -> Good 7d (not 8d at 250%).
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
  });

  storeTest("multiple relearning steps each attach as enforced before returning to review", async () => {
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], relearning_steps_minutes: [5, 30] });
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

  storeTest("new_interval_percent scales the old gap with a floor at minimum_interval_days, and ease floors at 130%", async () => {
    // 20d * 50% = 10d -> 10d * 50% = 5d -> 5d * 50% = 3d -> 3d * 50% = 2d floored at minimum_interval_days (3d).
    // Ease starts at 145%: lapse 1 -> 130% (not 125%), lapse 2 -> 130% (not 110%).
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
    for (const [n, expectedGap] of [[1, 20], [2, 10], [3, 5], [4, 3]] as const) {
      at = await dueAfter(s, at, expectedGap, `lapse-${n}`, "again");
      s.w.clock.t = at + 10 * MINUTE_MS;
      at = await memorized(s, `relearn-${n}`);
    }
    // After 4th lapse from 3d, gap is floored at 3d; Good from 3d at 130% ease:
    // hard = max(round(3*1.2), 4) = 4; good = max(round(3*1.3)=4, hard+1=5) = 5d;
    // then from 5d: hard = round(5*1.2)=6; good = max(round(5*1.3)=7, 7) = 7d;
    // then from 7d: hard = round(7*1.2)=8; good = max(round(7*1.3)=9, 9) = 9d (at 110% would be 9, let's check at 20d!).
    at = await dueAfter(s, at, 3, "after-floor", "good");

    // Verify the 130% ease floor directly at 20d (145% -> 130% -> 130%, Good from 20d = 26d, not 25d or 22d).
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
  });

  storeTest("empty relearning_steps_minutes returns a lapsed stake straight to review after its new gap", async () => {
    const s = await start(
      { "no-any.md": NEW_STAKE },
      { learning_steps_minutes: [1], graduating_interval_days: 10, relearning_steps_minutes: [], new_interval_percent: 50, minimum_interval_days: 1 },
    );
    let at = await graduate(s);
    at = await dueAfter(s, at, 10, "lapse-empty", "again");
    await dueAfter(s, at, 5, "rev-empty", "good");
  });
});

/** Graduate a single stake and lapse it `count` times, relearning between lapses; returns when the last lapse finished OPEN_PR. */
async function lapseTimes(s: Staked, count: number, gapDays = s.w.ctx.cfg.scheduler.graduating_interval_days, prefix = "l"): Promise<number> {
  const relearnMin = s.w.ctx.cfg.scheduler.relearning_steps_minutes[0]!;
  let at = await graduate(s);
  for (let i = 1; i <= count; i++) {
    s.w.clock.t = at + (i === 1 ? gapDays : 1) * DAY_MS;
    at = await recalled(s, `${prefix}-lapse-${i}`, "again");
    if (i < count) {
      s.w.clock.t = at + relearnMin * MINUTE_MS;
      at = await memorized(s, `${prefix}-relearn-${i}`);
    }
  }
  return at;
}

describe.each(STORES)("stakes: stuck stakes (%s)", (_store, storeTest, start) => {
  storeTest("after 8 lapses (the default stuck threshold), a stake stops attaching", async () => {
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1] });
    const at = await lapseTimes(s, 8);

    s.w.clock.t = at + 10 * MINUTE_MS;
    expect(await nextRun(s, "stuck-relearn")).toEqual({ kinds: [], ruleInPrompt: false });
    s.w.clock.t = at + 30 * DAY_MS;
    expect(await nextRun(s, "stuck-later")).toEqual({ kinds: [], ruleInPrompt: false });
  });

  storeTest("toggling suspended alone does not restart a stuck stake, while editing its rule text restarts it at learning with ease and lapses cleared", async () => {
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
  });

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

  storeTest("editing the rule text or check of a non-stuck stake keeps its schedule and still lets it become stuck at the threshold", async () => {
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
  });
});

const TEST_SESSION_SECRET = "stakes-test-session-secret-0123456789abcdef";
const DASHBOARD_STATIC = (() => {
  const dir = tmpPath();
  write(join(dir, "_shell.html"), "<!doctype html><title>shell</title>");
  return dir;
})();

const sessionCookiePromise: Promise<string> = (async () => {
  const app = new Hono();
  app.get("/", async (c) => {
    const payload = Buffer.from(
      JSON.stringify({ login: "ada", name: "Ada", avatarUrl: "https://example.test/ada.png", exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString("base64url");
    await setSignedCookie(c, "factory_session", payload, TEST_SESSION_SECRET, {
      path: "/",
      secure: true,
      prefix: "host",
      httpOnly: true,
      sameSite: "Strict",
      maxAge: 3600,
    });
    return c.text("ok");
  });
  const res = await app.request("/");
  return res.headers.get("set-cookie")!.split(";")[0]!;
})();

const refuse = async (): Promise<never> => {
  throw new Error("no operator actions in these tests");
};

/** Query the dashboard HTTP API for the factory's active stakes and deleted-stake grade history. */
async function stakesApi(s: Staked): Promise<StakeList> {
  const cookie = await sessionCookiePromise;
  const app = createDashboardApp(
    {
      factories: [{ name: s.w.run.factory, redactor: s.w.ctx.redactor, definition: s.w.ctx.cfg, definitionFiles: new Map() }],
      publicUrl: "http://127.0.0.1",
      allowedLogin: "ada",
      clientId: "id",
      clientSecret: "secret",
      sessionSecret: TEST_SESSION_SECRET,
      githubWebUrl: "http://127.0.0.1",
      githubApiUrl: "http://127.0.0.1",
      staticDir: DASHBOARD_STATIC,
      githubAppId: null,
      notifierConfigured: false,
      dataDir: s.w.ctx.dataDir!,
    },
    { db: s.w.ctx.db, actions: { answerRun: refuse, approveRun: refuse, retryRun: refuse } },
  );
  const res = await app.request(`/api/dashboard/factories/${s.w.run.factory}/stakes`, { headers: { Cookie: cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as StakeList;
}

/** One active stake as reported by GET /api/dashboard/factories/:factory/stakes. */
async function stakeOf(s: Staked, name = "no-any"): Promise<ApiStakeSummary> {
  const found = (await stakesApi(s)).stakes.find((x) => x.name === name);
  if (!found) throw new Error(`no summary for stake ${name}`);
  return found;
}

describe.each(STORES)("stakes: ready to throw out (%s)", (_store, storeTest, start) => {
  storeTest("a stake shows as ready_to_throw_out once its gap reaches 60 days (the default maximum), and leaves that state if it lapses", async () => {
    // Defaults: starting ease 250%, max_gap_days 60.
    // 1d -> Good 3d -> Good 8d -> Good 20d -> Good 50d (< 60: still review) -> Good 125d (>= 60: ready_to_throw_out).
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1, 10] });
    expect(await stakeOf(s)).toMatchObject({ state: "learning", gapDays: 0, easePercent: 250, lapses: 0, dueAt: null });

    let at = await memorized(s, "run-1");
    expect(await stakeOf(s)).toMatchObject({ state: "learning", gapDays: 0, dueAt: new Date(at + 10 * MINUTE_MS).toISOString() });

    s.w.clock.t = at + 10 * MINUTE_MS;
    at = await memorized(s, "learn-2");
    expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 1, easePercent: 250, lapses: 0, dueAt: new Date(at + DAY_MS).toISOString() });

    for (const [id, wait, nextGap] of [
      ["rev-1", 1, 3],
      ["rev-2", 3, 8],
      ["rev-3", 8, 20],
      ["rev-4", 20, 50],
    ] as const) {
      at = await dueAfter(s, at, wait, id, "good");
      expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: nextGap, dueAt: new Date(at + nextGap * DAY_MS).toISOString() });
    }

    at = await dueAfter(s, at, 50, "rev-5", "good");
    expect(await stakeOf(s)).toMatchObject({ state: "ready_to_throw_out", gapDays: 125, easePercent: 250, lapses: 0, dueAt: new Date(at + 125 * DAY_MS).toISOString() });

    // A ready_to_throw_out stake still attaches unaided if its gap passes before the maintainer deletes it;
    // a lapse moves it out of ready_to_throw_out into relearning and then back to review.
    at = await dueAfter(s, at, 125, "rev-6-lapse", "again");
    expect(await stakeOf(s)).toMatchObject({ state: "relearning", gapDays: 1, easePercent: 230, lapses: 1 });

    s.w.clock.t = at + 10 * MINUTE_MS;
    at = await memorized(s, "relearn-after-ready");
    expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 1, easePercent: 230, lapses: 1 });
  });

  storeTest("exact boundary at max_gap_days: 59 days is review, 60 days is ready_to_throw_out, and custom max_gap_days is respected", async () => {
    // 24d at 250% ease -> Good = round(24 * 2.5) = 60d (exact default threshold).
    const exact = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], graduating_interval_days: 24 });
    let at = await graduate(exact);
    expect(await stakeOf(exact)).toMatchObject({ state: "review", gapDays: 24 });
    at = await dueAfter(exact, at, 24, "hit-60", "good");
    expect(await stakeOf(exact)).toMatchObject({ state: "ready_to_throw_out", gapDays: 60 });

    // 59d stays review (graduating 59d < 60d), and custom max_gap_days: 10 marks 10d ready_to_throw_out.
    const under = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], graduating_interval_days: 59 });
    await graduate(under);
    expect(await stakeOf(under)).toMatchObject({ state: "review", gapDays: 59 });

    const custom = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], graduating_interval_days: 10, max_gap_days: 10 });
    await graduate(custom);
    expect(await stakeOf(custom)).toMatchObject({ state: "ready_to_throw_out", gapDays: 10 });
  });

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

describe.each(STORES)("stakes: suspend and resume (%s)", (_store, storeTest, start) => {
  storeTest("suspending in learning keeps the learning step and due time; resuming continues where it stopped", async () => {
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1, 10] });
    // Finish step 0 -> waiting 10m for step 1.
    const first = await memorized(s, "run-1");
    expect(await stakeOf(s)).toMatchObject({ state: "learning", dueAt: new Date(first + 10 * MINUTE_MS).toISOString() });

    // Suspend: stops attaching and preserves schedule.
    editStakes(s, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
    expect(await stakeOf(s)).toMatchObject({ state: "suspended", dueAt: new Date(first + 10 * MINUTE_MS).toISOString() });

    // Resume BEFORE step 1 is due: still waits out the remaining learning step, then finishes step 1 (graduates, does not repeat step 0).
    s.w.clock.t = first + 5 * MINUTE_MS;
    expect(await nextRun(s, "while-suspended")).toEqual({ kinds: [], ruleInPrompt: false });
    editStakes(s, { "no-any.md": NEW_STAKE });
    expect(await stakeOf(s)).toMatchObject({ state: "learning", dueAt: new Date(first + 10 * MINUTE_MS).toISOString() });

    s.w.clock.t = first + 10 * MINUTE_MS - 1;
    expect(await nextRun(s, "resumed-early")).toEqual({ kinds: [], ruleInPrompt: false });

    s.w.clock.t = first + 10 * MINUTE_MS;
    const graduated = await memorized(s, "resumed-step-1");
    expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 1, dueAt: new Date(graduated + DAY_MS).toISOString() });

    // Now test suspending past the learning step due time on a second stake: resumes immediately at step 1 and graduates.
    const s2 = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1, 10] });
    const f2 = await memorized(s2, "run-1");
    editStakes(s2, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
    s2.w.clock.t = f2 + 5 * DAY_MS;
    expect(await nextRun(s2, "past-due-suspended")).toEqual({ kinds: [], ruleInPrompt: false });

    editStakes(s2, { "no-any.md": NEW_STAKE });
    const g2 = await memorized(s2, "past-due-resumed");
    expect(await stakeOf(s2)).toMatchObject({ state: "review", gapDays: 1, dueAt: new Date(g2 + DAY_MS).toISOString() });
  });

  storeTest("suspending in review keeps gap, ease, and due time; resuming respects not-due and overdue timing", async () => {
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], graduating_interval_days: 4 });
    const graduated = await graduate(s);
    // Lower ease to 235% via Hard -> gap becomes round(4 * 1.2) = 5d.
    const afterHard = await dueAfter(s, graduated, 4, "rev-hard", "hard");
    expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 5, easePercent: 235, dueAt: new Date(afterHard + 5 * DAY_MS).toISOString() });

    // Suspend at +1d, resume at +3d (still before +5d due time): waits until +5d, then attaches unaided.
    s.w.clock.t = afterHard + DAY_MS;
    editStakes(s, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
    expect(await stakeOf(s)).toMatchObject({ state: "suspended", gapDays: 5, easePercent: 235, dueAt: new Date(afterHard + 5 * DAY_MS).toISOString() });

    s.w.clock.t = afterHard + 3 * DAY_MS;
    expect(await nextRun(s, "rev-susp-1")).toEqual({ kinds: [], ruleInPrompt: false });
    editStakes(s, { "no-any.md": NEW_STAKE });
    expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 5, easePercent: 235, dueAt: new Date(afterHard + 5 * DAY_MS).toISOString() });

    // Good from 5d at 235% ease: round(5 * 2.35) = 12d.
    const afterGood = await dueAfter(s, afterHard, 5, "rev-good", "good");
    expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 12, easePercent: 235, dueAt: new Date(afterGood + 12 * DAY_MS).toISOString() });

    // Suspend across the 12d due time: does not attach at +12d or +16d; resumes overdue at +16d (4 days late).
    editStakes(s, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
    s.w.clock.t = afterGood + 12 * DAY_MS;
    expect(await nextRun(s, "rev-susp-due")).toEqual({ kinds: [], ruleInPrompt: false });
    s.w.clock.t = afterGood + 16 * DAY_MS;
    expect(await nextRun(s, "rev-susp-overdue")).toEqual({ kinds: [], ruleInPrompt: false });

    editStakes(s, { "no-any.md": NEW_STAKE });
    const afterOverdue = await recalled(s, "rev-resumed-overdue", "good");
    // Preserved gap 12d, ease 235%, 4 days late: round((12 + 4/2) * 2.35) = round(32.9) = 33d.
    expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 33, easePercent: 235, dueAt: new Date(afterOverdue + 33 * DAY_MS).toISOString() });
    await dueAfter(s, afterOverdue, 33, "rev-after-overdue", "good");
  });

  storeTest("suspending in relearning pauses relearning and resumes with the preserved post-lapse gap, ease, and lapses", async () => {
    const s = await start(
      { "no-any.md": NEW_STAKE },
      { learning_steps_minutes: [1], graduating_interval_days: 10, relearning_steps_minutes: [10], new_interval_percent: 50, minimum_interval_days: 1 },
    );
    const graduated = await graduate(s);
    const lapsed = await dueAfter(s, graduated, 10, "lapse-1", "again");
    expect(await stakeOf(s)).toMatchObject({ state: "relearning", gapDays: 5, easePercent: 230, lapses: 1 });

    // Suspend while in relearning; runs past the 10m relearning step do not attach.
    editStakes(s, { "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") });
    expect(await stakeOf(s)).toMatchObject({ state: "suspended", gapDays: 5, easePercent: 230, lapses: 1 });

    s.w.clock.t = lapsed + 2 * DAY_MS;
    expect(await nextRun(s, "relearn-susp")).toEqual({ kinds: [], ruleInPrompt: false });

    // Resume: finishes relearning as enforced and returns to review with the preserved 5d gap, 230% ease, 1 lapse.
    editStakes(s, { "no-any.md": NEW_STAKE });
    expect(await stakeOf(s)).toMatchObject({ state: "relearning", gapDays: 5, easePercent: 230, lapses: 1 });
    const relearned = await memorized(s, "relearn-resumed");
    expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 5, easePercent: 230, lapses: 1, dueAt: new Date(relearned + 5 * DAY_MS).toISOString() });
    await dueAfter(s, relearned, 5, "review-after-relearn-resume", "good");
  });

  storeTest("a stake created suspended stays suspended until resumed, then starts learning", async () => {
    const s = await start({ "no-any.md": NEW_STAKE.replace("suspended: false", "suspended: true") }, { learning_steps_minutes: [1] });
    expect(await stakeOf(s)).toMatchObject({ state: "suspended", gapDays: 0, easePercent: 250, lapses: 0, dueAt: null });
    expect(await nextRun(s, "run-1")).toEqual({ kinds: [], ruleInPrompt: false });

    editStakes(s, { "no-any.md": NEW_STAKE });
    expect(await stakeOf(s)).toMatchObject({ state: "learning", dueAt: null });
    const graduated = await memorized(s, "run-2");
    expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 1, dueAt: new Date(graduated + DAY_MS).toISOString() });
  });
});

describe.each(STORES)("stakes: file changes (%s)", (_store, storeTest, start) => {
  storeTest("deleting a stake file stops its scheduling and keeps its grade history", async () => {
    const docsRule = "Document every exported function.";
    const s = await start(
      { "no-any.md": NEW_STAKE, "docs.md": `---\ncheck: Every exported function has a doc comment.\nsuspended: false\n---\n${docsRule}\n` },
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
    await s.w.ctx.db.transition("esc-docs", "ESCALATED", "timed out");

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
    expect(noAnyHistory.map((h) => ({ runId: h.runId, grade: h.grade, violationCount: h.violationCount, reason: h.reason }))).toEqual([
      { runId: "rev-2", grade: "again", violationCount: 2, reason: "Used any twice." },
      { runId: "rev-1", grade: "good", violationCount: 0, reason: "The change follows the rule." },
    ]);
    expect(noAnyHistory[0]!.citedLines).toEqual([{ path: "src/change-1.js", line: 1 }]);
    expect(noAnyHistory[0]!.issue.ref).toBe(s.w.run.issue_ref);

    // Past run records still hold the deleted stake's grades.
    expect((await attachmentsOf(s, "rev-2")).map((a) => [a.stake, a.grade, a.violation_count])).toEqual([["no-any", "again", 2]]);
  });

  storeTest("editing rule text keeps the schedule in learning and in review while delivering the updated text on future runs", async () => {
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1, 10], graduating_interval_days: 4 });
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
    expect(await stakeOf(s)).toMatchObject({ state: "review", gapDays: 4, dueAt: new Date(graduated + 4 * DAY_MS).toISOString() });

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
  });

  storeTest("renaming a stake file starts a new schedule under the new name while old history stays under the old name", async () => {
    const s = await start({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1, 10], graduating_interval_days: 4 });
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
    expect(await stakeOf(s, "strict-types")).toMatchObject({ state: "review", gapDays: 4, easePercent: 250, lapses: 0 });

    // strict-types gets its own recall and grade history under the new name.
    s.w.clock.t = newGrad + 4 * DAY_MS;
    await s.newRun("new-recall");
    await implemented(s, "new-recall");
    expect((await attachmentsOf(s, "new-recall")).map((a) => [a.stake, a.kind])).toEqual([["strict-types", "unaided"]]);
    s.w.results.grade = graderSays(good("strict-types", { grade: "easy" }));
    await grade(s, "new-recall");
    await openPr(s, "new-recall");

    // Old history stays under no-any (deletedStakes); new history lives under strict-types (active stakes).
    const api = await stakesApi(s);
    expect(api.deletedStakes).toEqual([
      {
        name: "no-any",
        grades: [expect.objectContaining({ runId: "old-lapse", grade: "again" }), expect.objectContaining({ runId: "old-good", grade: "good" })],
      },
    ]);
    expect(api.stakes[0]!.grades.map((h) => [h.runId, h.grade])).toEqual([["new-recall", "easy"]]);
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

  dbTest("after a restart, ready_to_throw_out state, suspended schedules, and deleted grade history persist", async () => {
    const s = await inPostgres({ "no-any.md": NEW_STAKE }, { learning_steps_minutes: [1], graduating_interval_days: 24 });
    let at = await graduate(s);
    at = await dueAfter(s, at, 24, "hit-60", "good");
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
      expect(api.deletedStakes).toEqual([{ name: "no-any", grades: [expect.objectContaining({ runId: "hit-60", grade: "good" })] }]);
    } finally {
      await after.close();
    }
  });
});
