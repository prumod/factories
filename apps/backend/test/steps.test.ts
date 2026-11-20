/**
 * The step handlers (src/steps.ts) with a real local git remote, a real Redactor and real
 * definition, and fakes for OpenSandbox (commands run in a local directory), Claude Code,
 * GitHub and SuperPlane. No Python test covers these paths.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { GitHubIntake } from "../src/adapters/github.js";
import { NullNotifier } from "../src/adapters/notify.js";
import * as claude from "../src/claude.js";
import { load, type Config } from "../src/config.js";
import type { Clock, StepCtx } from "../src/ctx.js";
import type { Run, Step } from "../src/db.js";
import { issueBranch } from "../src/gitops.js";
import { SANDBOX_HOME } from "../src/opensandbox.js";
import { Redactor } from "../src/redact.js";
import {
  AgentSandbox,
  buildTar,
  doImplement,
  doOpenPr,
  doPlan,
  doTriage,
  doVerify,
  execute,
  HANDLERS,
  prBody,
  StepFailure,
  Superseded,
  waitForChecks,
} from "../src/steps.js";
import {
  cannedAgent,
  FakeGitHub,
  FakeSuperPlane,
  LocalSandboxes,
  makeRemote,
  MemDb,
  remoteSha,
  sh,
  tmp,
  walkFiles,
  writeIn,
  type AgentCall,
} from "./fakes.js";

type Dict = Record<string, any>;

const GH_TOKEN = "ghp_" + "A1b2C3d4".repeat(5);
const OAUTH = "sk-ant-oat01-" + "Zz9".repeat(12);
const saved: Dict = {};

beforeAll(() => {
  for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) saved[k] = process.env[k];
  process.env.CLAUDE_CODE_OAUTH_TOKEN = OAUTH;
  process.env.ANTHROPIC_API_KEY = "must-never-reach-a-sandbox";
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

let CFG: Config;
beforeAll(() => {
  CFG = load();
});

function fakeClock(): Clock & { slept: number[]; t: number } {
  const c = {
    t: 1_000_000,
    slept: [] as number[],
    now: () => c.t,
    sleep: async (ms: number) => {
      c.slept.push(ms);
      c.t += ms;
    },
  };
  return c;
}

const TRIAGE_OK = { skill: "triage", decision: "accept", summary: "clear", deliverable: "A subtract function", verification: "unit test" };
const PLAN_OK = { skill: "plan", summary: "Add subtract", steps: ["write it", "test it"], files: ["src/index.js"], tests: ["test/index.test.js"], risk: "low" };

function verifyResult(call: AgentCall, over: Dict = {}): Dict {
  const ctxFile = JSON.parse(readFileSync(join(call.root, "workspace/.factory/verify-context.json"), "utf-8"));
  writeIn(call.root, "workspace/.factory/evidence/notes.txt", `checked with ${GH_TOKEN}\n`);
  writeIn(call.root, "workspace/.factory/evidence/shot.png", "\x89PNG raw " + GH_TOKEN);
  return {
    skill: "verify",
    verdict: "pass",
    tamper_check: "clean",
    commit_sha: ctxFile.head_sha,
    summary: "looks right",
    checks: [{ name: "unit | tests", result: "pass", detail: "1 | 1 passed" }],
    evidence: [
      { kind: "log", path: ".factory/evidence/notes.txt" },
      { kind: "screenshot", path: ".factory/evidence/shot.png" },
    ],
    ...over,
  };
}

function implementResult(call: AgentCall, edit: (repo: string) => void = (repo) => writeFileSync(join(repo, "src/sub.js"), "module.exports = (a, b) => a - b;\n")): Dict {
  edit(join(call.root, "workspace/repo"));
  return { skill: "implement", status: "done", summary: "added subtract", commit_message: "Add subtract", notes: "" };
}

interface World {
  ctx: StepCtx;
  mem: MemDb;
  gh: FakeGitHub;
  sb: LocalSandboxes;
  sp: FakeSuperPlane;
  clock: ReturnType<typeof fakeClock>;
  remote: string;
  base: string;
  run: Run;
  branch: string;
  agentCalls: AgentCall[];
  results: Record<string, (call: AgentCall) => Dict>;
}

async function world(state = "TRIAGE", runOver: Partial<Run> = {}): Promise<World> {
  const cfg = CFG;
  cfg.raw.test_command = "sh run-tests.sh";
  const { remote, base } = makeRemote();
  const repo = cfg.targetRepo;
  const trig = cfg.issueTriggers()[0]!;
  const gh = new FakeGitHub(repo);
  gh.issue(7, { title: "Add subtraction", labels: [trig.filter.labels[0], "other"] });
  const intake = new GitHubIntake(gh, repo, [[trig.name, trig.filter.assignees, trig.filter.labels]]);
  const mem = new MemDb();
  const ticket = await intake.get(`${repo}#7`);
  const run = mem.addRun({ id: "run-1", ticket, state, automation: trig.name, work_order_id: "wo-1", ...runOver });
  const agentCalls: AgentCall[] = [];
  const results: Record<string, (call: AgentCall) => Dict> = {
    triage: () => TRIAGE_OK,
    plan: () => PLAN_OK,
    implement: (c) => implementResult(c),
    verify: (c) => verifyResult(c),
  };
  const agent = cannedAgent(results, `token ${GH_TOKEN}`);
  const sb = new LocalSandboxes((call) => {
    agentCalls.push(call);
    return agent(call);
  });
  const sp = new FakeSuperPlane();
  const clock = fakeClock();
  const ctx: StepCtx = {
    cfg,
    db: mem.asDb(),
    intake,
    notifier: new NullNotifier(),
    redactor: new Redactor(),
    superplane: sp,
    sandboxes: sb,
    gh,
    githubToken: async () => GH_TOKEN,
    dataDir: tmp("factory-data-"),
    gitRemote: () => remote,
    clock,
  };
  return { ctx, mem, gh, sb, sp, clock, remote, base, run, branch: issueBranch(7, "Add subtraction"), agentCalls, results };
}

function stepFor(w: World, over: Partial<Step> = {}): Step {
  const run = w.mem.runs.get(w.run.id)!;
  return w.mem.addStep(run, over);
}

/** Move the run to a state, as the engine's transition would. */
function moveRun(w: World, state: string, fields: Partial<Run> = {}): Run {
  const r = w.mem.runs.get(w.run.id)!;
  Object.assign(r, { state, state_seq: r.state_seq + 1, ...fields });
  return structuredClone(r);
}

