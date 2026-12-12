/** Shared setup of the stakes suites: the stores, the moves on them and the dashboard calls. Split from stakes.test.ts so vitest runs the suites in parallel. */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StakeList, StakeSummary as ApiStakeSummary } from "@factory/api";
import { Hono } from "hono";
import { setSignedCookie } from "hono/cookie";
import { expect, test, vi } from "vitest";
import * as config from "../src/config.js";
import { createDashboardApp } from "../src/dashboard.js";
import type { PgDb } from "../src/db.js";
import type { Run, Step } from "../src/db.js";
import { createPushBroker } from "../src/push-broker.js";
import { build } from "../src/records.js";
import { doGrade, doImplement, doOpenPr, execute } from "../src/steps.js";
import { edit, read, tmpPath, write } from "./helpers.js";
import { GH_TOKEN, implementResult, PLAN_OK, roleFor, usePostgres, world } from "./step-harness.js";
import type { Dict, World } from "./step-harness.js";
import { copyEngineDefinition } from "./engine-definition.js";

// These tests run several IMPLEMENT steps, each with real git work.
vi.setConfig({ testTimeout: 30_000 });

/**
 * A definition copy with the given files under stakes/ and optional `scheduler` overrides in factory.yaml.
 * Its test command is `sh run-tests.sh`, as `world()` sets: the copy replaces the world's config, and the definition's
 * own `npm test` starts a real npm process in the VERIFY step, which takes tens of seconds on a busy host.
 */
