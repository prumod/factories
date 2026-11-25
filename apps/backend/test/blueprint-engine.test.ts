/**
 * The blueprint interpreter, as an operator sees it: the real engine, the real step handlers, real Postgres and a real
 * git remote on disk. Only the outside services are fakes: GitHub, OpenSandbox and Claude Code.
 *
 * What these tests prove (issue #151): a run walks a v1alpha2 blueprint through flat and nested Stages on the routes its
 * Workers choose; each Stage gets its own fresh sandbox; the core puts the run context around the Stage's Markdown; no
 * route a Worker chooses gets past the hard guardrails; and unaided Stake attachments are graded by the core.
 * Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";

import { GitHubIntake } from "../src/adapters/github.js";
import { NullNotifier } from "../src/adapters/notify.js";
import { load, type Config } from "../src/config.js";
import type { Clock, EngineCtx, StepCtx } from "../src/ctx.js";
import { PgDb, type Run } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { issueBranch } from "../src/gitops.js";
import { createPushBroker } from "../src/push-broker.js";
import { Redactor } from "../src/redact.js";
import { execute } from "../src/steps.js";
import { AUTHOR, cannedAgent, FakeGitHub, LocalSandboxes, makeRemote, remoteSha, sh, tmp, writeIn, type AgentCall } from "./fakes.js";
import { variant, stageOf, nested } from "./engine-definition.js";
import { write, REDACTION } from "./helpers.js";
import { GH_TOKEN, usePostgres, type Dict } from "./step-harness.js";

vi.setConfig({ testTimeout: 30_000 });

const { dbTest, freshDb } = usePostgres("blueprint-engine.test.ts");

const ISSUE = 7;
const TITLE = "Add subtraction";

// ---- the Workers' answers, as Claude Code would leave them in the sandbox ----

const TRIAGE = { skill: "triage", decision: "accept", summary: "clear", route: "plan", deliverable: "A subtract function", verification: "unit test" };
const PLAN = { skill: "plan", summary: "Add subtract", steps: ["write it", "test it"], files: ["src/sub.js"], tests: ["test/index.test.js"], risk: "low", route: "implement" };

function implementOk(call: AgentCall): Dict {
  writeFileSync(join(call.root, "workspace/repo/src/sub.js"), "module.exports = (a, b) => a - b;\n");
  return { skill: "implement", status: "done", summary: "added subtract", commit_message: "Add subtract", notes: "", route: "verify" };
}

function verdict(call: AgentCall, over: Dict = {}): Dict {
  const head = JSON.parse(readFileSync(join(call.root, "workspace/.factory/verify-context.json"), "utf-8")).head_sha;
  return {
    skill: "verify",
    verdict: "pass",
    tamper_check: "clean",
    commit_sha: head,
    summary: "looks right",
    checks: [{ name: "unit tests", result: "pass", detail: "1 passed" }],
    evidence: [],
    route: "done",
    ...over,
  };
}

// ---- the outside world ----

class FakeClock implements Clock {
  t = 1_000_000;
  now(): number {
    return this.t;
  }
  async sleep(ms: number): Promise<void> {
    this.t += ms;
  }
}

interface Outside {
  cfg: Config;
  gh: FakeGitHub;
  sb: LocalSandboxes;
  remote: string;
  base: string;
  dataDir: string;
  agentCalls: AgentCall[];
  /** The canned result per step kind; a test replaces one to change what its Worker answers. */
  results: Record<string, (call: AgentCall) => Dict>;
  intake: GitHubIntake;
  clock: FakeClock;
}