/** Every text file the sandboxes saw, and every command and env, must be free of the GitHub token. */
function expectNoGitHubToken(w: World): void {
  for (const c of w.sb.commands) {
    expect(c.command).not.toContain(GH_TOKEN);
    expect(JSON.stringify(c.opts.envs ?? {})).not.toContain(GH_TOKEN);
    expect(c.opts.envs ?? {}).not.toHaveProperty("FACTORY_GITHUB_TOKEN");
    expect(c.opts.envs ?? {}).not.toHaveProperty("ANTHROPIC_API_KEY");
  }
  for (const c of w.sb.created) expect(JSON.stringify(c)).not.toContain(GH_TOKEN);
  for (const root of w.sb.roots.values()) {
    for (const f of walkFiles(root)) {
      if (f.includes("/workspace/.factory/") && !f.endsWith(".json")) continue; // the fake agent's own output
      expect(readFileSync(f).includes(GH_TOKEN), f).toBe(false);
    }
  }
}

describe("TRIAGE", () => {
  let w: World;
  beforeEach(async () => {
    w = await world("TRIAGE");
  });

  test("runs the foreman in a fresh sandbox with the runner's spec and the base checkout, then deletes it", async () => {
    const step = stepFor(w, { role: "triage" });
    const out = await doTriage(w.ctx, w.run, step);
    expect(out).toEqual(TRIAGE_OK);

    const agent = CFG.agentForState("TRIAGE");
    const spec = CFG.runner(agent.runner);
    expect(w.sb.created).toEqual([
      {
        image: spec.image,
        env: {},
        uid: CFG.sandboxUser[0],
        gid: CFG.sandboxUser[1],
        home: SANDBOX_HOME,
        metadata: { factory: "1", "factory-run": "run-1", "factory-step": step.id },
        egressAllow: spec.egress,
        cpu: spec.cpu,
        memory: spec.memory,
        timeoutS: CFG.timeoutS("TRIAGE") + 600,
      },
    ]);
    // The egress allowlist is the core policy plus the runner's own hosts, nothing else.
    expect(spec.egress).toEqual([...new Set([...CFG.egressAllow, ...(CFG.runners.get(agent.runner)!.egress ?? [])])]);
    expect(w.sb.deleted).toEqual(["sb-1"]);
    expect(w.mem.steps.get(step.id)!.sandbox_id).toBe("sb-1");

    // Inputs: the ticket, the schemas, the skills and the repo at the base commit.
    const files = w.sb.extracted[0]!;
    expect(files).toContain("workspace/.factory/ticket.json");
    expect(files).toContain("workspace/schemas/triage.result.schema.json");
    expect(files).toContain("home/agent/.claude/skills/triage/SKILL.md");
    expect(files).toContain("workspace/repo/src/index.js");
    expect(files.some((f) => f.startsWith("workspace/repo/.git/"))).toBe(true);
  });

  test("Claude runs on the OAuth token only, with the agent's model, prompt and the automation instruction", async () => {
    const step = stepFor(w);
    await doTriage(w.ctx, w.run, step);
    const call = w.agentCalls[0]!;
    expect(call.envs).toEqual(claude.env(OAUTH));
    expect(call.command.startsWith("unset ANTHROPIC_API_KEY;")).toBe(true);
    expect(call.command).not.toContain("--bare");
    expect(call.command).toContain(`--model ${CFG.agentForState("TRIAGE").model}`);
    const instruction = CFG.issueTrigger(w.run.automation!).instruction;
    expect(CFG.emit("triage-prompt", w.run, { agent: CFG.agentForState("TRIAGE") })).toContain(instruction);
    expect(call.command).toContain(claude.shellQuote(claude.prompt(CFG.emit("triage-prompt", w.run, { agent: CFG.agentForState("TRIAGE") }), "triage")).slice(0, 200));
    expectNoGitHubToken(w);
  });

  test("the transcript is stored redacted; models used are recorded; the ticket is refreshed", async () => {
    const step = stepFor(w);
    w.gh.issues.get(7)!.body = "Updated body";
    await doTriage(w.ctx, w.run, step);
    const s = w.mem.steps.get(step.id)!;
    expect(s.transcripts).toEqual([join(w.ctx.dataDir!, "runs", "run-1", "transcripts", `${step.id}-triage.jsonl`)]);
    const text = readFileSync(s.transcripts![0]!, "utf-8");
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain(GH_TOKEN);
    expect(s.models_used).toEqual(["model-a", "model-b"]);
    expect(w.mem.runs.get("run-1")!.ticket.body).toBe("Updated body");
  });

  test("claude stderr is kept beside the transcript, redacted", async () => {
    const step = stepFor(w);
    const prev = w.sb.agent;
    w.sb.agent = (call) => {
      writeIn(call.root, "workspace/.factory/claude-stderr.txt", `warn ${OAUTH}\n`);
      return prev(call);
    };
    await doTriage(w.ctx, w.run, step);
    const paths = w.mem.steps.get(step.id)!.transcripts!;
    expect(paths[1]).toMatch(/-triage\.stderr\.txt$/);
    expect(readFileSync(paths[1]!, "utf-8")).toBe("warn [REDACTED]\n");
  });
});

