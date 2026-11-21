import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

import * as config from "../src/config.js";
import { PgDb, type Run, type Step } from "../src/db.js";
import { build } from "../src/records.js";
import { doImplement, doPlan, doTriage, doVerify } from "../src/steps.js";
import { copyDefinition, validate, write } from "./helpers.js";
import { implementResult, moveRun, PLAN_OK, stepFor, usePostgres, world, type World } from "./step-harness.js";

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
    step: async (id, tryNo = 1) => db.createStep((await db.getRun(id))!, "coder", "m", tryNo),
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

const attachmentsOf = async (s: Staked, id: string) => (await build((await s.w.ctx.db.getRun(id))!, s.w.ctx.db)).attachments;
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