function outside(dir: string): Outside {
  const cfg = load(dir);
  cfg.raw.test_command = "sh run-tests.sh";
  const { remote, base } = makeRemote();
  const trig = cfg.issueTriggers()[0]!;
  const login = trig.filter.assignees[0]!;
  const label = trig.filter.labels[0]!;
  const gh = new FakeGitHub(cfg.targetRepo);
  gh.issue(ISSUE, {
    title: TITLE,
    labels: [label, "other"],
    assignees: [login],
    events: [
      { event: "labeled", label: { name: label } },
      { event: "assigned", assignee: { login }, actor: { type: "User", login: "alice" } },
    ],
  });
  const agentCalls: AgentCall[] = [];
  const results: Outside["results"] = {
    triage: () => TRIAGE,
    plan: () => PLAN,
    implement: implementOk,
    verify: (call) => verdict(call),
    grade: (call) => grade(call),
  };
  const agent = cannedAgent(results, `token ${GH_TOKEN}`);
  const sb = new LocalSandboxes((call) => {
    agentCalls.push(call);
    return agent(call);
  });
  return {
    cfg,
    gh,
    sb,
    remote,
    base,
    dataDir: tmp("factory-data-"),
    agentCalls,
    results,
    intake: new GitHubIntake(gh, cfg.targetRepo, [[trig.name, trig.filter.assignees, trig.filter.labels]]),
    clock: new FakeClock(),
  };
}

/** The grader's answer: Good for every unaided attachment it is given. */
function grade(call: AgentCall): Dict {
  const context = JSON.parse(readFileSync(join(call.root, "workspace/.factory/grade-context.json"), "utf-8"));
  return {
    skill: "grade",
    grades: context.attachments.map((a: Dict) => ({ stake: a.stake, grade: "good", violation_count: 0, cited_lines: [], reason: "kept the rule" })),
  };
}

function factory(db: PgDb, o: Outside): Engine<StepCtx> {
  const githubToken = async () => GH_TOKEN;
  const ctx: EngineCtx<StepCtx> = {
    cfg: o.cfg,
    db,
    intake: o.intake,
    notifier: new NullNotifier(),
    redactor: new Redactor(REDACTION),
    sandboxes: o.sb,
    pushBroker: createPushBroker({ db, cfg: o.cfg, githubToken, dataDir: o.dataDir, gitRemote: () => o.remote }),
    gh: o.gh,
    githubToken,
    dataDir: o.dataDir,
    gitRemote: () => o.remote,
    clock: o.clock,
    execute,
  };
  return new Engine<StepCtx>(ctx);
}

async function cycle(eng: Engine<StepCtx>): Promise<void> {
  eng.lastIntake = 0;
  await eng.tick();
  await Promise.all([...eng.inflight]);
}

const ENDED = ["ESCALATED", "REJECTED", "CANCELLED"];

/** Tick until the run ends: finished with its PR, escalated, rejected or cancelled. */
async function runToEnd(eng: Engine<StepCtx>, db: PgDb, o: Outside, max = 40): Promise<Run> {
  const ref = `${o.gh.repo}#${ISSUE}`;
  for (let i = 0; i < max; i++) {
    const run = await db.runForIssue(ref);
    if (run && (ENDED.includes(run.state) || (run.state === "OPEN_PR" && run.pr?.done))) return run;
    await cycle(eng);
  }
  const run = await db.runForIssue(ref);
  throw new Error(`run for ${ref} did not end; it is in ${run?.state} (${JSON.stringify((await db.states(run!.id)).map((s) => s.state))})`);
}

async function history(db: PgDb, run: Run): Promise<string[]> {
  return (await db.states(run.id)).map((s) => s.state);
}

async function stepStates(db: PgDb, run: Run): Promise<string[]> {
  return (await db.stepsForRun(run.id)).map((s) => s.state);
}

/** Start a world on `dir`, run it to its end and hand back everything a test looks at. */
async function play(dir: string, setup: (o: Outside) => void = () => undefined) {
  const o = outside(dir);
  setup(o);
  const { db } = await freshDb();
  const eng = factory(db, o);
  const run = await runToEnd(eng, db, o);
  return { o, db, eng, run };
}

const lastReason = async (db: PgDb, run: Run): Promise<string> => (await db.states(run.id)).at(-1)!.reason ?? "";

// ---- routing through flat and nested Stages ----