describe("Claude result handling", () => {
  test("no result file: StepFailure with the final result event and the stderr tail", async () => {
    const w = await world();
    w.sb.agent = (call) => {
      writeIn(call.root, "workspace/.factory/transcript.jsonl", JSON.stringify({ type: "result", subtype: "error_max_turns", result: "ran out" }) + "\n");
      writeIn(call.root, "workspace/.factory/claude-stderr.txt", "boom\n");
      return 1;
    };
    await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow("triage: no result file (claude exit 1; error_max_turns ran out; stderr: boom\n)");
    expect(w.sb.deleted).toEqual(["sb-1"]); // the sandbox goes even when the step fails
  });

  test("a result that is not JSON or does not match its schema fails the step", async () => {
    const w = await world();
    w.sb.agent = (call) => writeIn(call.root, "workspace/.factory/result.json", "{nope");
    await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow(/^triage: result file is not JSON/);
    w.sb.agent = (call) => writeIn(call.root, "workspace/.factory/result.json", JSON.stringify({ skill: "triage", decision: "maybe", summary: "", extra: 1 }));
    const err = await doTriage(w.ctx, w.run, stepFor(w, { id: "run-1-s2-t2", try: 2 })).catch((e) => e);
    expect(err).toBeInstanceOf(StepFailure);
    expect(err.message).toMatch(/^triage: result does not match its schema: /);
    expect(err.message).toContain("(root): must NOT have additional properties");
    expect(err.message).toContain("decision: must be equal to one of the allowed values");
    expect(err.message).toContain("summary: must NOT have fewer than 1 characters");
  });

  test("without CLAUDE_CODE_OAUTH_TOKEN the step fails before Claude runs", async () => {
    const w = await world();
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    try {
      await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow("CLAUDE_CODE_OAUTH_TOKEN is not set");
      expect(w.agentCalls).toEqual([]);
    } finally {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = OAUTH;
    }
  });

  test("a failing runner setup command fails the step and the sandbox is still deleted", async () => {
    const w = await world();
    const name = CFG.agentForState("TRIAGE").runner;
    const r = CFG.runners.get(name)!;
    const before = r.setupCommands;
    r.setupCommands = ["echo ready > /workspace/ready.txt", "echo nope >&2; exit 3"];
    try {
      await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow(`runner ${name} setup command failed (3): nope\n`);
      expect(w.sb.commands.map((c) => c.command)).toContain("cd /workspace/repo 2>/dev/null || cd /workspace; echo ready > /workspace/ready.txt");
      expect(w.sb.deleted).toEqual(["sb-1"]);
    } finally {
      if (before === undefined) delete r.setupCommands;
      else r.setupCommands = before;
    }
  });

  test("a sandbox that fails to extract its inputs fails the step", async () => {
    const w = await world();
    w.sb.before.push((_id, cmd) => (cmd.startsWith("tar ") ? { exitCode: 2, stdout: "", stderr: "tar: broken" } : undefined));
    await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow("could not load inputs into sandbox: tar: broken");
  });
});

describe("PLAN", () => {
  test("gets the latest accepted TRIAGE outcome as deliverable.json", async () => {
    const w = await world("PLAN", { state_seq: 5 });
    const old = { ...w.run, state: "TRIAGE", state_seq: 2 } as Run;
    w.mem.addStep(old, { id: "run-1-s2-t1", state: "TRIAGE", status: "succeeded", outcome: { decision: "accept", deliverable: "old", verification: "v1" } });
    w.mem.addStep({ ...old, state_seq: 4 } as Run, { id: "run-1-s4-t1", state: "TRIAGE", status: "succeeded", outcome: { decision: "accept", deliverable: "new", verification: "v2" } });
    w.mem.addStep({ ...old, state_seq: 4 } as Run, { id: "run-1-s4-t2", state: "TRIAGE", try: 2, status: "failed", outcome: { decision: "accept", deliverable: "failed" } });
    let seen: Dict = {};
    w.results.plan = (call) => {
      seen = JSON.parse(readFileSync(join(call.root, "workspace/.factory/deliverable.json"), "utf-8"));
      expect(readFileSync(join(call.root, "workspace/.factory/deliverable.json"), "utf-8")).toBe('{\n  "deliverable": "new",\n  "verification": "v2"\n}');
      return PLAN_OK;
    };
    const out = await doPlan(w.ctx, w.run, stepFor(w));
    expect(out).toEqual(PLAN_OK);
    expect(seen).toEqual({ deliverable: "new", verification: "v2" });
    expect(w.agentCalls[0]!.command).toContain(`--model ${CFG.agentForState("PLAN").model}`);
  });
});

