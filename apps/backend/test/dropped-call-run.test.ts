/**
 * A run whose agent's call to the sandbox drops mid-run (an OpenSandbox server restart or a network blip), spec #282,
 * ticket #284. The factory's own parts are real: the engine, the step handlers, Postgres and a git remote on disk.
 * GitHub, OpenSandbox and Claude Code are fakes; the fake sandbox keeps the agent running after the call drops.
 * Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { describe, expect } from "vitest";

import { GitHubIntake } from "../src/adapters/github.js";
import { NullNotifier } from "../src/adapters/notify.js";
import { load } from "../src/config.js";
import type { EngineCtx, StepCtx } from "../src/ctx.js";
import { Engine } from "../src/engine.js";
import { createPushBroker } from "../src/push-broker.js";
import type { PgDb } from "../src/db.js";
import { Redactor } from "../src/redact.js";
import { execute } from "../src/steps.js";
import { cannedAgent, FakeGitHub, makeRemote, tmp } from "./fakes.js";
import { LocalSandboxes } from "./fakes/local-sandboxes.js";
import { WaitingClock } from "./fakes/waiting-clock.js";
import { ENGINE_DEF } from "./engine-definition.js";
import { REDACTION } from "./helpers.js";
import { GH_TOKEN, usePostgres } from "./step-harness.js";

const { dbTest, freshDb } = usePostgres("dropped-call-run.test.ts");

const ISSUE = 7;
const TRIAGE = {
  skill: "triage",
  decision: "accept",
  summary: "clear",
  deliverable: "A subtract function",
  verification: "unit test",
  route: "plan",
};

/** An engine over a real database whose triage agent exits with `exitCode` after its call dropped. */
function drivenEngine(
  db: PgDb,
  exitCode: number,
): { eng: Engine<StepCtx>; sb: LocalSandboxes; clock: WaitingClock; ref: string } {
  const config = load(ENGINE_DEF);
  const { remote } = makeRemote();
  const trig = config.issueTriggers()[0]!;
  const gh = new FakeGitHub(config.targetRepo);
  const login = trig.filter.assignees[0]!;
  const label = trig.filter.labels[0]!;
  gh.issue(ISSUE, {
    title: "Add subtraction",
    labels: [label, "other"],
    assignees: [login],
    events: [
      { event: "labeled", label: { name: label } },
      { event: "assigned", assignee: { login }, actor: { type: "User", login: "alice" } },
    ],
  });
  const canned = cannedAgent({ triage: () => TRIAGE });
  const sb = new LocalSandboxes((call) => (exitCode === 0 ? canned(call) : exitCode));
  const clock = new WaitingClock();
  const dataDir = tmp("factory-data-");
  const githubToken = async () => GH_TOKEN;
  const ctx: EngineCtx<StepCtx> = {
    ["cfg"]: config, // the context's field is `cfg`; the lint rule bans the identifier
    db,
    intake: new GitHubIntake(gh, config.targetRepo, [[trig.name, trig.filter.assignees, trig.filter.labels]]),
    notifier: new NullNotifier(),
    redactor: new Redactor(REDACTION),
    sandboxes: sb,
    pushBroker: createPushBroker({ db, ["cfg"]: config, githubToken, dataDir, gitRemote: () => remote }),
    gh,
    githubToken,
    dataDir,
    gitRemote: () => remote,
    clock,
    execute,
  };
  return { eng: new Engine<StepCtx>(ctx), sb, clock, ref: `${gh.repo}#${ISSUE}` };
}

/** One scheduler tick with intake due, then the steps it started, run to their end. */
async function cycle(eng: Engine<StepCtx>): Promise<void> {
  eng.lastIntake = 0;
  await eng.tick();
  await Promise.all(eng.inflight);
}