/** In the nested blueprint the Workers name the dot-path Stages their routes lead to. */
function routeNested(o: Outside): void {
  o.results.plan = () => ({ ...PLAN, route: "work.implement" });
  o.results.implement = (call) => ({ ...implementOk(call), route: "work.verify" });
}

describe("a run walks the blueprint", () => {
  dbTest("through flat Stages on the routes its Workers choose, recording each Stage's ID, and opens one PR that nobody merges", async () => {
    const { o, db, run } = await play(variant());
    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "implement", "verify", "OPEN_PR"]);
    expect(await stepStates(db, run)).toEqual(["triage", "plan", "implement", "verify", "OPEN_PR"]);
    expect(run.pr).toMatchObject({ done: true });
    expect(o.gh.pulls).toHaveLength(1);
    // The factory opens the PR and leaves the merge to a person.
    expect(o.gh.calls.filter((c) => /merge/.test(c))).toEqual([]);
    expect(o.gh.pulls[0]!.merged_at).toBeNull();
    expect(remoteSha(o.remote, `refs/heads/${issueBranch(ISSUE, TITLE)}`)).toBe(run.head_sha);
  });

  dbTest("through nested Stages, which a run records by their dot-path IDs", async () => {
    const { db, run } = await play(variant(nested), routeNested);
    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "work.implement", "work.verify", "OPEN_PR"]);
    expect(await stepStates(db, run)).toEqual(["triage", "plan", "work.implement", "work.verify", "OPEN_PR"]);
  });

  dbTest("back into a nested Stage when the verifier sends the change back", async () => {
    let n = 0;
    const { db, run } = await play(variant(nested), (o) => {
      routeNested(o);
      let rounds = 0;
      // The second attempt changes the file again: an attempt that changes nothing fails before the verifier sees it.
      o.results.implement = (call) => {
        const result = implementOk(call);
        writeFileSync(join(call.root, "workspace/repo/src/sub.js"), `module.exports = (a, b) => a - b;\n// attempt ${++rounds}\n`);
        return { ...result, route: "work.verify" };
      };
      o.results.verify = (call) => (++n === 1 ? verdict(call, { verdict: "fail", summary: "off by one", route: "work.implement" }) : verdict(call));
    });
    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "work.implement", "work.verify", "work.implement", "work.verify", "OPEN_PR"]);
    expect(run.fix_attempts).toBe(1);
  });

  dbTest("to a terminal outcome the Worker chose: an escalation from the verifier ends the run without a PR", async () => {
    const { o, db, run } = await play(variant(), (o) => {
      o.results.verify = (call) => verdict(call, { route: "escalated", summary: "cannot be fixed" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(o.gh.pulls).toEqual([]);
    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "implement", "verify", "ESCALATED"]);
  });

  dbTest("to a terminal outcome the Worker chose, even with a failed verdict: no further implement round", async () => {
    const { o, db, run } = await play(variant(), (o) => {
      o.results.verify = (call) => verdict(call, { verdict: "fail", route: "escalated", summary: "cannot be fixed" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(run.fix_attempts).toBe(0);
    expect(o.gh.pulls).toEqual([]);
    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "implement", "verify", "ESCALATED"]);
  });

  dbTest("a plan that needs approval but routes to a terminal outcome ends the run there instead of parking it", async () => {
    const dir = variant((f) => {
      f.plan_approval = { required_for_risk: ["high"] };
      stageOf(f, "plan").routes.push({ to: "escalated", when: "the plan cannot be carried out" });
    });
    const { db, run } = await play(dir, (o) => {
      o.results.plan = () => ({ ...PLAN, risk: "high", route: "escalated" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "ESCALATED"]);
  });

  dbTest("a triage that rejects the issue ends the run REJECTED and names the reason on the issue", async () => {
    const { o, run } = await play(variant(), (o) => {
      o.results.triage = () => ({ skill: "triage", decision: "reject", summary: "spam", reason: "not a change request", route: "rejected" });
    });
    expect(run.state).toBe("REJECTED");
    expect(o.gh.comments.some((c) => c.body.includes("not a change request"))).toBe(true);
  });

  dbTest("a route the Stage does not declare chooses nothing: the run escalates instead of guessing", async () => {
    const { o, db, run } = await play(variant(), (o) => {
      o.results.triage = () => ({ ...TRIAGE, route: "implement" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(await lastReason(db, run)).toMatch(/route .*implement/);
    expect(o.agentCalls.map((c) => c.skill)).toEqual(["triage"]);
  });

  dbTest("a Stage with one route needs no choice from its Worker", async () => {
    const { db, run } = await play(variant(), (o) => {
      o.results.implement = (call) => {
        const { route: _route, ...rest } = implementOk(call);
        return rest;
      };
    });
    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "implement", "verify", "OPEN_PR"]);
  });

  dbTest("a gate Stage fails closed: gates arrive with #153, so a route into one escalates and names it", async () => {
    const { o, db, run } = await play(variant(), (o) => {
      o.results.plan = () => ({ ...PLAN, route: "approve-plan" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(await lastReason(db, run)).toMatch(/gate.*#153|#153.*gate/);
    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "ESCALATED"]);
    expect(o.agentCalls.map((c) => c.skill)).toEqual(["triage", "plan"]);
  });
});

// ---- fresh sandboxes ----

describe("each Stage runs in its own fresh sandbox", () => {
  dbTest("one sandbox per Stage, each deleted when its Stage ends, and nothing a Stage leaves behind reaches the next", async () => {
    const { o, db, run } = await play(variant(), (o) => {
      o.results.implement = (call) => {
        writeIn(call.root, "workspace/leftover.txt", "outside the commit");
        return implementOk(call);
      };
    });
    const steps = await db.stepsForRun(run.id);
    const withSandbox = steps.filter((s) => s.sandbox_id !== null);
    expect(withSandbox.map((s) => s.state)).toEqual(["triage", "plan", "implement", "verify"]);
    expect(new Set(withSandbox.map((s) => s.sandbox_id)).size).toBe(4);
    expect(o.sb.created.map((c) => c.metadata["factory-step"])).toEqual(withSandbox.map((s) => s.id));
    expect(o.sb.deleted.sort()).toEqual(withSandbox.map((s) => s.sandbox_id!).sort());
    const [implementBox, verifyBox] = [withSandbox[2]!.sandbox_id!, withSandbox[3]!.sandbox_id!];
    expect(existsSync(join(o.sb.roots.get(implementBox)!, "workspace/leftover.txt"))).toBe(true);
    expect(existsSync(join(o.sb.roots.get(verifyBox)!, "workspace/leftover.txt"))).toBe(false);
  });

  dbTest("goal-rounds of one Stage reuse its sandbox", async () => {
    const { o, db, run } = await play(variant(), (o) => {
      o.results.triage = () => ({ ...TRIAGE, verification: { run: "test -f round2" } });
      o.results.implement = (call) => {
        const second = o.agentCalls.filter((c) => c.skill === "implement").length === 2;
        const result = implementOk(call);
        if (second) writeFileSync(join(call.root, "workspace/repo/round2"), "");
        return result;
      };
    });
    const implementCalls = o.agentCalls.filter((c) => c.skill === "implement");
    expect(implementCalls).toHaveLength(2);
    expect(implementCalls[1]!.sandbox).toBe(implementCalls[0]!.sandbox);
    expect(implementCalls[1]!.command).toContain("--continue");
    const implementSteps = (await db.stepsForRun(run.id)).filter((s) => s.state === "implement");
    expect(implementSteps).toHaveLength(1);
    expect(o.sb.created.filter((c) => c.metadata["factory-step"] === implementSteps[0]!.id)).toHaveLength(1);
  });

  dbTest("a Stage gets the repo-wide, the Worker's own and the Stage's referenced Skills", async () => {
    const { o, db, run } = await play(variant());
    const steps = await db.stepsForRun(run.id);
    const implementIdx = steps.filter((s) => s.sandbox_id !== null).findIndex((s) => s.state === "implement");
    const skills = (files: string[]) => files.filter((f) => f.includes(".claude/skills/") && f.endsWith("SKILL.md")).map((f) => f.split("/").at(-2)).sort();
    expect(skills(o.sb.extracted[implementIdx]!)).toEqual(["implement", "local-check", "plan", "triage", "verify"]);
    // The foreman's sandbox does not get the implementer's own Skill.
    expect(skills(o.sb.extracted[0]!)).toEqual(["implement", "plan", "triage", "verify"]);
  });
});

// ---- the context the core puts around a Stage's instructions ----

describe("the core wraps each Stage's Markdown in the run's context", () => {
  /** The prompt a Worker received: the command carries it, shell-quoted. */
  const promptOf = (call: AgentCall): string => call.command;

  dbTest("the Worker's prompt, the Stage's instructions, the protected paths, the test command and the outgoing routes", async () => {
    const { o } = await play(variant());
    const implement = promptOf(o.agentCalls.find((c) => c.skill === "implement")!);
    expect(implement).toContain("# Implementer");
    expect(implement).toContain("Write the change and its tests.");
    expect(implement).toContain(".github/workflows/**");
    expect(implement).toContain("sh run-tests.sh");
    expect(implement).toContain("verify");
    expect(implement).toContain("the change is committed");
    const verify = promptOf(o.agentCalls.find((c) => c.skill === "verify")!);
    expect(verify).toContain("Run the tests and review the diff.");
    for (const text of ["every check passes", "a check failed and a fix is needed", "the failure cannot be fixed"]) expect(verify).toContain(text);
  });

  dbTest("fix-attempt feedback reaches the next attempt, and the failing command's output reaches the next goal-round", async () => {
    let n = 0;
    const { o } = await play(variant(), (o) => {
      o.results.triage = () => ({ ...TRIAGE, verification: { run: "echo still-failing-output; test -f round2" } });
      o.results.implement = (call) => {
        const result = implementOk(call);
        const calls = o.agentCalls.filter((c) => c.skill === "implement").length;
        if (calls >= 2) writeFileSync(join(call.root, "workspace/repo/round2"), "");
        return result;
      };
      o.results.verify = (call) => (++n === 1 ? verdict(call, { verdict: "fail", summary: "no", checks: [{ name: "unit tests", result: "fail", detail: "subtract is wrong for negatives" }], route: "implement" }) : verdict(call));
    });
    const implementCalls = o.agentCalls.filter((c) => c.skill === "implement");
    expect(promptOf(implementCalls[1]!)).toContain("still-failing-output");
    expect(implementCalls.some((c) => promptOf(c).includes("subtract is wrong for negatives"))).toBe(true);
  });

  dbTest("the rules of enforced Stakes", async () => {
    const dir = variant((_f, d) => {
      mkdirSync(join(d, "stakes"));
      write(join(d, "stakes/no-any.md"), "---\ncheck: No new any.\nsuspended: false\n---\nNever use the any type in new code.\n");
    });
    const { o } = await play(dir);
    expect(promptOf(o.agentCalls.find((c) => c.skill === "implement")!)).toContain("Never use the any type in new code.");
    // The reviewer does not see the rules the coder was held to.
    expect(promptOf(o.agentCalls.find((c) => c.skill === "verify")!)).not.toContain("Never use the any type in new code.");
  });
});

// ---- hard guardrails ----

describe("no route a Worker chooses gets past the hard guardrails", () => {
  dbTest("a change to a protected path is refused before it is pushed, and goes back as feedback", async () => {
    let n = 0;
    const { o, db, run } = await play(variant(), (o) => {
      o.results.implement = (call) => {
        if (++n === 1) writeFileSync(join(call.root, "workspace/repo/.github/workflows/ci.yml"), "on: [push, pull_request]\n");
        return implementOk(call);
      };
    });
    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "implement", "implement", "verify", "OPEN_PR"]);
    expect(run.fix_attempts).toBe(1);
    expect(JSON.stringify(run.feedback)).toContain(".github/workflows/ci.yml");
    expect(await read2(o, run, ".github/workflows/ci.yml")).toBe("on: push\n");
  });

  dbTest("a head that holds a protected-path commit made after the implement push fails verification and opens no PR", async () => {
    const o = outside(variant());
    const { db } = await freshDb();
    const eng = factory(db, o);
    const ref = `${o.gh.repo}#${ISSUE}`;
    let run = (await db.runForIssue(ref))!;
    // Tick until the implement stage has pushed its change and the run waits for verification.
    for (let i = 0; i < 40 && !(run?.state === "verify" && run.head_sha); i++) {
      await cycle(eng);
      run = (await db.runForIssue(ref))!;
    }
    expect(run.state).toBe("verify");
    // An external commit lands on the run branch after the push: only verification can still catch it.
    const clone = tmp("factory-external-");
    sh(clone, `git clone --quiet ${o.remote} work && cd work && git checkout --quiet ${run.head_sha} && printf 'on: [push, pull_request]\\n' > .github/workflows/ci.yml && git add -A && git commit --quiet -m external && git push --quiet origin HEAD:refs/heads/${issueBranch(ISSUE, TITLE)}`, AUTHOR);
    const external = sh(join(clone, "work"), "git rev-parse HEAD");
    await db.updateRun(run.id, { head_sha: external });
    const end = await runToEnd(eng, db, o);
    expect(end.state).toBe("ESCALATED");
    expect(o.gh.pulls).toEqual([]);
    const first = end.verdict_history![0]!;
    expect(first.verdict).toBe("fail");
    expect(JSON.stringify(first.checks)).toContain(".github/workflows/ci.yml");
    expect(first.summary).toContain(".github/workflows/ci.yml");
  });

  dbTest("a verifier that keeps failing the change cannot loop past max_fix_attempts: the run escalates", async () => {
    const { o, db, run } = await play(variant(), (o) => {
      o.results.verify = (call) => verdict(call, { verdict: "fail", summary: "still wrong", route: "implement" });
    });
    const limit = o.cfg.limit("max_fix_attempts");
    expect(run.state).toBe("ESCALATED");
    expect(run.fix_attempts).toBe(limit);
    expect((await history(db, run)).filter((s) => s === "implement")).toHaveLength(limit + 1);
    expect(await lastReason(db, run)).toContain(`${limit} fix attempts`);
    expect(o.gh.pulls).toEqual([]);
  });

  dbTest("a verifier that routes to done while the factory's own tamper finding stands does not open a PR", async () => {
    const { o, run } = await play(variant(), (o) => {
      o.results.implement = (call) => {
        const result = implementOk(call);
        writeIn(call.root, "workspace/repo/test/index.test.js", "test.skip('adds', () => {});\n");
        return result;
      };
      o.results.verify = (call) => verdict(call, { tamper_check: "clean", route: "done" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(o.gh.pulls).toEqual([]);
  });

  dbTest("a verifier whose own tamper check is suspicious cannot route to done", async () => {
    const { o, run } = await play(variant(), (o) => {
      o.results.verify = (call) => verdict(call, { tamper_check: "suspicious", tamper_reasons: ["edited the checker"], route: "done" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(o.gh.pulls).toEqual([]);
  });

  dbTest("a verdict for another commit is no evidence: it cannot route to done", async () => {
    const { o, run } = await play(variant(), (o) => {
      o.results.verify = (call) => verdict(call, { commit_sha: o.base, route: "done" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(o.gh.pulls).toEqual([]);
  });

  dbTest("a Worker that routes to done with a change that nobody verified escalates instead of opening a PR", async () => {
    const dir = variant((f) => {
      stageOf(f, "implement").routes.push({ to: "done", when: "there is nothing to check" });
    });
    const { o, db, run } = await play(dir, (o) => {
      o.results.implement = (call) => ({ ...implementOk(call), route: "done" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(await lastReason(db, run)).toMatch(/verif/);
    expect(o.gh.pulls).toEqual([]);
  });

  dbTest("a Worker that routes to done with no change at all escalates: there is nothing to deliver", async () => {
    const dir = variant((f) => {
      stageOf(f, "triage").routes.push({ to: "done", when: "nothing needs to change" });
    });
    const { o, run } = await play(dir, (o) => {
      o.results.triage = () => ({ ...TRIAGE, route: "done" });
    });
    expect(run.state).toBe("ESCALATED");
    expect(o.gh.pulls).toEqual([]);
  });
});

// ---- grading ----

describe("Grading of unaided Stake attachments is a core phase after verification", () => {
  const withStake = () =>
    variant((_f, d) => {
      mkdirSync(join(d, "stakes"));
      write(join(d, "stakes/no-any.md"), "---\ncheck: No new any.\nsuspended: false\n---\nNever use the any type in new code.\n");
    });

  /** The run takes the stake as an unaided attachment, as the schedule decides for a stake that is due for recall. */
  async function attachUnaided(db: PgDb, o: Outside): Promise<void> {
    const ref = `${o.gh.repo}#${ISSUE}`;
    const run = (await db.runForIssue(ref))!;
    const at = new Date();
    await db.q("UPDATE runs SET stakes_attached_at = $2 WHERE id = $1", run.id, at);
    await db.q("INSERT INTO stake_attachments (run_id, stake, kind, rule, stake_check, attached_at) VALUES ($1, 'no-any', 'unaided', $2, $3, $4)", run.id, "Never use the any type in new code.", JSON.stringify("No new any."), at);
  }

  dbTest("runs automatically between verification and the PR, outside the blueprint, and records the grades", async () => {
    const o = outside(withStake());
    const { db } = await freshDb();
    const eng = factory(db, o);
    await cycle(eng); // intake creates the run
    await attachUnaided(db, o);
    const run = await runToEnd(eng, db, o);
    expect(await history(db, run)).toEqual(["RECEIVED", "triage", "plan", "implement", "verify", "GRADE", "OPEN_PR"]);
    expect(o.cfg.blueprint!.stages.has("GRADE")).toBe(false);
    const attachments = await db.attachmentsForRun(run.id);
    expect(attachments).toMatchObject([{ stake: "no-any", kind: "unaided", grade: "good" }]);
    // The unaided rule is not in the coder's prompt: the coder is being recalled on it.
    expect(o.agentCalls.find((c) => c.skill === "implement")!.command).not.toContain("Never use the any type in new code.");
    // The grader is the definition's GRADER Worker, not a Stage's.
    const gradeStep = (await db.stepsForRun(run.id)).find((s) => s.state === "GRADE")!;
    expect(gradeStep.model).toBe("claude-opus-5-5");
    expect(o.gh.pulls).toHaveLength(1);
  });

  dbTest("does not run for a run with no unaided attachment", async () => {
    const { db, run } = await play(withStake());
    expect(await history(db, run)).not.toContain("GRADE");
    expect((await db.attachmentsForRun(run.id)).every((a) => a.kind === "enforced")).toBe(true);
  });

  dbTest("does not run for a change that failed verification, and so cannot lapse a stake for work that never shipped", async () => {
    const o = outside(withStake());
    o.results.verify = (call) => verdict(call, { verdict: "fail", summary: "no", route: "implement" });
    const { db } = await freshDb();
    const eng = factory(db, o);
    await cycle(eng);
    await attachUnaided(db, o);
    const run = await runToEnd(eng, db, o);
    expect(run.state).toBe("ESCALATED");
    expect(await history(db, run)).not.toContain("GRADE");
  });
});

/** The content of a file on the run's pushed branch. */
async function read2(o: Outside, run: Run, path: string): Promise<string> {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync("git", ["-C", o.remote, "show", `${run.head_sha}:${path}`], { encoding: "utf-8" });
  return r.stdout;
}