describe("IMPLEMENT and the push broker", () => {
  test("the agent's commit comes back as a bundle and is pushed to the run branch with the factory's git author", async () => {
    const w = await world("IMPLEMENT", { plan: PLAN_OK });
    const step = stepFor(w);
    const out = await doImplement(w.ctx, w.run, step);
    const head = remoteSha(w.remote, `refs/heads/${w.branch}`);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(out).toEqual({ ok: true, head_sha: head, branch: w.branch, reason: "added subtract", implement: { skill: "implement", status: "done", summary: "added subtract", commit_message: "Add subtract", notes: "" } });
    expect(w.mem.runs.get("run-1")).toMatchObject({ head_sha: head, branch: w.branch });
    // The push is recorded for the dashboard's workspace lane.
    expect([...w.mem.effects.values()].filter((e) => e.kind === "push").map((e) => e.value)).toEqual([{ branch: w.branch, sha: head }]);
    const a = CFG.raw.git_author;
    expect(sh(w.remote, `git log -1 --format='%an <%ae>|%cn <%ce>|%s|%P' ${head}`)).toBe(`${a.name} <${a.email}>|${a.name} <${a.email}>|Add subtract|${w.base}`);
    expect(remoteSha(w.remote, "refs/heads/main")).toBe(w.base); // never the base branch
    const files = w.sb.extracted[0]!;
    expect(files).toContain("workspace/.factory/plan.json");
    expect(files).not.toContain("workspace/.factory/feedback.json");
    expectNoGitHubToken(w);
  });

  test("a fix attempt continues the run branch and gets the feedback", async () => {
    const w = await world("IMPLEMENT", { plan: PLAN_OK });
    await doImplement(w.ctx, w.run, stepFor(w));
    const first = remoteSha(w.remote, `refs/heads/${w.branch}`)!;
    const run = moveRun(w, "IMPLEMENT", { fix_attempts: 1, feedback: { source: "verifier", verdict: { summary: "missing test" } } });
    w.results.implement = (c) => implementResult(c, (repo) => writeFileSync(join(repo, "test/sub.test.js"), "test('sub', () => {});\n"));
    const out = await doImplement(w.ctx, run, stepFor(w));
    const head = remoteSha(w.remote, `refs/heads/${w.branch}`)!;
    expect(out.head_sha).toBe(head);
    expect(sh(w.remote, `git rev-parse ${head}^`)).toBe(first);
    expect(w.sb.extracted[1]).toContain("workspace/.factory/feedback.json");
    expect(w.agentCalls[1]!.command).toContain("## Fix attempt 1 of 2");
    expect(w.agentCalls[1]!.command).toContain("Full feedback: /workspace/.factory/feedback.json");
    expect(w.agentCalls[0]!.command).not.toContain("Fix attempt");
  });

  test("no changes: not ok, nothing pushed", async () => {
    const w = await world("IMPLEMENT");
    w.results.implement = (c) => implementResult(c, () => undefined);
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(out).toMatchObject({ ok: false, reason: "the coder made no changes" });
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBeNull();
    expect(w.sb.deleted).toEqual(["sb-1"]);
  });

  test("blocked: pushed, but not ok, with the agent's notes as the reason", async () => {
    const w = await world("IMPLEMENT");
    w.results.implement = (c) => ({ ...implementResult(c), status: "blocked", notes: "needs a decision" });
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(out).toMatchObject({ ok: false, reason: "needs a decision" });
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBe(out.head_sha);
  });

  test("the push broker refuses a change to a protected path; the remote is untouched", async () => {
    const w = await world("IMPLEMENT");
    w.results.implement = (c) => implementResult(c, (repo) => writeFileSync(join(repo, ".github/workflows/ci.yml"), "on: pull_request\n"));
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(out).toMatchObject({ ok: false, reason: "policy: change touches protected paths: .github/workflows/ci.yml" });
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBeNull();
    expect(w.mem.runs.get("run-1")!.head_sha).toBeNull();
  });

  test("a commit that fails in the sandbox fails the step", async () => {
    const w = await world("IMPLEMENT");
    w.sb.before.push((_id, cmd) => (cmd.startsWith("cd /workspace/repo && git add -A") ? { exitCode: 1, stdout: "", stderr: "fatal: no" } : undefined));
    await expect(doImplement(w.ctx, w.run, stepFor(w))).rejects.toThrow("could not commit the agent's changes: fatal: no");
  });

  test("ensure_current: a run that moved on while the agent worked drops the step's push", async () => {
    const w = await world("IMPLEMENT");
    const step = stepFor(w);
    w.results.implement = (c) => {
      moveRun(w, "ESCALATED"); // e.g. the state timed out meanwhile
      return implementResult(c);
    };
    await expect(doImplement(w.ctx, w.run, step)).rejects.toBeInstanceOf(Superseded);
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBeNull();
    expect(w.mem.runs.get("run-1")!.head_sha).toBeNull();
    // Through execute: the step is interrupted, with no outcome.
    const w2 = await world("IMPLEMENT");
    const s2 = stepFor(w2);
    w2.results.implement = (c) => {
      moveRun(w2, "IMPLEMENT"); // left and re-entered: a new state_seq
      return implementResult(c);
    };
    await execute(w2.ctx, s2.id);
    expect(w2.mem.steps.get(s2.id)).toMatchObject({ status: "interrupted", error: "run run-1 moved to IMPLEMENT", outcome: null });
    expect(remoteSha(w2.remote, `refs/heads/${w2.branch}`)).toBeNull();
  });
});