export function withStakes(files: Record<string, string>, scheduler?: Dict): string {
  const d = copyEngineDefinition();
  edit(join(d, "factory.yaml"), "test_command: npm test", "test_command: sh run-tests.sh");
  mkdirSync(join(d, "stakes"));
  for (const [name, text] of Object.entries(files)) write(join(d, "stakes", name), text);
  if (scheduler) {
    const f = join(d, "factory.yaml");
    write(
      f,
      `${read(f)}\nscheduler:\n${Object.entries(scheduler)
        .map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`)
        .join("\n")}\n`,
    );
  }
  return d;
}

export const RUN_STAKE = "---\ncheck:\n  run: ./scripts/no-any.sh\nsuspended: false\n---\nNever use `any`.\n";
export const CRITERION_STAKE =
  "---\ncheck: Every new function has a doc comment.\nsuspended: true\n---\nDocument every new function.\n";

export const RULE = "Never use the any type in new code.";
export const NEW_STAKE = `---\ncheck: No new any.\nsuspended: false\n---\n${RULE}\n`;
export const DAY_MS = 86_400_000;

/** A world in IMPLEMENT on one store, and the moves the engine would make on that store. */
export interface Staked {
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
  unaided(id: string, ...stakes: Array<string>): Promise<void>;
}

/** Each implement session adds its own file, so every step has a change to push. */
export function changingAgent(w: World): void {
  let n = 0;
  w.results.implement = (c) =>
    implementResult(c, (repo) => writeFileSync(join(repo, `src/change-${++n}.js`), "module.exports = 1;\n"));
}

export async function inMemory(files: Record<string, string>, scheduler?: Dict): Promise<Staked> {
  const w = await world("implement", { plan: PLAN_OK });
  const dir = withStakes(files, scheduler);
  w.ctx.cfg = config.load(dir);
  changingAgent(w);
  return {
    w,
    dir,
    newRun: async (id, ticket = w.run.ticket) => w.mem.addRun({ id, ticket, state: "implement", plan: PLAN_OK }),
    fixAttempt: async (id) => {
      const r = w.mem.runs.get(id)!;
      Object.assign(r, {
        state_seq: r.state_seq + 1,
        fix_attempts: r.fix_attempts + 1,
        feedback: { source: "implement", reason: "again" },
      });
    },
    step: async (id, tryNo = 1) => {
      const r = w.mem.runs.get(id)!;
      return w.mem.addStep(r, { id: `${id}-s${r.state_seq}-t${tryNo}`, role: roleFor(w.ctx.cfg, r.state), try: tryNo });
    },
    fixAttemptAfterCi: async (id) => {
      await w.ctx.db.move(id, "implement", "fix attempt 1: CI failed", 2, {
        fix_attempts: 1,
        feedback: { source: "ci", checks: [] },
      });
    },
    unaided: async (id, ...stakes) => {
      w.mem.stakesAttached.add(id);
      for (const name of stakes) {
        const { rule, check } = w.ctx.cfg.stakes.get(name)!;
        w.mem.attachments.push({
          run_id: id,
          stake: name,
          kind: "unaided",
          rule,
          stake_check: check,
          grade: null,
          violation_count: null,
          cited_lines: null,
          reason: null,
          attached_at: new Date(w.clock.now()),
        });
      }
    },
  };
}

const postgres = usePostgres("stakes.test.ts");
export const dbTest: typeof test.skip = postgres.dbTest;
export const freshDb = postgres.freshDb;

/** The same moves on a real database, through the calls the engine makes. */
export function onPostgres(w: World, db: PgDb, dir: string): Staked {
  w.ctx.db = db;
  // The push broker reads runs through the db it was built with, so it moves to the database too.
  w.ctx.pushBroker = createPushBroker({
    db,
    cfg: w.ctx.cfg,
    githubToken: w.ctx.githubToken,
    dataDir: w.ctx.dataDir,
    gitRemote: w.ctx.gitRemote,
  });
  const newRun = async (id: string, ticket = w.run.ticket) => {
    await db.createRun(id, w.run.factory, ticket, "v", w.run.automation!);
    await db.move(id, "implement", "plan ready", 1, { plan: PLAN_OK });
    return (await db.getRun(id))!;
  };
  return {
    w,
    dir,
    newRun,
    fixAttempt: async (id) => {
      const r = (await db.getRun(id))!;
      await db.move(id, "implement", "fix", r.fix_attempts + 2, {
        fix_attempts: r.fix_attempts + 1,
        feedback: { source: "implement", reason: "again" },
      });
    },
    step: async (id, tryNo = 1) => {
      const r = (await db.getRun(id))!;
      return (await db.createStep(r, roleFor(w.ctx.cfg, r.state), "m", tryNo, "claude"))!;
    },
    fixAttemptAfterCi: async (id) => {
      await db.move(id, "implement", "fix attempt 1: CI failed", 2, {
        fix_attempts: 1,
        feedback: { source: "ci", checks: [] },
      });
    },
    unaided: async (id, ...stakes) => {
      const at = new Date(w.clock.now());
      await db.q("UPDATE runs SET stakes_attached_at = $2 WHERE id = $1", id, at);
      for (const name of stakes) {
        const { rule, check } = w.ctx.cfg.stakes.get(name)!;
        await db.q(
          "INSERT INTO stake_attachments (run_id, stake, kind, rule, stake_check, attached_at) VALUES ($1, $2, 'unaided', $3, $4, $5)",
          id,
          name,
          rule,
          JSON.stringify(check),
          at,
        );
      }
    },
  };
}

export async function inPostgres(files: Record<string, string>, scheduler?: Dict): Promise<Staked & { url: string }> {
  const w = await world("implement", { plan: PLAN_OK });
  const dir = withStakes(files, scheduler);
  w.ctx.cfg = config.load(dir);
  changingAgent(w);
  const { db, url } = await freshDb();
  const s = onPostgres(w, db, dir);
  w.run = await s.newRun("run-1");
  return { ...s, url };
}

/** Run one IMPLEMENT step of the run; returns the prompt its agent received. */
export async function implement(s: Staked, id: string, tryNo = 1): Promise<string> {
  const before = s.w.agentCalls.length;
  const step = await s.step(id, tryNo);
  await s.w.ctx.db.claimStep(step.id);
  await doImplement(s.w.ctx, (await s.w.ctx.db.getRun(id))!, step);
  return s.w.agentCalls[before]!.command;
}

export const attachmentsOf = async (s: Staked, id: string) =>
  (await build((await s.w.ctx.db.getRun(id))!, s.w.ctx.db)).attachments as Array<Dict>;
export const enforced = (id: string, ...stakes: Array<string>) =>
  stakes.map((stake) => ({ run_id: id, stake, kind: "enforced" }));

/** Replace the definition's stake files, as a maintainer's edit and a config reload do. */
export function editStakes(s: Staked, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) write(join(s.dir, "stakes", name), text);
  s.w.ctx.cfg = config.load(s.dir);
}

/** Delete a stake file and reload the definition, as a maintainer throwing out a stake does. */
export function deleteStake(s: Staked, file: string): void {
  rmSync(join(s.dir, "stakes", file));
  s.w.ctx.cfg = config.load(s.dir);
}

/** Rename a stake file (optionally updating its contents) and reload the definition. */
export function renameStake(s: Staked, from: string, to: string, text?: string): void {
  const dest = join(s.dir, "stakes", to);
  renameSync(join(s.dir, "stakes", from), dest);
  if (text !== undefined) write(dest, text);
  s.w.ctx.cfg = config.load(s.dir);
}

export const STORES: Array<
  [string, typeof test.skip, (files: Record<string, string>, scheduler?: Dict) => Promise<Staked>]
> = [
  ["in memory", test, inMemory],
  ["Postgres", dbTest, inPostgres],
];

/** Run the run's IMPLEMENT through the step executor, as the engine does; returns the prompt its agent received. */
export async function implemented(s: Staked, id: string): Promise<string> {
  const before = s.w.agentCalls.length;
  const step = await s.step(id);
  await s.w.ctx.db.claimStep(step.id); // the engine claims a step before it executes it
  await execute(s.w.ctx, step.id);
  expect((await s.w.ctx.db.getStep(step.id))!.status).toBe("succeeded");
  return s.w.agentCalls[before]!.command;
}

/** Move the run to GRADE and run one GRADE step. */
export async function grade(s: Staked, id: string): Promise<Dict> {
  await s.w.ctx.db.move(id, "GRADE", "verifier passed");
  const step = await s.step(id);
  await s.w.ctx.db.claimStep(step.id);
  return doGrade(s.w.ctx, (await s.w.ctx.db.getRun(id))!, step);
}

export const good = (stake: string, over: Dict = {}): Dict => ({
  stake,
  grade: "good",
  violation_count: 0,
  cited_lines: [],
  reason: "The change follows the rule.",
  ...over,
});
export const graderSays =
  (...grades: Array<Dict>) =>
  (): Dict => ({ skill: "grade", grades });

/** Two unaided attachments, graded: `docs` lapsed and `no-any` passed. The run is in GRADE. */
export async function gradedWithLapse(start: (files: Record<string, string>) => Promise<Staked>): Promise<Staked> {
  const s = await start({
    "no-any.md": NEW_STAKE,
    "docs.md": `---\ncheck: Every function has a doc comment.\nsuspended: false\n---\nDocument functions.\n`,
  });
  await s.unaided("run-1", "docs", "no-any");
  await implemented(s, "run-1");
  s.w.results.grade = graderSays(
    good("docs", {
      grade: "again",
      violation_count: 2,
      cited_lines: [{ path: "src/change-1.js", line: 1 }],
      reason: `The new function has no doc comment ${GH_TOKEN}.`,
    }),
    good("no-any", { reason: "No new any appears." }),
  );
  await grade(s, "run-1");
  return s;
}

/** Open the PR for the run's head; returns its body. */
export async function openPr(s: Staked, id = "run-1"): Promise<string> {
  const { db } = s.w.ctx;
  const head = (await db.getRun(id))!.head_sha!;
  await db.updateRun(id, {
    verdict: { verdict: "pass", commit_sha: head, model: "m", tamper_check: "clean", summary: "ok", checks: [] },
  });
  await db.move(id, "OPEN_PR", "graded");
  await doOpenPr(s.w.ctx, (await db.getRun(id))!, await s.step(id));
  const pr = (await db.getRun(id))!.pr!;
  return s.w.gh.pulls.find((p) => p.number === pr.number)!.body;
}

export const MINUTE_MS = 60_000;

/** Enter IMPLEMENT on the run (creating it if it is not run-1): its attachment kinds and whether RULE is in its prompt. */
export async function nextRun(s: Staked, id: string): Promise<{ kinds: Array<string>; ruleInPrompt: boolean }> {
  if (id !== "run-1") await s.newRun(id);
  const prompt = await implemented(s, id);
  return { kinds: (await attachmentsOf(s, id)).map((a) => a.kind), ruleInPrompt: prompt.includes(RULE) };
}

/** Take the stake enforced and finish OPEN_PR; returns the clock time when OPEN_PR finished. */
export async function memorized(s: Staked, id: string): Promise<number> {
  expect(await nextRun(s, id)).toEqual({ kinds: ["enforced"], ruleInPrompt: true });
  await openPr(s, id);
  return s.w.clock.now();
}

/** Graduate a single stake through its configured learning steps; returns when the graduating OPEN_PR finished. */
export async function graduate(s: Staked): Promise<number> {
  const steps = s.w.ctx.cfg.scheduler.learning_steps_minutes;
  let at = await memorized(s, "run-1");
  for (let i = 1; i < steps.length; i++) {
    s.w.clock.t = at + steps[i]! * MINUTE_MS;
    at = await memorized(s, `learn-${i}`);
  }
  return at;
}

/** Take the stake unaided, grade it, and finish OPEN_PR; returns the clock time when OPEN_PR finished. */
export async function recalled(
  s: Staked,
  id: string,
  answer: "again" | "hard" | "good" | "easy",
  stake = "no-any",
): Promise<number> {
  expect(await nextRun(s, id)).toEqual({ kinds: ["unaided"], ruleInPrompt: false });
  const graded =
    answer === "again"
      ? good(stake, {
          grade: "again",
          violation_count: 1,
          cited_lines: [{ path: "src/change-1.js", line: 1 }],
          reason: "The change broke the rule.",
        })
      : good(stake, { grade: answer });
  s.w.results.grade = graderSays(graded);
  await grade(s, id);
  await openPr(s, id);
  return s.w.clock.now();
}

/** Assert the stake stays in its gap until `fromMs + days`, then comes back unaided and finishes OPEN_PR with `answer`. */
export async function dueAfter(
  s: Staked,
  fromMs: number,
  days: number,
  id: string,
  answer: "again" | "hard" | "good" | "easy",
): Promise<number> {
  s.w.clock.t = fromMs + days * DAY_MS - 1;
  expect(await nextRun(s, `${id}-early`)).toEqual({ kinds: [], ruleInPrompt: false });
  s.w.clock.t = fromMs + days * DAY_MS;
  return recalled(s, id, answer);
}

/** Graduate a single stake and lapse it `count` times, relearning between lapses; returns when the last lapse finished OPEN_PR. */
export async function lapseTimes(
  s: Staked,
  count: number,
  gapDays = s.w.ctx.cfg.scheduler.graduating_interval_days,
  prefix = "l",
): Promise<number> {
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

export const TEST_SESSION_SECRET = "stakes-test-session-secret-0123456789abcdef";
export const DASHBOARD_STATIC = (() => {
  const dir = tmpPath();
  write(join(dir, "_shell.html"), "<!doctype html><title>shell</title>");
  return dir;
})();

async function signedSessionCookie(): Promise<string> {
  const app = new Hono();
  app.get("/", async (c) => {
    const payload = Buffer.from(
      JSON.stringify({
        login: "ada",
        name: "Ada",
        avatarUrl: "https://example.test/ada.png",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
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
}

export const sessionCookie = await signedSessionCookie();

export const refuse = async (): Promise<never> => {
  throw new Error("no operator actions in these tests");
};

/** Query the dashboard HTTP API for the factory's active stakes and deleted-stake grade history. */
export async function stakesApi(s: Staked): Promise<StakeList> {
  const cookie = sessionCookie;
  const app = createDashboardApp(
    {
      factories: [
        { name: s.w.run.factory, redactor: s.w.ctx.redactor, definition: s.w.ctx.cfg, definitionFiles: new Map() },
      ],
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
    {
      db: s.w.ctx.db,
      actions: {
        createOperatorRun: refuse,
        sendFollowUp: refuse,
        decideFollowUp: refuse,
        answerRun: refuse,
        approveRun: refuse,
        declineRun: refuse,
        requestChangesRun: refuse,
        routeRun: refuse,
        replyRun: refuse,
        retryRun: refuse,
        stopRun: refuse,
        continueRun: refuse,
        cancelRun: refuse,
        restartRun: refuse,
        rewindRun: refuse,
        rerunRun: refuse,
      },
    },
  );
  const res = await app.request(`/api/dashboard/factories/${s.w.run.factory}/stakes`, { headers: { Cookie: cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as StakeList;
}

/** One active stake as reported by GET /api/dashboard/factories/:factory/stakes. */
export async function stakeOf(s: Staked, name = "no-any"): Promise<ApiStakeSummary> {
  const found = (await stakesApi(s)).stakes.find((x) => x.name === name);
  if (!found) throw new Error(`no summary for stake ${name}`);
  return found;
}