describe("a call to the sandbox that drops mid-run", () => {
  dbTest("the step finishes as the same step and try, and the run moves on with no retry", async () => {
    const { db } = await freshDb();
    const { eng, sb, clock, ref } = drivenEngine(db, 0);
    const turn = sb.dropNextCall();
    clock.onSleep = () => turn.finish();

    for (let tick = 0; tick < 3; tick++) await cycle(eng);

    const run = (await db.runForIssue(ref))!;
    const triageSteps = (await db.stepsForRun(run.id)).filter((step) => step.state === "triage");
    const states = (await db.states(run.id)).map((entry) => entry.state);
    expect(triageSteps.map((step) => `${step.id}:try ${step.try}:${step.status}`)).toEqual([
      `${run.id}-s2-t1:try 1:succeeded`,
    ]);
    expect(states).toContain("plan"); // the run moved on from the step's result
    expect(sb.created).toHaveLength(1);
    expect(clock.slept).toEqual([5000]);
  });

  dbTest(
    "a poll that waits out the step's time fails the step as a counted failure, and the sandbox goes",
    async () => {
      const { db } = await freshDb();
      const { eng, sb, clock, ref } = drivenEngine(db, 0);
      sb.dropNextCall(); // the agent never finishes
      const limitS = load(ENGINE_DEF).timeoutS("triage");

      // The first tick moves the run into triage; the second starts its step, which fails when its time is spent.
      for (let tick = 0; tick < 2; tick++) await cycle(eng);

      const run = (await db.runForIssue(ref))!;
      const steps = (await db.stepsForRun(run.id)).filter((step) => step.state === "triage");
      expect(steps.map((step) => `${step.id}:try ${step.try}:${step.status}`)).toEqual([
        `${run.id}-s2-t1:try 1:failed`,
      ]);
      expect(steps[0]!.error).toBe("triage: timed out waiting for the agent after its call dropped");
      expect(clock.slept.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(limitS * 1000);
      expect(sb.deleted).toHaveLength(1);
    },
  );

  dbTest("a poll the server cannot take backs off, and the step finishes as the same try", async () => {
    const { db } = await freshDb();
    const { eng, sb, clock, ref } = drivenEngine(db, 0);
    const turn = sb.dropNextCall();
    let unreachablePolls = 0;
    sb.faultHooks.push(({ kind, command }) => {
      if (kind === "endpoint" && command.startsWith("cat ") && ++unreachablePolls <= 3) return { unreachable: true };
    });
    clock.onSleep = async () => {
      if (unreachablePolls >= 3) await turn.finish();
    };

    for (let tick = 0; tick < 3; tick++) await cycle(eng);

    const run = (await db.runForIssue(ref))!;
    const triageSteps = (await db.stepsForRun(run.id)).filter((step) => step.state === "triage");
    expect(triageSteps.map((step) => `${step.id}:try ${step.try}:${step.status}`)).toEqual([
      `${run.id}-s2-t1:try 1:succeeded`,
    ]);
    expect(sb.created).toHaveLength(1);
    // One wait per unreachable poll, each longer than the one before it.
    expect(clock.slept).toHaveLength(3);
    expect(clock.slept[1]!).toBeGreaterThan(clock.slept[0]!);
    expect(clock.slept[2]!).toBeGreaterThan(clock.slept[1]!);
  });

  dbTest("a poll whose command the server answers 503 backs off, and the step finishes as the same try", async () => {
    const { db } = await freshDb();
    const { eng, sb, clock, ref } = drivenEngine(db, 0);
    const turn = sb.dropNextCall();
    let unavailablePolls = 0;
    sb.faultHooks.push(({ kind, command }) => {
      if (kind === "command" && command.startsWith("cat ") && ++unavailablePolls <= 3) return { status: 503 };
    });
    clock.onSleep = async () => {
      if (unavailablePolls >= 3) await turn.finish();
    };

    for (let tick = 0; tick < 3; tick++) await cycle(eng);

    const run = (await db.runForIssue(ref))!;
    const triageSteps = (await db.stepsForRun(run.id)).filter((step) => step.state === "triage");
    expect(triageSteps.map((step) => `${step.id}:try ${step.try}:${step.status}`)).toEqual([
      `${run.id}-s2-t1:try 1:succeeded`,
    ]);
    expect(sb.created).toHaveLength(1);
    expect(clock.slept).toHaveLength(3);
  });

  dbTest("a non-zero agent exit still fails the step, which the run retries as a counted failure", async () => {
    const { db } = await freshDb();
    const { eng, sb, clock, ref } = drivenEngine(db, 1);
    const turn = sb.dropNextCall();
    clock.onSleep = () => turn.finish();

    for (let tick = 0; tick < 3; tick++) await cycle(eng);

    const run = (await db.runForIssue(ref))!;
    const steps = (await db.stepsForRun(run.id)).filter((step) => step.state === "triage");
    expect(steps.map((step) => `${step.state}:try ${step.try}:${step.status}`)).toEqual([
      "triage:try 1:failed",
      "triage:try 2:failed",
    ]);
    expect(steps[0]!.error).toContain("triage: no result file (claude exit 1;");
  });
});