describe("IMPLEMENT: the goal loop on a verification command", () => {
  /** An accepted TRIAGE whose verification is `command`. */
  function withCheck(w: World, command: string): void {
    const old = { ...w.run, state: "TRIAGE", state_seq: 0 } as Run;
    w.mem.addStep(old, { id: "run-1-s0-t1", state: "TRIAGE", status: "succeeded", outcome: { decision: "accept", deliverable: "subtract", verification: { run: command } } });
  }
  const DONE = (repo: string) => writeFileSync(join(repo, "done.txt"), "ok\n");

  test("a failing check gets a --continue round with its output; the step is ok once it passes", async () => {
    const w = await world("IMPLEMENT", { plan: PLAN_OK });
    withCheck(w, "test -f done.txt || { echo 'done.txt is missing'; exit 3; }");
    let calls = 0;
    w.results.implement = (c) => (++calls === 1 ? implementResult(c) : implementResult(c, DONE));
    const step = stepFor(w);
    const out = await doImplement(w.ctx, w.run, step);
    expect(w.agentCalls.map((c) => c.command.includes("claude -p --continue "))).toEqual([false, true]);
    expect(w.agentCalls[0]!.command).toContain("## Done check");
    expect(w.agentCalls[1]!.command).toContain("## Done check failed: round 2 of 3");
    expect(w.agentCalls[1]!.command).toContain("It exited 3.");
    expect(w.agentCalls[1]!.command).toContain("done.txt is missing");
    expect(out).toMatchObject({ ok: true, done_check: { command: "test -f done.txt || { echo 'done.txt is missing'; exit 3; }", rounds: [{ round: 1, exit_code: 3 }, { round: 2, exit_code: 0 }] } });
    expect(sh(w.remote, `git show ${out.head_sha}:done.txt`)).toBe("ok");
    // Both sessions are in the step's one transcript, in order.
    const transcripts = w.mem.steps.get(step.id)!.transcripts ?? [];
    expect(transcripts.map((p) => p.split("/").pop())).toEqual([`${step.id}-coder.jsonl`]);
    expect(readFileSync(transcripts[0]!, "utf-8").split("\n").filter((l) => l.includes('"type":"result"'))).toHaveLength(2);
    expect(w.sb.created).toHaveLength(1); // one sandbox for every round
  });

  test("a check that still fails after max_goal_rounds sessions: not ok, with the check as the reason", async () => {
    const w = await world("IMPLEMENT", { plan: PLAN_OK });
    withCheck(w, "test -f done.txt");
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(w.agentCalls).toHaveLength(CFG.limit("max_goal_rounds"));
    expect(out.ok).toBe(false);
    expect(out.reason).toBe(`done check \`test -f done.txt\` still exits 1 after ${CFG.limit("max_goal_rounds")} round(s): `);
    expect(remoteSha(w.remote, `refs/heads/${w.branch}`)).toBe(out.head_sha); // the work is kept for the fix attempt
  });

  test("a blocked agent gets no --continue round", async () => {
    const w = await world("IMPLEMENT", { plan: PLAN_OK });
    withCheck(w, "test -f done.txt");
    w.results.implement = (c) => ({ ...implementResult(c), status: "blocked", notes: "needs a decision" });
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(w.agentCalls).toHaveLength(1);
    expect(out).toMatchObject({ ok: false, reason: "needs a decision", done_check: { rounds: [{ round: 1, exit_code: 1 }] } });
  });

  test("no round starts when too little of the state's timeout is left", async () => {
    const w = await world("IMPLEMENT", { plan: PLAN_OK });
    withCheck(w, "test -f done.txt");
    w.results.implement = (c) => {
      w.clock.t += (CFG.timeoutS("IMPLEMENT") - 60) * 1000;
      return implementResult(c);
    };
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(w.agentCalls).toHaveLength(1);
    expect(out.ok).toBe(false);
  });

  test("a criterion as verification: one session, no check", async () => {
    const w = await world("IMPLEMENT", { plan: PLAN_OK });
    const out = await doImplement(w.ctx, w.run, stepFor(w));
    expect(w.agentCalls).toHaveLength(1);
    expect(w.agentCalls[0]!.command).not.toContain("Done check");
    expect(out).not.toHaveProperty("done_check");
  });

  test("VERIFY runs the check too: a failing check fails the verdict whatever the reviewer says", async () => {
    const w = await world("IMPLEMENT", { plan: PLAN_OK });
    withCheck(w, "test -f src/sub.js && echo present");
    await doImplement(w.ctx, w.run, stepFor(w));
    moveRun(w, "VERIFY", { head_sha: w.mem.runs.get("run-1")!.head_sha });
    const step = stepFor(w);
    const v = await doVerify(w.ctx, structuredClone(w.mem.runs.get("run-1")!), step);
    expect(v.verdict).toBe("pass");
    expect(v.checks).toContainEqual({ name: "factory done check", result: "pass", detail: "`test -f src/sub.js && echo present` exited 0" });
    expect(readFileSync(join(w.ctx.dataDir!, "runs", "run-1", "evidence", step.id, "done-check-output.txt"), "utf-8")).toBe("present\n");

    w.sb.before.push((_id, cmd) => (cmd.includes("(test -f src/sub.js && echo present)") ? { exitCode: 1, stdout: "", stderr: "" } : undefined));
    moveRun(w, "VERIFY");
    const v2 = await doVerify(w.ctx, structuredClone(w.mem.runs.get("run-1")!), stepFor(w));
    expect(v2.verdict).toBe("fail");
    expect(v2.checks).toContainEqual({ name: "factory done check", result: "fail", detail: "`test -f src/sub.js && echo present` exited 1" });
  });
});

describe("VERIFY", () => {
  async function implemented(edit?: (repo: string) => void): Promise<World> {
    const w = await world("IMPLEMENT", { plan: PLAN_OK });
    if (edit) w.results.implement = (c) => implementResult(c, edit);
    await doImplement(w.ctx, w.run, stepFor(w));
    moveRun(w, "VERIFY", { head_sha: w.mem.runs.get("run-1")!.head_sha });
    return w;
  }

  test("a passing verdict, with the factory's test command, evidence stored and redacted, and the facts it adds", async () => {
    const w = await implemented();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const step = stepFor(w);
    const v = await doVerify(w.ctx, run, step);
    const dir = join(w.ctx.dataDir!, "runs", "run-1", "evidence", step.id);
    expect(v).toMatchObject({
      verdict: "pass",
      tamper_check: "clean",
      tamper_reasons: [],
      commit_sha: run.head_sha,
      model: CFG.agentForState("VERIFY").model,
      step_id: step.id,
      evidence_files: [join(dir, "test-command-output.txt"), join(dir, "notes.txt"), join(dir, "shot.png")],
    });
    expect(v.checks).toEqual([
      { name: "unit | tests", result: "pass", detail: "1 | 1 passed" },
      { name: "factory test command", result: "pass", detail: "`sh run-tests.sh` exited 0" },
    ]);
    expect(w.mem.steps.get(step.id)!.evidence).toEqual(v.evidence_files);
    expect(readFileSync(join(dir, "test-command-output.txt"), "utf-8")).toBe("tests ran\n");
    expect(readFileSync(join(dir, "notes.txt"), "utf-8")).toBe("checked with [REDACTED]\n");
    expect(readFileSync(join(dir, "shot.png"), "latin1")).toContain(GH_TOKEN); // media is stored as is
    const ctxFile = JSON.parse(readFileSync(join(w.sb.roots.get("sb-2")!, "workspace/.factory/verify-context.json"), "utf-8"));
    expect(ctxFile).toEqual({
      base_sha: w.base,
      head_sha: run.head_sha,
      changed_files: [{ status: "A", path: "src/sub.js" }],
      factory_tamper_findings: [],
      test_command: "sh run-tests.sh",
    });
  });

  test("a deleted assertion is a factory tamper finding: suspicious and failed whatever the agent says", async () => {
    const w = await implemented((repo) => writeFileSync(join(repo, "test/index.test.js"), "test('adds', () => {\n});\n"));
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const v = await doVerify(w.ctx, run, stepFor(w));
    expect(v.verdict).toBe("fail");
    expect(v.tamper_check).toBe("suspicious");
    expect(v.tamper_reasons).toEqual(["factory: removed or edited an assertion in test/index.test.js: expect(add(1, 2)).toBe(3);"]);
  });

  test("a failing test command and a verdict on another commit both fail it; the factory names the real head", async () => {
    const w = await implemented((repo) => writeFileSync(join(repo, "src/index.js"), "module.exports = (x, y) => x * y;\n"));
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.results.verify = (c) => verifyResult(c, { commit_sha: "f".repeat(40), evidence: [] });
    const v = await doVerify(w.ctx, run, stepFor(w));
    expect(v.verdict).toBe("fail");
    expect(v.commit_sha).toBe(run.head_sha);
    expect(v.checks.slice(1)).toEqual([
      { name: "factory test command", result: "fail", detail: "`sh run-tests.sh` exited 1" },
      { name: "commit", result: "fail", detail: `verdict names ${"f".repeat(40)}, head is ${run.head_sha}` },
    ]);
  });

  test("without a test command nothing extra runs", async () => {
    const w = await implemented();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const before = w.ctx.cfg.raw.test_command;
    w.ctx.cfg.raw.test_command = null;
    try {
      const v = await doVerify(w.ctx, run, stepFor(w));
      expect(v.checks).toHaveLength(1);
      expect(v.evidence_files.map((p: string) => p.split("/").at(-1))).toEqual(["notes.txt", "shot.png"]);
    } finally {
      w.ctx.cfg.raw.test_command = before;
    }
  });
});

describe("OPEN_PR", () => {
  async function verified(): Promise<World> {
    const w = await world("IMPLEMENT", { plan: PLAN_OK });
    await doImplement(w.ctx, w.run, stepFor(w));
    moveRun(w, "VERIFY", { head_sha: w.mem.runs.get("run-1")!.head_sha });
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const v = await doVerify(w.ctx, run, stepFor(w));
    moveRun(w, "OPEN_PR", { verdict: JSON.parse(w.ctx.redactor.text(JSON.stringify(v))) });
    return w;
  }

  test("opens the PR once, labels it, links it on the issue once and mirrors it; a repeat updates instead", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    const label = CFG.issueTriggers()[0]!.filter.labels[0];
    expect(w.gh.pulls).toHaveLength(1);
    const pr = w.gh.pulls[0]!;
    expect(pr).toMatchObject({ head: w.branch, base: CFG.baseBranch, title: "Add subtraction (factory #7)", labels: [label] });
    expect(out).toEqual({ pr_url: pr.html_url, pr_number: pr.number, ci: "success", ci_detail: [] });
    expect(w.mem.runs.get("run-1")!.pr).toEqual({
      url: pr.html_url,
      number: pr.number,
      branch: w.branch,
      head_sha: run.head_sha,
      merged_at: null,
      ci: "pending",
      done: false,
    });
    expect([...w.gh.markers(7)]).toEqual([["run-1:pr", 1]]);
    const opened = () => [...w.mem.effects.values()].filter((e) => e.kind === "pull_request");
    expect(opened().map((e) => e.value)).toEqual([{ number: pr.number, url: pr.html_url }]);
    expect(w.gh.comments[0]!.body).toContain(CFG.emit("pr-opened", { ...run, pr: { url: pr.html_url } }, {}));
    expect(w.sp.prs).toEqual([["wo-1", CFG.targetRepo, pr.number, pr.html_url, "Add subtraction (factory #7)"]]);
    expect(w.clock.slept).toEqual([1500]); // the link comment lands a second after the PR

    // Evidence branch: an orphan commit by the factory's git author holding the evidence files.
    const ev = `refs/heads/${w.branch}-evidence`;
    const a = CFG.raw.git_author;
    expect(sh(w.remote, `git log --format='%an <%ae>|%P|%s' ${ev}`)).toBe(`${a.name} <${a.email}>||Evidence for factory run run-1`);
    expect(sh(w.remote, `git ls-tree --name-only ${ev}`).split("\n")).toEqual(["notes.txt", "shot.png", "test-command-output.txt"]);
    expect(pr.body).toContain(`![shot.png](https://github.com/${CFG.targetRepo}/blob/${w.branch}-evidence/shot.png?raw=true)`);
    expect(pr.body).not.toContain(GH_TOKEN);

    // A second run of the step (a retry or a restart) finds the PR and the comment.
    const posts = w.gh.calls.filter((c) => c.startsWith("POST") && c.endsWith("/pulls")).length;
    const out2 = await doOpenPr(w.ctx, run, stepFor(w, { id: "run-1-s4-t2", try: 2 }));
    expect(out2.pr_number).toBe(pr.number);
    expect(w.gh.pulls).toHaveLength(1);
    expect(w.gh.calls.filter((c) => c.startsWith("POST") && c.endsWith("/pulls")).length).toBe(posts);
    expect(w.gh.calls.filter((c) => c === `PATCH /repos/${CFG.targetRepo}/pulls/${pr.number}`)).toHaveLength(1);
    expect(opened()).toHaveLength(1); // the opening keeps its first time
    expect([...w.gh.markers(7)]).toEqual([["run-1:pr", 1]]);
    expect(w.clock.slept).toEqual([1500]);
    expectNoGitHubToken(w);
  });

  test("a verdict that no longer matches the branch head is invalidated: no PR", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    sh(w.remote, `git update-ref refs/heads/${w.branch} ${w.base}`); // someone moved the branch
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    expect(out).toEqual({ invalidated: true, remote_sha: w.base, reason: `verdict is for ${run.head_sha}, branch head is ${w.base}` });
    expect(w.gh.pulls).toEqual([]);
    sh(w.remote, `git update-ref -d refs/heads/${w.branch}`);
    const gone = await doOpenPr(w.ctx, run, stepFor(w, { id: "x2", try: 2 }));
    expect(gone).toEqual({ invalidated: true, remote_sha: null, reason: `verdict is for ${run.head_sha}, branch head is None` });
  });

  test("ensure_current: a run that left OPEN_PR opens nothing and pushes no evidence", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const step = stepFor(w);
    moveRun(w, "ESCALATED");
    await expect(doOpenPr(w.ctx, run, step)).rejects.toBeInstanceOf(Superseded);
    expect(w.gh.pulls).toEqual([]);
    expect(w.gh.comments).toEqual([]);
    expect(remoteSha(w.remote, `refs/heads/${w.branch}-evidence`)).toBeNull();
  });

  test("CI failure is reported with each failing workflow run; SuperPlane mirror failure does not fail the step", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.sp.pullRequest = async () => {
      throw new Error("SuperPlane down");
    };
    w.gh.workflowRuns = async () => [
      { name: "lint", status: "completed", conclusion: "success", html_url: "u1" },
      { name: "test", status: "completed", conclusion: "failure", html_url: "u2" },
      { name: "skip", status: "completed", conclusion: "skipped", html_url: "u3" },
    ];
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    expect(out.ci).toBe("failure");
    expect(out.ci_detail).toEqual([{ name: "test", conclusion: "failure", url: "u2" }]);
    expect(w.gh.calls).toContain(`GET /repos/${CFG.targetRepo}/actions/runs`);
  });

  test("wait_for_ci_checks false skips the wait", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const before = w.ctx.cfg.raw.wait_for_ci_checks;
    w.ctx.cfg.raw.wait_for_ci_checks = false;
    try {
      const out = await doOpenPr(w.ctx, run, stepFor(w));
      expect([out.ci, out.ci_detail]).toEqual(["none", []]);
      expect(w.gh.calls.some((c) => c.includes("/actions/runs"))).toBe(false);
    } finally {
      w.ctx.cfg.raw.wait_for_ci_checks = before;
    }
  });
});

describe("wait_for_checks timing", () => {
  test("no checks for three minutes: none; pending checks until the deadline: timeout; 20 s between polls", async () => {
    const w = await world("OPEN_PR");
    w.gh.workflowRuns = async () => [];
    expect(await waitForChecks(w.ctx, "abc")).toEqual(["none", []]);
    expect(w.clock.slept.every((ms) => ms === 20_000)).toBe(true);
    expect(w.clock.slept).toHaveLength(10); // 180 s / 20 s, then the first poll past 180 s answers
    const w2 = await world("OPEN_PR");
    w2.gh.workflowRuns = async () => [{ name: "ci", status: "in_progress" }];
    expect(await waitForChecks(w2.ctx, "abc")).toEqual(["timeout", []]);
    const budget = Math.max(300, CFG.timeoutS("OPEN_PR") - 300) * 1000;
    expect(w2.clock.slept.reduce((a, b) => a + b, 0)).toBe(Math.ceil(budget / 20_000) * 20_000);
  });
});

describe("the PR body", () => {
  test("plan, verdict table, evidence links and the test output tail; redacted", async () => {
    const w = await world("OPEN_PR");
    const dir = tmp();
    const testOut = join(dir, "test-command-output.txt");
    writeFileSync(testOut, "x".repeat(3000) + "\nend " + GH_TOKEN);
    const run = {
      ...w.run,
      plan: { summary: "Do it", steps: ["one", "two"], risk: "low" },
      verdict: {
        verdict: "pass",
        commit_sha: "abc",
        model: "m-v",
        tamper_check: "clean",
        summary: `ok ${GH_TOKEN}`,
        checks: [{ name: "a", result: "pass", detail: "x|y" }, { name: "b", result: "fail", detail: null }],
        evidence_files: [testOut],
      },
    } as Run;
    const body = prBody(w.ctx, run, "factory/issue-7-x-evidence", ["log.txt", "s.PNG"]);
    const repo = CFG.targetRepo;
    const tail = ("x".repeat(3000) + "\nend " + GH_TOKEN).slice(-2500).replace(GH_TOKEN, "[REDACTED]");
    expect(body).toBe(
      [
        "Factory run `run-1` for #7. Closes #7.",
        "",
        "## Plan",
        "",
        "Do it",
        "",
        "1. one",
        "2. two",
        "",
        "Risk: low",
        "",
        "## Verifier verdict",
        "",
        `**PASS** on \`abc\` by \`m-v\` (coder: \`${CFG.agentForState("IMPLEMENT").model}\`). Tamper check: **clean**.`,
        "",
        "ok [REDACTED]",
        "",
        "| Check | Result | Detail |",
        "|---|---|---|",
        "| a | pass | x/y |",
        "| b | fail |  |",
        "",
        "## Evidence",
        "",
        `- [log.txt](https://github.com/${repo}/blob/factory/issue-7-x-evidence/log.txt)`,
        "",
        `![s.PNG](https://github.com/${repo}/blob/factory/issue-7-x-evidence/s.PNG?raw=true)`,
        "",
        "<details><summary>Test output (tail)</summary>",
        "",
        "```",
        tail,
        "```",
        "</details>",
        "",
        "A human reviews and merges this PR. The factory never merges.",
      ].join("\n"),
    );
  });

  test("without a plan, a verdict or evidence, it is the header and the footer", async () => {
    const w = await world("OPEN_PR");
    const body = prBody(w.ctx, { ...w.run, plan: null, verdict: null } as Run, null, []);
    expect(body).toBe("Factory run `run-1` for #7. Closes #7.\n\nA human reviews and merges this PR. The factory never merges.");
  });
});

describe("execute", () => {
  test("records the outcome redacted, or the failure redacted, and never throws", async () => {
    const w = await world("TRIAGE");
    w.results.triage = () => ({ ...TRIAGE_OK, summary: `clear ${GH_TOKEN}` });
    const ok = stepFor(w);
    await execute(w.ctx, ok.id);
    expect(w.mem.steps.get(ok.id)).toMatchObject({ status: "succeeded", outcome: { ...TRIAGE_OK, summary: "clear [REDACTED]" } });
    expect(w.mem.steps.get(ok.id)!.finished_at).toBeInstanceOf(Date);

    w.sb.agent = (call) => writeIn(call.root, "workspace/.factory/claude-stderr.txt", `leaked ${GH_TOKEN}`);
    const failed = stepFor(w, { id: "run-1-s2-t2", try: 2 });
    await execute(w.ctx, failed.id);
    const f = w.mem.steps.get(failed.id)!;
    expect(f.status).toBe("failed");
    expect(f.error).toContain("stderr: leaked [REDACTED]");

    w.ctx.sandboxes.create = async () => {
      throw new TypeError(`socket hang up ${GH_TOKEN}`);
    };
    const crashed = stepFor(w, { id: "run-1-s2-t3", try: 3 });
    await execute(w.ctx, crashed.id);
    expect(w.mem.steps.get(crashed.id)).toMatchObject({ status: "failed", error: "TypeError: socket hang up [REDACTED]" });
  });

  test("an unknown state fails its step; the handler table covers every step state", async () => {
    const w = await world("RECEIVED");
    const s = stepFor(w);
    await execute(w.ctx, s.id);
    expect(w.mem.steps.get(s.id)).toMatchObject({ status: "failed", error: "Error: no handler for state RECEIVED" });
    expect(Object.keys(HANDLERS)).toEqual(["TRIAGE", "PLAN", "IMPLEMENT", "VERIFY", "OPEN_PR"]);
  });
});

describe("AgentSandbox", () => {
  test("deletes the sandbox when recording its id fails", async () => {
    const w = await world();
    const step = stepFor(w);
    w.ctx.db.updateStep = async () => {
      throw new Error("db down");
    };
    await expect(AgentSandbox.use(w.ctx, w.run, step, async () => 1)).rejects.toThrow("db down");
    expect(w.sb.deleted).toEqual(["sb-1"]);
  });
});

describe("the input tarball", () => {
  test("holds files, directories, symlinks and long paths, readable by tar", () => {
    const src = tmp();
    const long = "d".repeat(60) + "/" + "e".repeat(60);
    mkdirSync(join(src, long), { recursive: true });
    writeFileSync(join(src, long, "f".repeat(30) + ".txt"), "deep");
    writeFileSync(join(src, "run.sh"), "#!/bin/sh\n");
    execFileSync("chmod", ["755", join(src, "run.sh")]);
    symlinkSync("run.sh", join(src, "link"));
    const tgz = buildTar(new Map([["workspace/.factory/t.json", Buffer.from('{"a": "ü"}')]]), new Map([["workspace/repo", src]]));
    const out = tmp();
    writeFileSync(join(out, "in.tgz"), tgz);
    const r = spawnSync("tar", ["-xzf", "in.tgz", "--no-same-owner"], { cwd: out, encoding: "utf-8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(readFileSync(join(out, "workspace/repo", long, "f".repeat(30) + ".txt"), "utf-8")).toBe("deep");
    expect(readFileSync(join(out, "workspace/.factory/t.json"), "utf-8")).toBe('{"a": "ü"}');
    expect(spawnSync("test", ["-x", join(out, "workspace/repo/run.sh")]).status).toBe(0);
    expect(execFileSync("readlink", [join(out, "workspace/repo/link")], { encoding: "utf-8" }).trim()).toBe("run.sh");
    expect(existsSync(join(out, "workspace/repo"))).toBe(true);
  });
});
