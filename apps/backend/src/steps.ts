/**
 * Step handlers (orchestrator/steps.py). Each blueprint stage a run is in, and each core phase (GRADE, OPEN_PR), is one
 * step; agent steps run in a fresh sandbox (sandbox-runner.ts) that is destroyed when the step ends. A stage's handler
 * is the one for the kind of result its Worker's role writes (blueprint.ts ResultKind).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isTerminalState, QUEUED_STATE } from "@factory/api/run-states";

import { CommentRejectedError, withOperatorComments } from "./adapters/intake.js";
import { assignmentFor, isTransitionRole, SCOPE_START_ROLE, stageOf } from "./blueprint.js";
import type { StageAssignment } from "./blueprint.js";
import type { StepCtx } from "./ctx.js";
import { now } from "./db.js";
import type { Run, RunState, StakeAttachment, StakeGrade, Step, StepEnd } from "./db.js";
import { GitError, PolicyError } from "./gitops.js";
import type { Workspace } from "./gitops.js";
import { headBindingViolations, tamperViolations } from "./guardrails.js";
import { mergePull, previousMerge } from "./merge.js";
import { getLogger } from "./log.js";
import { runOcrReview } from "./ocr-review.js";
import type { ShadowReviewResult } from "./ocr-review.js";
import { SandboxError } from "./opensandbox.js";
import { codepointCompare, isFile } from "./paths.js";
import { redactJson, redactTicket } from "./redact.js";
import * as schedule from "./schedule.js";
import {
  AgentSandbox,
  clock,
  cut,
  DONE_CHECK_EXIT,
  DONE_CHECK_OUTPUT,
  ensureCurrent,
  fenceOf,
  ForemanChoiceFailure,
  jsonIndent,
  runDir,
  SessionSnapshot,
  StepFailure,
  Superseded,
  tail,
} from "./sandbox-runner.js";
import type { SandboxEntryOptions, StepAgentOutcome, WaitRequest } from "./sandbox-runner.js";
import { redactStakeCheck, stakeContentHash } from "./stakes.js";
import * as tamper from "./tamper.js";
import type { EnforcedRule, Lapse, StageContext, Verification } from "./templates.js";
import { pullRequestOpenedEvent, pushedEvent } from "./push-broker.js";
import { isWaitReplyReason, waitReplyForStage, waitStateOf } from "./waits.js";
import {
  completedStageStep,
  readSessionTranscript,
  readStageOutputs,
  recordChildRun,
  scopeOutputInstructions,
  sessionScope,
  stageOutputInstructions,
} from "./worker-session.js";

export { AgentSandbox, buildTar, LiveSandbox, StepFailure, Superseded } from "./sandbox-runner.js";
export type { AgentTurnOptions, SandboxEntryOptions, StepAgentOutcome, WaitRequest } from "./sandbox-runner.js";

const log = getLogger("factory.steps");

type Dict = Record<string, any>;

/** Python's str() of a value that may be None. */
function pythonStr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  return String(v);
}

/** Python's dict.get(k, default): the default only when the key is missing (a None value stays None). */
function get(d: Dict, k: string, dflt: unknown): any {
  return Object.hasOwn(d, k) ? d[k] : dflt;
}

/** The foreman's restated deliverable: the latest accepted triage outcome. */
export async function deliverable(ctx: StepCtx, run: Run): Promise<Dict> {
  const steps = await ctx.db.stepsForRun(run.id);
  for (const s of [...steps].reverse()) {
    if (s.role === "triage" && s.status === "succeeded" && (s.outcome || {}).decision === "accept") {
      return { deliverable: s.outcome!.deliverable, verification: s.outcome!.verification };
    }
  }
  return {};
}

/** The verification command of a deliverable, or null when its verification is a criterion for the reviewer. */
export function doneCheckCommand(d: Dict): string | null {
  const v = d.verification;
  return v !== null && typeof v === "object" && typeof v.run === "string" ? v.run : null;
}

/**
 * The ticket the agents read: the source's current ticket, with the operator's comments the run holds, redacted. The run
 * stores this same value. The raw source ticket is not returned: no step reads it except to store it redacted.
 */
export async function ticket(ctx: StepCtx, run: Run): Promise<Dict> {
  const t = redactTicket(withOperatorComments(await ctx.intake.get(run.issue_ref), run.ticket), (text) =>
    ctx.redactor.text(text),
  );
  await ctx.db.updateRun(run.id, { ticket: t });
  return t;
}

// ---- handlers: each returns the step outcome (an object) ----

/**
 * What a Stage's prompt is built from: its Worker's prompt, the Blueprint's Stage instructions, outgoing
 * Transitions, Skills and the run's context.
 */
export function stageContext(
  ctx: StepCtx,
  a: StageAssignment,
  over: { verification?: Verification | null; enforced?: Array<EnforcedRule> } = {},
): StageContext {
  const blueprint = ctx.cfg.blueprint!;
  const stage = stageOf(blueprint, a.stage);
  const outputs = stageOutputInstructions(blueprint, stage);
  const worker = a.worker === null ? undefined : ctx.cfg.workers.get(a.worker);
  return {
    id: stage.id,
    kind: a.kind,
    workerRole: a.workerRole,
    label: stage.label,
    workerPrompt: worker?.prompt ?? "",
    instructions: stage.prompt ?? "",
    ...(stage.inputs === undefined ? {} : { inputs: stage.inputs }),
    ...(stage.parent !== null ? { nested: true } : {}),
    ...(outputs === undefined ? {} : { outputs }),
    verification: over.verification ?? null,
    enforced: over.enforced ?? [],
    skills: a.referencedSkills,
    goalRounds: stage.goalRounds,
  };
}

/**
 * The prompt of a step's first turn: in a sandbox restored from a wait, the person's reply to what its Worker asked (the
 * Worker continues its session); otherwise the stage's own prompt.
 */
function firstPrompt(ctx: StepCtx, run: Run, sb: AgentSandbox, stage: StageContext): string {
  const reply = sb.restored ? waitReplyForStage(run.wait_snapshot_id, run.feedback, run.state) : null;
  if (reply === null) return ctx.cfg.emit("stage-prompt", run, { stage });
  return ctx.cfg.emit("wait-reply-prompt", run, {
    stage,
    request: reply.request,
    reply: reply.reply,
    ...(reply.gate ? { gate: reply.gate.name } : {}),
  });
}

/** What a step's agent is told when it died inside a re-attached sandbox and is relaunched with its session continued. */
function restartPrompt(ctx: StepCtx, run: Run, stage: StageContext): { restartPrompt: string } {
  return { restartPrompt: ctx.cfg.emit("restart-prompt", run, { stage }) };
}

/**
 * Where a step's sandbox comes from: the one it had when an Orchestrator restart re-attached it; the one the engine restored for it when the person replied (engine.ts resumeWait);
 * else, for a step of the Stage a wait's reply resumes, the wait's snapshot (a retry, or a restore the engine could not
 * make); else a fresh sandbox.
 */
export function sandboxEntry(run: Run, step: Step): SandboxEntryOptions {
  const waitReplied = !step.follow_up_id && waitReplyForStage(run.wait_snapshot_id, run.feedback, step.state) !== null;
  // An Orchestrator restart re-attached the step: its sandbox is the one it had, restored only if a wait's reply restored it.
  if (step.sandbox_id && step.reattaches.length > 0)
    return { reattach: { sandbox: step.sandbox_id, restored: waitReplied } };
  if (step.sandbox_id) return { adopt: step.sandbox_id };
  if (waitReplied && run.wait_snapshot_id) return { restoreFrom: run.wait_snapshot_id };
  return {};
}

/** Serialize a Worker wait request with its snapshot reference for the step outcome record. */
export function waitStepOutcome(wait: WaitRequest, snapshotId: string): WaitRequest & { snapshot_id: string } {
  return { ...wait, snapshot_id: snapshotId };
}

/**
 * A stage that only reads: triage, plan and a plain stage. Its sandbox holds the ticket and the repository (the run's head
 * when it has one, else the base branch) and the Worker writes its result from them.
 */
async function doRead(
  ctx: StepCtx,
  run: Run,
  step: Step,
  extra: (run: Run) => Promise<Dict>,
  entry?: SandboxEntryOptions,
): Promise<Dict> {
  const ws = ctx.pushBroker.workspace(run);
  await ws.checkout(run.head_sha ?? (await freshBase(ws)));
  return AgentSandbox.use(
    ctx,
    run,
    step,
    async (sb) => {
      if (await sb.needsInputs())
        await sb.loadInputs(ws, { "ticket.json": await ticket(ctx, run), ...(await extra(run)) });
      const stage = stageContext(ctx, sb.assignment);
      const result = await sb.claude(firstPrompt(ctx, run, sb, stage), restartPrompt(ctx, run, stage));
      const turn = result.kind === "wait" ? result : ((await sb.completionGate(result.result)) ?? result);
      return turn.kind === "wait" ? waitStepOutcome(turn.wait, turn.snapshotId) : turn.result;
    },
    entry,
  );
}

export const doTriage = (ctx: StepCtx, run: Run, step: Step, entry?: SandboxEntryOptions): Promise<Dict> =>
  doRead(ctx, run, step, async () => ({}), entry);

export const doPlan = (ctx: StepCtx, run: Run, step: Step, entry?: SandboxEntryOptions): Promise<Dict> =>
  doRead(ctx, run, step, async (r) => ({ "deliverable.json": await deliverable(ctx, r) }), entry);

export const doStage = (ctx: StepCtx, run: Run, step: Step, entry?: SandboxEntryOptions): Promise<Dict> =>
  doRead(
    ctx,
    run,
    step,
    async (r) => ({
      "deliverable.json": await deliverable(ctx, r),
      "plan.json": r.plan || {},
    }),
    entry,
  );

async function doTransition(ctx: StepCtx, run: Run, step: Step, entry?: SandboxEntryOptions): Promise<Dict> {
  const blueprint = ctx.cfg.blueprint!;
  const stage = step.state === QUEUED_STATE ? null : stageOf(blueprint, step.state);
  const startingScope = step.role === SCOPE_START_ROLE;
  const starting = stage === null || startingScope;
  const routes = startingScope
    ? stage?.scopeStart?.routes
    : (stage?.routes ?? ctx.cfg.startTransitions(run.automation));
  if (!routes) throw new StepFailure("the Scope declares no start Transitions");
  const handoff = !starting && run.scope_handoff?.stage === stage.id ? run.scope_handoff : undefined;
  const finished = starting || handoff ? undefined : (await completedStageStep(ctx.db, step)).outcome!;
  const outputs = finished ? readStageOutputs(finished) : (handoff?.outputs ?? null);
  const assignment = assignmentFor(ctx.cfg, step.state, step.role);
  const workerPrompt = ctx.cfg.workers.get(assignment.worker!)?.prompt ?? "";
  const prompt = ctx.cfg.emit("transition-prompt", run, {
    stage: starting ? null : stage.id,
    workerPrompt,
    scope: startingScope ? stage?.id : undefined,
    scopeOutputs: starting ? [] : scopeOutputInstructions(blueprint, stage),
  });
  return AgentSandbox.use(
    ctx,
    run,
    step,
    async (sandbox) => {
      if (await sandbox.needsInputs()) {
        const workspace = ctx.pushBroker.workspace(run);
        await workspace.checkout(run.head_sha ?? (await freshBase(workspace)));
        await sandbox.loadInputs(workspace, {
          "ticket.json": await ticket(ctx, run),
          "transition.json": {
            stage: starting ? "start" : stage.id,
            outputs,
            ...(finished?.gates ? { gates: finished.gates } : {}),
            routes,
          },
        });
      }
      const turn = await sandbox.claude(prompt, { restartPrompt: prompt });
      if (turn.kind !== "result") throw new StepFailure("a Transition requires a choice");
      return turn.result;
    },
    entry,
  );
}

const FOLLOW_UP_REPO = "/workspace/.foreman-repo-before.tar";
const REPO_ARCHIVE = "tar --sort=name --format=gnu --mtime=@0 -C /workspace";

/**
 * What the repository holds, without git's own bookkeeping: HEAD, the staged and unstaged changes, and the untracked
 * files. Raw `.git` bytes would differ after a plain `git status`, which rewrites the index when files get new inodes.
 */
const REPO_FINGERPRINT = `(cd /workspace/repo 2>/dev/null && if [ -e .git ]; then
  git rev-parse HEAD 2>/dev/null || echo no-head
  git diff --cached --binary
  git diff --binary
  git ls-files -o --exclude-standard -z | xargs -0 -r sha256sum --
else ${REPO_ARCHIVE} -cf - repo; fi) | sha256sum | cut -c1-64`;

async function saveFollowUpRepo(ctx: StepCtx, step: Step, sandbox: AgentSandbox): Promise<string> {
  const saved = await sandbox.sh(
    `set -eu; ${REPO_ARCHIVE} -cf ${FOLLOW_UP_REPO} repo; printf '%s:' "$( ${REPO_FINGERPRINT} )"; sha256sum ${FOLLOW_UP_REPO}`,
  );
  const digest = /^[a-f0-9]{64}:[a-f0-9]{64}(?=\s)/.exec(saved.stdout)?.[0];
  if (saved.exitCode !== 0 || !digest) throw new StepFailure("could not save the repository before the follow-up");
  if (!(await ctx.db.updateStep(step.id, { follow_up_repo_digest: digest }))) {
    throw new Superseded(`step ${step.id} is no longer running`);
  }
  return digest;
}

async function restoreFollowUpRepo(sandbox: AgentSandbox, digest: string): Promise<boolean> {
  const [fingerprint, archive] = digest.split(":");
  const restored = await sandbox.sh(`
set -eu
discarded=no
if [ "$( ${REPO_FINGERPRINT} )" != "${fingerprint}" ]; then
  printf '%s  %s\n' ${archive} ${FOLLOW_UP_REPO} | sha256sum --status -c -
  rm -rf /workspace/repo
  tar -xf ${FOLLOW_UP_REPO} -C /workspace
  discarded=yes
fi
rm -f ${FOLLOW_UP_REPO}
printf '%s' "$discarded"`);
  if (restored.exitCode !== 0) throw new StepFailure("could not restore the repository after the follow-up");
  return restored.stdout === "yes";
}

async function doFollowUp(ctx: StepCtx, run: Run, step: Step, entry: SandboxEntryOptions): Promise<Dict> {
  const followUp = await ctx.db.getFollowUp(step.follow_up_id!);
  if (!followUp || followUp.run_id !== run.id) throw new StepFailure("the follow-up is missing");
  const blueprint = ctx.cfg.blueprint;
  if (!blueprint) throw new StepFailure("the factory has no Blueprint");
  const foreman = ctx.cfg.workers.get(blueprint.worker)!;
  const question = run.ticket.source === "question";
  const prompt = ctx.cfg.emit("foreman-reply-prompt", run, { workerPrompt: foreman.prompt, question });
  return AgentSandbox.use(
    ctx,
    run,
    step,
    async (sandbox) => {
      if (await sandbox.needsInputs()) {
        const { author, text: message } = followUp;
        const steps = await ctx.db.stepsForRun(run.id);
        const completed = steps.findLast(
          (prior) =>
            prior.state_seq === run.state_seq &&
            prior.status === "succeeded" &&
            prior.outcome &&
            waitStateOf(prior.outcome) === null &&
            !prior.follow_up_id,
        );
        const repo = await sandbox.sh("mkdir -p /workspace/repo");
        if (repo.exitCode !== 0) throw new StepFailure("could not prepare the Foreman's session directory");
        await sandbox.loadInputs(null, {
          "follow-up.json": {
            author,
            text: message,
            state: run.state,
            issue: redactJson(run.ticket, (text) => ctx.redactor.text(text)),
            outputs: completed ? readStageOutputs(completed.outcome!) : null,
          },
        });
      }
      if (entry?.reattach && step.agent_commands.length > 0 && !step.follow_up_repo_digest) {
        throw new StepFailure("the follow-up has no saved repository to restore");
      }
      const digest = step.follow_up_repo_digest ?? (await saveFollowUpRepo(ctx, step, sandbox));
      const turn = await sandbox.claude(prompt, { restartPrompt: prompt });
      if (turn.kind !== "result") throw new StepFailure("a Foreman follow-up must return a reply");
      const discarded = await restoreFollowUpRepo(sandbox, digest);
      const result = question ? { skill: "followup", reply: turn.result.reply } : turn.result;
      return discarded ? { ...result, repo_changes_discarded: true } : result;
    },
    entry,
  );
}

async function freshBase(ws: Workspace): Promise<string> {
  await ws.sync();
  return ws.baseSha();
}

export const COMMIT_AND_BUNDLE =
  "cd /workspace/repo && git add -A && " +
  '(git diff --cached --quiet || git commit --no-verify -q -m "$STEP_COMMIT_MESSAGE") && ' +
  'if [ "$(git rev-parse HEAD)" = "$STEP_START_SHA" ]; then echo NO_CHANGES; else ' +
  'git bundle create /workspace/.factory/out.bundle "$STEP_START_SHA..HEAD" && echo BUNDLED; fi';

/** Seconds a `--continue` round needs at least: Claude Code's minimum plus the margin `claude()` keeps. */
const ROUND_MIN_S = 420;

/** The run's attachments. The first IMPLEMENT step takes every due stake that is not suspended or stuck; later steps reuse them. */
async function runAttachments(ctx: StepCtx, run: Run, step: Step): Promise<Array<StakeAttachment>> {
  await ensureCurrent(ctx, step);
  const redact = (text: string) => ctx.redactor.text(text);
  const stakes = [...ctx.cfg.stakes.values()].flatMap((s) =>
    s.suspended
      ? []
      : [
          {
            name: s.name,
            rule: redact(s.rule),
            check: redactStakeCheck(s.check, redact),
            content_hash: stakeContentHash(s),
          },
        ],
  );
  return ctx.db.attachStakes(run, stakes, ctx.cfg.scheduler, new Date(clock(ctx.clock).now()));
}

export interface DoneCheckRound {
  round: number;
  exit_code: number;
}

export interface DoneCheckFailure {
  exitCode: number;
  output: string;
}

export interface DoneCheckSummary {
  command: string;
  rounds: Array<DoneCheckRound>;
  failing: DoneCheckFailure | null;
}

/** Explicit outcome of an implement Stage step. */
export type ImplementOutcome =
  | { kind: "wait"; wait: WaitRequest; snapshotId: string }
  | { kind: "no_changes"; implement: Dict; doneCheck: DoneCheckSummary | null }
  | { kind: "policy_rejected"; reason: string; implement: Dict; doneCheck: DoneCheckSummary | null }
  | {
      kind: "check_failed";
      headSha: string;
      branch: string;
      reason: string;
      implement: Dict;
      doneCheck: DoneCheckSummary;
    }
  | {
      kind: "blocked";
      headSha: string;
      branch: string;
      reason: string;
      implement: Dict;
      doneCheck: DoneCheckSummary | null;
    }
  | {
      kind: "bundled";
      headSha: string;
      branch: string;
      reason: string;
      implement: Dict;
      doneCheck: DoneCheckSummary | null;
    };

type SandboxImplementResult =
  | { kind: "wait"; wait: WaitRequest; snapshotId: string }
  | { kind: "no_changes"; implement: Dict; doneCheck: DoneCheckSummary | null }
  /** The Orchestrator that ran the step before an Orchestrator restart already pushed this sandbox's commit as the run's head. */
  | { kind: "pushed"; implement: Dict; doneCheck: DoneCheckSummary | null; head: string }
  | { kind: "bundled"; implement: Dict; bundle: Buffer; doneCheck: DoneCheckSummary | null };

function doneCheckField(doneCheck: DoneCheckSummary | null): Dict {
  if (doneCheck === null) return {};
  return {
    done_check: {
      command: doneCheck.command,
      rounds: doneCheck.rounds,
      ...(doneCheck.failing !== null ? { output: tail(doneCheck.failing.output.trim(), 300) } : {}),
    },
  };
}

/** The verification command of a goal-rounds step whose push happened before an Orchestrator restart: it runs once, at the pushed head. */
async function pushedDoneCheck(sb: AgentSandbox, command: string): Promise<DoneCheckSummary> {
  const checkResult = await sb.doneCheck(command);
  return {
    command,
    rounds: [{ round: 1, exit_code: checkResult.exitCode }],
    failing: checkResult.exitCode === 0 ? null : checkResult,
  };
}

/** Serialize an ImplementOutcome into the step outcome JSON stored in Postgres and consumed by Engine.onImplement. */
export function serializeImplementOutcome(outcome: ImplementOutcome): Dict {
  switch (outcome.kind) {
    case "wait":
      return waitStepOutcome(outcome.wait, outcome.snapshotId);
    case "no_changes":
      return {
        ok: false,
        reason: "the coder made no changes",
        implement: outcome.implement,
        ...doneCheckField(outcome.doneCheck),
      };
    case "policy_rejected":
      return { ok: false, reason: outcome.reason, implement: outcome.implement, ...doneCheckField(outcome.doneCheck) };
    case "check_failed":
    case "blocked":
      return {
        ok: false,
        head_sha: outcome.headSha,
        branch: outcome.branch,
        reason: outcome.reason,
        implement: outcome.implement,
        ...doneCheckField(outcome.doneCheck),
      };
    case "bundled":
      return {
        ok: true,
        head_sha: outcome.headSha,
        branch: outcome.branch,
        reason: outcome.reason,
        implement: outcome.implement,
        ...doneCheckField(outcome.doneCheck),
      };
  }
}

/**
 * The head an earlier Orchestrator already pushed for this re-attached step, or null. The step's commit and bundle were made
 * and the run's recorded head is that commit: the sandbox holds the bundle, a clean tree, and a HEAD equal to a fresh read of
 * the run's head. Without the bundle, a HEAD that equals the run's head is the head the step started from, and the agent
 * changed nothing. It is the commit-and-bundle's `start` that the branch has moved past, so only this check tells the two apart.
 */
async function alreadyPushed(ctx: StepCtx, run: Run, sb: AgentSandbox): Promise<string | null> {
  const read = await sb.sh(
    'cd /workspace/repo && test -f /workspace/.factory/out.bundle && status=$(git status --porcelain) && test -z "$status" && git rev-parse HEAD',
  );
  const head = read.exitCode === 0 ? read.stdout.trim() : "";
  if (head === "") return null;
  const recorded = (await ctx.db.getRun(run.id))?.head_sha;
  return recorded === head ? head : null;
}

export async function runImplement(
  ctx: StepCtx,
  run: Run,
  step: Step,
  entry?: SandboxEntryOptions,
): Promise<ImplementOutcome> {
  const attachments = await runAttachments(ctx, run, step);
  const enforced = attachments.filter((a) => a.kind === "enforced").map((a) => ({ stake: a.stake, rule: a.rule }));
  const ws = ctx.pushBroker.workspace(run);
  const start = await ctx.pushBroker.fenced(run.id, fenceOf(step), () => ws.checkoutWorkBranch());
  const d = await deliverable(ctx, run);
  // The verification command is a goal loop only in a stage that asks for goal-rounds.
  const check = stageOf(ctx.cfg.blueprint!, step.state).goalRounds ? doneCheckCommand(d) : null;
  const inputs: Dict = {
    "ticket.json": await ticket(ctx, run),
    "deliverable.json": d,
    "plan.json": run.plan || {},
  };

  const sandboxResult = await AgentSandbox.use(
    ctx,
    run,
    step,
    async (sb): Promise<SandboxImplementResult> => {
      if (await sb.needsInputs()) await sb.loadInputs(ws, inputs);
      const stage = stageContext(ctx, sb.assignment, { verification: d.verification ?? null, enforced });
      let turn = await sb.claude(firstPrompt(ctx, run, sb, stage), restartPrompt(ctx, run, stage));
      if (turn.kind === "wait") return turn;

      let implement = turn.result;
      // A re-attached step whose push already happened ends here: no goal round runs beside the pushed head.
      const pushedHead = sb.reattached ? await alreadyPushed(ctx, run, sb) : null;
      if (pushedHead !== null) {
        log.info(
          `step ${step.id}: its commit ${pushedHead} was pushed before the Orchestrator restart; recorded as bundled`,
        );
        // A goal-rounds step's verification command still runs once at the pushed head, with no agent turn: a failing check
        // fails the step as it does when no Orchestrator restart happened.
        const pushedCheck = check === null ? null : await pushedDoneCheck(sb, check);
        return { kind: "pushed", implement, doneCheck: pushedCheck, head: pushedHead };
      }

      let doneCheck: DoneCheckSummary | null = null;
      if (check !== null) {
        // The goal loop: continue the session while the verification command fails, up to max_goal_rounds sessions.
        const of = ctx.cfg.limit("max_goal_rounds");
        const rounds: Array<DoneCheckRound> = [];
        let failing: DoneCheckFailure | null = null;
        for (let round = 1; ; round++) {
          const checkResult = await sb.doneCheck(check);
          rounds.push({ round, exit_code: checkResult.exitCode });
          failing = checkResult.exitCode === 0 ? null : checkResult;
          if (failing === null || implement.status === "blocked" || round >= of || sb.remainingS() < ROUND_MIN_S) break;
          const prompt = ctx.cfg.emit("goal-round-prompt", run, {
            stage,
            check: { command: check, exitCode: checkResult.exitCode, output: checkResult.output, round: round + 1, of },
          });
          turn = await sb.claude(prompt, { round: round + 1, ...restartPrompt(ctx, run, stage) });
          if (turn.kind === "wait") return turn;
          implement = turn.result;
        }
        doneCheck = { command: check, rounds, failing };
      }

      const gate = await sb.completionGate(implement);
      if (gate) return gate;
      const commitResult = await sb.sh(COMMIT_AND_BUNDLE, {
        STEP_COMMIT_MESSAGE: cut(implement.commit_message, 500),
        STEP_START_SHA: start,
        ...ctx.cfg.gitAuthorEnv,
      });
      if (commitResult.exitCode !== 0) {
        throw new StepFailure(`could not commit the agent's changes: ${tail(commitResult.stderr, 400)}`);
      }
      if (commitResult.stdout.includes("NO_CHANGES")) {
        return { kind: "no_changes", implement, doneCheck };
      }
      const bundle = await sb.fetch("/workspace/.factory/out.bundle");
      if (!bundle || bundle.length === 0) throw new StepFailure("bundle missing after commit");
      return { kind: "bundled", implement, bundle, doneCheck };
    },
    entry,
  );

  if (sandboxResult.kind === "wait" || sandboxResult.kind === "no_changes") {
    return sandboxResult;
  }

  const { implement, doneCheck } = sandboxResult;
  let head: string;
  if (sandboxResult.kind === "pushed") head = sandboxResult.head;
  else {
    const { bundle } = sandboxResult;
    try {
      // The apply, the push, and the run's head update with its pushed event happen under the push lock, fenced to this step.
      head = await ctx.pushBroker.fenced(run.id, fenceOf(step), async () => {
        // Shutdown waits for this step to record its end after the push (PushBroker.awaitingEnd).
        ctx.pushBroker.awaitingEnd(step.id);
        const sha = await ws.applyBundle(bundle, start);
        const baseSha = run.base_sha ?? (run.branch ? await ws.mergeBase(sha) : start);
        await ws.push(sha);
        await ctx.db.updateRun(
          run.id,
          { head_sha: sha, branch: ws.branch, ...(run.base_sha ? {} : { base_sha: baseSha }) },
          [pushedEvent(ws.branch, sha)],
        );
        return sha;
      });
    } catch (error) {
      if (error instanceof PolicyError) {
        return { kind: "policy_rejected", reason: `policy: ${error.message}`, implement, doneCheck };
      }
      throw error;
    }
  }

  if (implement.status === "blocked") {
    return {
      kind: "blocked",
      headSha: head,
      branch: ws.branch,
      reason: implement.notes || implement.summary,
      implement,
      doneCheck,
    };
  }
  if (doneCheck !== null && doneCheck.failing !== null) {
    const failing = doneCheck.failing;
    const reason = `done check \`${doneCheck.command}\` still exits ${failing.exitCode} after ${doneCheck.rounds.length} round(s): ${tail(failing.output.trim(), 300)}`;
    return {
      kind: "check_failed",
      headSha: head,
      branch: ws.branch,
      reason,
      implement,
      doneCheck,
    };
  }
  return {
    kind: "bundled",
    headSha: head,
    branch: ws.branch,
    reason: implement.notes || implement.summary,
    implement,
    doneCheck,
  };
}

export async function doImplement(ctx: StepCtx, run: Run, step: Step, entry?: SandboxEntryOptions): Promise<Dict> {
  return serializeImplementOutcome(await runImplement(ctx, run, step, entry));
}

/** The exit code of the factory test command, kept beside its output (see DONE_CHECK_EXIT). */
const TEST_COMMAND_EXIT = "/workspace/.factory/evidence/test-command-exit.txt";

const MEDIA = [".png", ".jpg", ".jpeg", ".webm", ".mp4"];

/**
 * Runs the factory test command in /workspace/repo: its output goes to the evidence folder, its exit code to TEST_COMMAND_EXIT.
 * The exit-code file is removed first, so a run that never finishes leaves no code behind for a later read to take as its own.
 */
async function runTestCommand(sb: AgentSandbox, command: string): Promise<number> {
  const r = await sb.sh(
    `rm -f ${TEST_COMMAND_EXIT}; cd /workspace/repo && (${command}) > /workspace/.factory/evidence/test-command-output.txt 2>&1; ` +
      `code=$?; echo $code > ${TEST_COMMAND_EXIT}; exit $code`,
    null,
    900,
  );
  return r.exitCode;
}

export async function doVerify(ctx: StepCtx, run: Run, step: Step, entry?: SandboxEntryOptions): Promise<Dict> {
  const ws = ctx.pushBroker.workspace(run);
  const head = run.head_sha!;
  await ws.checkout(head);
  const base = await ws.mergeBase(head);
  const nameStatus = await ws.nameStatus(base, head);
  const found = tamper.findings(nameStatus, await ws.diff(base, head));
  // A commit that landed outside the implement push (an external commit) is checked here, so no head is delivered unchecked.
  const protectedHits = await ws.protectedViolations(head);
  const context = {
    base_sha: base,
    head_sha: head,
    changed_files: nameStatus.map(([s, p]) => ({ status: s, path: p })),
    factory_tamper_findings: found,
    test_command: ctx.cfg.testCommand,
  };
  const evidenceDir = runDir(ctx, run.id, "evidence", step.id);
  const d = await deliverable(ctx, run);
  const check = doneCheckCommand(d);
  const assignment = assignmentFor(ctx.cfg, step.state);
  let testExit = null as number | null;
  let checkExit = null as number | null;
  let shadowReview: ShadowReviewResult | null = null;
  const stored: Array<string> = [];
  const outcome = await AgentSandbox.use(
    ctx,
    run,
    step,
    async (sb): Promise<StepAgentOutcome> => {
      if (await sb.needsInputs()) {
        await sb.loadInputs(ws, {
          "ticket.json": await ticket(ctx, run),
          "deliverable.json": d,
          "plan.json": run.plan || {},
          "verify-context.json": context,
        });
      }
      // A re-attached step whose agent already began ran these checks before it: their exit codes are read, not run again
      // beside the agent, which may still work and read their output. A code that is missing is settled after the agent's turn.
      const began = sb.agentBegan();
      if (ctx.cfg.testCommand) {
        testExit = began ? await sb.recordedExit(TEST_COMMAND_EXIT) : await runTestCommand(sb, ctx.cfg.testCommand);
      }
      if (check !== null) {
        checkExit = began ? await sb.recordedExit(DONE_CHECK_EXIT) : (await sb.doneCheck(check)).exitCode;
      }
      const stage = stageContext(ctx, sb.assignment);
      const turn = await sb.claude(firstPrompt(ctx, run, sb, stage), restartPrompt(ctx, run, stage));
      if (turn.kind === "wait") return turn;
      // A check whose code was missing runs now, after the agent's turn has ended: the verdict never drops a check.
      if (ctx.cfg.testCommand && testExit === null) testExit = await runTestCommand(sb, ctx.cfg.testCommand);
      if (check !== null && checkExit === null) checkExit = (await sb.doneCheck(check)).exitCode;
      const gate = await sb.completionGate(turn.result);
      if (gate) return gate;
      const verdict = turn.result;
      const files = new Map<string, string>([
        ["test-command-output.txt", "/workspace/.factory/evidence/test-command-output.txt"],
        ["done-check-output.txt", DONE_CHECK_OUTPUT],
      ]);
      for (const ev of get(verdict, "evidence", []) as Array<Dict>)
        files.set(basename(ev.path), "/workspace/" + ev.path);
      for (const [name, path] of files) {
        let data: Buffer | null = await sb.fetch(path);
        if (data === null) continue;
        if (!MEDIA.some((ext) => name.toLowerCase().endsWith(ext))) data = ctx.redactor.bytes(data);
        const local = join(evidenceDir, name);
        writeFileSync(local, data);
        stored.push(local);
      }
      const reviewCfg = ctx.cfg.codeReview;
      if (reviewCfg?.enabled) {
        try {
          shadowReview = await runOcrReview(sb, {
            cfg: reviewCfg,
            baseSha: base,
            headSha: head,
            changedFiles: nameStatus.map(([, p]) => p),
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          log.warning(`step ${step.id}: shadow code review failed: ${cut(ctx.redactor.text(msg), 300)}`);
          shadowReview = {
            mode: reviewCfg.mode,
            provider: reviewCfg.provider,
            model: reviewCfg.model,
            status: "error",
            verdict: "error",
            summary: `shadow review crashed: ${cut(msg, 200)}`,
            checks: [],
            batches: [],
            duration_s: 0,
            total_tokens: 0,
            error: cut(msg, 500),
          };
        }
      }
      return { kind: "result", result: verdict };
    },
    entry,
  );
  if (outcome.kind === "wait") return waitStepOutcome(outcome.wait, outcome.snapshotId);
  const verdict = outcome.result;
  await ctx.db.updateStep(step.id, { evidence: stored });
  // The factory's facts override the agent where they disagree.
  let reasons: Array<string> = [...(verdict.tamper_reasons || [])];
  if (found.length > 0) {
    verdict.tamper_check = "suspicious";
    reasons = [...reasons, ...found.map((f) => `factory: ${f}`)];
  }
  verdict.tamper_reasons = reasons;
  const checks: Array<Dict> = verdict.checks;
  if (testExit !== null) {
    checks.push({
      name: "factory test command",
      result: testExit === 0 ? "pass" : "fail",
      detail: `\`${ctx.cfg.testCommand}\` exited ${testExit}`,
    });
    if (testExit !== 0) verdict.verdict = "fail";
  }
  if (checkExit !== null) {
    checks.push({
      name: "factory done check",
      result: checkExit === 0 ? "pass" : "fail",
      detail: `\`${check}\` exited ${checkExit}`,
    });
    if (checkExit !== 0) verdict.verdict = "fail";
  }
  for (const violation of headBindingViolations(verdict.commit_sha, head)) {
    checks.push({ name: "commit", result: "fail", detail: violation });
    verdict.verdict = "fail";
  }
  if (protectedHits.length > 0) {
    checks.push({
      name: "protected paths",
      result: "fail",
      detail: `change touches protected paths: ${protectedHits.join(", ")}`,
    });
    verdict.summary = `${verdict.summary ? `${verdict.summary} ` : ""}[protected paths: ${protectedHits.join(", ")}]`;
    verdict.verdict = "fail";
  }
  verdict.commit_sha = head;
  if (tamperViolations(found, verdict.tamper_check).length > 0) verdict.verdict = "fail";
  verdict.model = assignment.model;
  verdict.step_id = step.id;
  verdict.evidence_files = stored;
  if (shadowReview !== null) {
    const redactedShadow = redactJson(shadowReview, (text) => ctx.redactor.text(text)) as ShadowReviewResult;
    const shadowPath = runDir(ctx, run.id, "shadow-review", `${step.id}.json`);
    writeFileSync(
      shadowPath,
      JSON.stringify(
        {
          run_id: run.id,
          step_id: step.id,
          head_sha: head,
          primary_verdict: verdict.verdict,
          shadow_review: redactedShadow,
        },
        null,
        2,
      ),
    );
    verdict.shadow_review = redactedShadow;
    if (redactedShadow.mode === "enforce" && redactedShadow.verdict === "fail") {
      for (const c of redactedShadow.checks) {
        if (c.result === "fail") checks.push(c);
      }
      verdict.verdict = "fail";
    }
  }
  return verdict;
}

/**
 * The redacted transcript of the coder's work on the run's head: the coder Steps of the attempt that produced it. A Gate or
 * a Question ends a Step and the reply resumes the Stage in a new Step, so the attempt is the final succeeded coder Step and
 * the Steps before it that asked and were answered: in the same Stage, which the run resumed from its wait by a reply and
 * not by a Rewind, Rerun or Continue. The run's state history says how each wait ended. Any other earlier Step belongs to an
 * earlier attempt.
 */
async function implementTranscript(run: Run, steps: Array<Step>, states: Array<RunState>): Promise<string> {
  const coders = steps
    .filter((step) => step.role === "coder" && step.status === "succeeded")
    .sort((first, second) => first.state_seq - second.state_seq || first.try - second.try);
  // The history ends at the run's current state_seq.
  const stateAt = (seq: number): RunState | undefined => states[states.length - 1 - (run.state_seq - seq)];
  const answeredBy = (asking: Step, resumed: Step): boolean =>
    asking.state === resumed.state &&
    resumed.state_seq === asking.state_seq + 2 &&
    stateAt(asking.state_seq + 1)?.state === waitStateOf(asking.outcome) &&
    isWaitReplyReason(stateAt(resumed.state_seq)?.reason ?? null);
  const attemptEndingAt = (final: Step, earlier: Array<Step>): Array<Step> => {
    const asking = earlier.at(-1);
    return asking !== undefined && answeredBy(asking, final)
      ? [...attemptEndingAt(asking, earlier.slice(0, -1)), final]
      : [final];
  };
  const final = coders.at(-1);
  const attempt = final === undefined ? [] : attemptEndingAt(final, coders.slice(0, -1));
  const hasTranscript = (step: Step) =>
    (step.transcripts ?? []).some((path) => path.endsWith(".jsonl") && isFile(path));
  if (attempt.length === 0 || !attempt.every(hasTranscript))
    throw new StepFailure("GRADE: the run has no implement transcript");
  return readSessionTranscript(attempt);
}

/** What the factory saw when it ran a stake's command check. */
interface StakeCommand {
  exit_code: number;
  output: string;
}

/** Check the grader's result against the run's unaided attachments: exactly one result each. */
function gradesFor(
  result: Dict,
  unaided: Array<StakeAttachment>,
  commands: Map<string, StakeCommand>,
): Array<StakeGrade> {
  const grades = result.grades as Array<StakeGrade>;
  const names = unaided.map((a) => a.stake).sort(codepointCompare);
  const given = grades.map((g) => g.stake).sort(codepointCompare);
  if (given.length !== names.length || given.some((g, i) => g !== names[i])) {
    throw new StepFailure(`grade: expected one result each for ${names.join(", ")}; got ${given.join(", ")}`);
  }
  return grades.map((g) => {
    const command = commands.get(g.stake);
    if (command === undefined) {
      if (g.grade === "again" && g.cited_lines.length === 0)
        throw new StepFailure(`grade: ${g.stake}: a criterion violation needs cited lines`);
      return g;
    }
    // The factory's exit code decides a command check, in both directions.
    if (command.exit_code === 0) {
      if (g.grade === "again")
        throw new StepFailure(`grade: ${g.stake}: the command check passed, so its grade cannot be again`);
      return g;
    }
    if (g.grade === "again") return g;
    return {
      ...g,
      grade: "again",
      violation_count: 1,
      cited_lines: [],
      reason: `The command check exited ${command.exit_code}.`,
    };
  });
}

/** GRADE: grade the run's unaided attachments against its change. The grades go on the attachments. */
export async function doGrade(ctx: StepCtx, run: Run, step: Step): Promise<Dict> {
  const unaided = (await ctx.db.attachmentsForRun(run.id)).filter((a) => a.kind === "unaided");
  if (unaided.length === 0) throw new StepFailure("GRADE: the run has no unaided attachment");
  const ws = ctx.pushBroker.workspace(run);
  const head = run.head_sha!;
  await ws.checkout(head);
  const base = await ws.mergeBase(head);
  const diff = ctx.redactor.text(await ws.diff(base, head));
  const transcript = await implementTranscript(run, await ctx.db.stepsForRun(run.id), await ctx.db.states(run.id));
  const evidenceDir = runDir(ctx, run.id, "evidence", step.id);
  const commands = new Map<string, StakeCommand>();
  const result = await AgentSandbox.use(ctx, run, step, async (sb) => {
    await sb.loadInputs(ws, {});
    const stored: Array<string> = [];
    for (const [i, a] of unaided.entries()) {
      if (typeof a.stake_check === "string") continue;
      const c = await sb.stakeCheck(a.stake_check.run, head, i);
      commands.set(a.stake, { exit_code: c.exitCode, output: tail(c.output, 3000) });
      const local = join(evidenceDir, `stake-check-${encodeURIComponent(a.stake)}.txt`);
      writeFileSync(local, c.output);
      stored.push(local);
    }
    await ctx.db.updateStep(step.id, { evidence: stored });
    await sb.restoreRepo(head);
    await sb.putInputs({
      "grade-context.json": jsonIndent({
        base_sha: base,
        head_sha: head,
        attachments: unaided.map((a) => ({
          stake: a.stake,
          rule: a.rule,
          check: a.stake_check,
          command: commands.get(a.stake) ?? null,
        })),
      }),
      "change.diff": diff,
      "implement-transcript.jsonl": transcript,
    });
    const turn = await sb.claude(ctx.cfg.emit("grading-prompt", run, {}));
    if (turn.kind === "wait") throw new StepFailure("grade: wait requests are not allowed in GRADE");
    return turn.result;
  });
  const grades = redactJson(gradesFor(result, unaided, commands), (text) =>
    ctx.redactor.text(text),
  ) as Array<StakeGrade>;
  if (!(await ctx.db.recordGrades(run, grades))) throw new Superseded(`run ${run.id} left GRADE`);
  return { commit_sha: head, grades };
}

/** The PR description: plan, verdict, checks, evidence links and the test output tail; redacted. */
export function prBody(
  ctx: StepCtx,
  run: Run,
  evidenceBranch: string | null,
  evidenceNames: Array<string>,
  lapses: Array<Lapse>,
): string {
  const testOut = ((run.verdict?.evidence_files ?? []) as Array<string>).find((p) =>
    p.endsWith("test-command-output.txt"),
  );
  const body = ctx.cfg.emit("pr-body", run, {
    evidenceBranch,
    evidenceNames,
    testOutput: testOut && isFile(testOut) ? readFileSync(testOut).toString("utf8") : "",
    lapses,
  });
  return ctx.redactor.text(body);
}

export async function doOpenPr(ctx: StepCtx, run: Run, step: Step): Promise<Dict> {
  if (run.pr?.awaiting_merge && !ctx.cfg.mergeEnabled)
    return { merge_error: "Merge authorization was removed while delivery was pending" };
  const prior = ctx.cfg.mergeEnabled ? await previousMerge(ctx, run) : null;
  if (prior) {
    if ("merge_commit_sha" in prior && prior.merge_commit_sha) await finishDelivery(ctx, run, step);
    return prior;
  }
  const ws = ctx.pushBroker.workspace(run);
  await ws.sync();
  const remote = await ws.remoteBranchSha();
  const v: Dict = run.verdict || {};
  if (v.verdict !== "pass" || v.commit_sha !== run.head_sha || remote !== run.head_sha) {
    return {
      invalidated: true,
      remote_sha: remote,
      reason: `verdict is for ${pythonStr(v.commit_sha)}, branch head is ${pythonStr(remote)}`,
    };
  }
  await ensureCurrent(ctx, step);
  if (ctx.cfg.mergeEnabled && run.pr?.merge_action && run.pr.head_sha === run.head_sha && run.pr.awaiting_merge)
    return finishMerge(ctx, run, step, run.pr.ci);
  const evidence = new Map<string, Buffer>();
  for (const p of get(v, "evidence_files", []) as Array<string>)
    if (isFile(p)) evidence.set(basename(p), readFileSync(p));
  const lapses = (await ctx.db.attachmentsForRun(run.id))
    .filter((a) => a.grade === "again")
    .map((a) => ({ stake: a.stake, violation_count: a.violation_count!, reason: a.reason! }));
  const repo = ctx.cfg.currentTargetRepo;
  const owner = repo.split("/")[0]!;
  const title = ctx.redactor.text(`${run.ticket.title} (factory #${run.ticket.number})`);
  // The evidence push and the PR write happen under the push lock, fenced to this step.
  const { pr, existing } = await ctx.pushBroker.fenced(run.id, fenceOf(step), async () => {
    // Shutdown waits for this step to record its end after the push (PushBroker.awaitingEnd).
    ctx.pushBroker.awaitingEnd(step.id);
    const evidenceBranch = await ws.pushEvidence(evidence);
    const body = prBody(ctx, run, evidenceBranch, [...evidence.keys()].sort(codepointCompare), lapses);
    const onBranch: Array<Dict> = await ctx.gh.json("GET", `/repos/${repo}/pulls`, {
      params: { head: `${owner}:${ws.branch}`, state: "all" },
    });
    // A PR closed without merging is over: its head may have been force-pushed, which GitHub will not reopen, so the
    // change gets a new PR. An open PR (a retry or a restart) or a merged one (the change already landed) is reused.
    const existing = onBranch.find((p) => p.state === "open") ?? onBranch.find((p) => p.merged_at);
    let pr: Dict;
    if (existing) {
      pr = await ctx.gh.json("PATCH", `/repos/${repo}/pulls/${existing.number}`, { json: { body, title } });
    } else {
      pr = await ctx.gh.json("POST", `/repos/${repo}/pulls`, {
        json: { title, head: ws.branch, base: ctx.cfg.baseBranch, body },
      });
    }
    return { pr, existing };
  });
  // The PR carries the routing label(s) that started the run: the issue's labels that are in
  // the automation's `labels` filter (adding a label the PR already has is a no-op).
  const filterLabels = ctx.cfg.routingLabels(run.automation);
  const routing = ((run.ticket.labels ?? []) as Array<string>).filter((x) => filterLabels.includes(x));
  if (routing.length > 0)
    await ctx.gh.json("POST", `/repos/${repo}/issues/${pr.number}/labels`, { json: { labels: routing } });
  if (!existing) {
    // GitHub timestamps have one-second resolution; post the link comment in a later second
    // than the PR so the issue's history orders them correctly.
    await clock(ctx.clock).sleep(1500);
  }
  const info = {
    ...(run.pr?.merge_action ? { merge_action: run.pr.merge_action, merge_version: run.pr.merge_version } : {}),
    url: pr.html_url,
    number: pr.number,
    branch: ws.branch,
    head_sha: run.head_sha,
    merged_at: pr.merged_at ?? null,
    ci: "pending",
    done: false,
  };
  await ctx.db.updateRun(run.id, { pr: info }, [pullRequestOpenedEvent(pr.number, pr.html_url)]);
  // The push and the PR are recorded: shutdown stops waiting for this step now, not after the checks, which can take minutes.
  ctx.pushBroker.endRecorded(step.id);
  try {
    await ctx.intake.comment(
      run.issue_ref,
      `${run.id}:pr`,
      ctx.redactor.text(ctx.cfg.emit("pr-opened", { ...run, pr: info }, {})),
    );
  } catch (error) {
    // The PR exists: a link the Code host refuses for good must not fail the step and escalate the run.
    if (!(error instanceof CommentRejectedError)) throw error;
    const reason = ctx.redactor.text(error.message);
    log.warning(`run ${run.id}: the pull request comment was refused for good: ${reason}`);
    await ctx.db.recordCommentDelivery(step, { output: "pr-opened", reason });
  }
  const [ci, detail] = ctx.cfg.waitForChecks
    ? await waitForChecks(ctx, run.head_sha!)
    : (["none", []] as [string, Array<Dict>]);
  if (ci !== "failure" && run.pr?.merge_action && ctx.cfg.mergeEnabled) {
    await ctx.pushBroker.fenced(run.id, fenceOf(step), () =>
      ctx.db.updateRun(run.id, { pr: { ...info, ci, awaiting_merge: true } }),
    );
    return finishMerge(ctx, run, step, ci);
  }
  if (ci !== "failure") await scheduleStakes(ctx, run, step);
  return { pr_url: pr.html_url, pr_number: pr.number, ci, ci_detail: detail };
}

async function finishDelivery(ctx: StepCtx, run: Run, step: Step) {
  if (ctx.cfg.riskReview && run.ticket.source === "github") {
    const ticket = await ctx.intake.get(run.issue_ref);
    if (ticket.number !== run.ticket.number || ticket.source !== "github" || ticket.ref !== run.issue_ref)
      throw new StepFailure("Delivery ticket identity changed");
    const path = `/repos/${ticket.repo}/issues/${ticket.number}`;
    await ctx.pushBroker.fenced(run.id, fenceOf(step), async () => {
      const issue = await ctx.gh.json("GET", path);
      if (issue.number !== run.ticket.number || issue.pull_request) throw new StepFailure("Unexpected delivery ticket");
      if (issue.state === "open")
        await ctx.gh.json("PATCH", path, { json: { state: "closed", state_reason: "completed" } });
      if ((await ctx.gh.json("GET", path)).state !== "closed")
        throw new StepFailure("Merge confirmed but ticket closure is pending");
    });
  }
  await scheduleStakes(ctx, run, step);
}

async function finishMerge(ctx: StepCtx, run: Run, step: Step, ci: string): Promise<Dict> {
  const result = await mergePull(ctx, step);
  if ("merge_pending" in result && result.merge_pending)
    return { ...result, recheck_at: clock(ctx.clock).now() + ctx.cfg.pollIntervalS * 1000 };
  if ("merge_commit_sha" in result && result.merge_commit_sha) await finishDelivery(ctx, run, step);
  return { ci, ...result };
}

/**
 * The run's change reached its PR: move the schedule of each stake it carried, once per run. An enforced attachment
 * passes its learning or relearning step as Good; an unaided attachment moves its stake by its grade.
 */
async function scheduleStakes(ctx: StepCtx, run: Run, step: Step): Promise<void> {
  const settings = ctx.cfg.scheduler;
  const at = new Date(clock(ctx.clock).now());
  const moved = await ctx.db.scheduleStakes({ id: run.id, state_seq: step.state_seq }, at, (s, a) => {
    const grade = a.kind === "enforced" ? "good" : a.grade;
    return grade === null ? s : schedule.next(s, grade, settings, at);
  });
  if (!moved) throw new Superseded(`run ${run.id} left OPEN_PR`);
}

/** The last lines of each failed job's log that a fix attempt gets. */
const CI_LOG_TAIL_LINES = 200;

/**
 * One failed workflow run, with the redacted tail of each failed job's log. The core holds the GitHub App token and the
 * coder's sandbox holds none, so a fix attempt can only see what failed if the log comes through here.
 */
async function failedRunDetail(ctx: StepCtx, repo: string, run: Dict): Promise<Dict> {
  const base = { name: run.name, conclusion: run.conclusion, url: run.html_url };
  const jobs: Array<Dict> = [];
  try {
    for (let page = 1; ; page++) {
      const batch: Array<Dict> = (
        await ctx.gh.json("GET", `/repos/${repo}/actions/runs/${run.id}/jobs`, {
          params: { filter: "latest", per_page: 100, page },
        })
      ).jobs;
      jobs.push(...batch);
      if (batch.length < 100) break;
    }
  } catch (error) {
    return { ...base, log: logUnavailable(ctx, `the jobs of ${run.name}`, error) };
  }
  // Every concluded job that does not pass, as waitForChecks counts runs: a timed-out or cancelled job has a log too.
  const failed = jobs.filter((j) => j.conclusion && !["success", "neutral", "skipped"].includes(j.conclusion));
  if (failed.length === 0) return base;
  const logs = await Promise.all(
    failed.map(async (j) => {
      try {
        return ctx.redactor.text(
          (await ctx.gh.text(`/repos/${repo}/actions/jobs/${j.id}/logs`))
            .split("\n")
            .slice(-CI_LOG_TAIL_LINES)
            .join("\n"),
        );
      } catch (error) {
        return logUnavailable(ctx, `the log of ${j.name}`, error);
      }
    }),
  );
  return { ...base, log: logs.join("\n") };
}

/** The stand-in for a log GitHub would not give, with the reason redacted. The fix attempt still runs and sees that the log is missing. */
function logUnavailable(ctx: StepCtx, what: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `(${what} unavailable: ${cut(ctx.redactor.text(reason), 300)})`;
}

export async function waitForChecks(ctx: StepCtx, sha: string): Promise<[string, Array<Dict>]> {
  const repo = ctx.cfg.currentTargetRepo;
  const c = clock(ctx.clock);
  const deadline = c.now() + Math.max(300, ctx.cfg.timeoutS("OPEN_PR") - 300) * 1000;
  const firstSeen = c.now() + 180_000;
  while (c.now() < deadline) {
    // GitHub Actions workflow runs, not check runs: fine-grained tokens can read them (Actions: Read).
    const runs: Array<Dict> = (
      await ctx.gh.json("GET", `/repos/${repo}/actions/runs`, { params: { head_sha: sha, per_page: 100 } })
    ).workflow_runs;
    if (runs.length === 0 && c.now() > firstSeen) return ["none", []];
    if (runs.length > 0 && runs.every((r) => r.status === "completed")) {
      const bad = runs.filter((r) => !["success", "neutral", "skipped"].includes(r.conclusion));
      const detail = await Promise.all(bad.map((r) => failedRunDetail(ctx, repo, r)));
      return [bad.length > 0 ? "failure" : "success", detail];
    }
    await c.sleep(20_000);
  }
  return ["timeout", []];
}

export type Handler = (ctx: StepCtx, run: Run, step: Step, entry?: SandboxEntryOptions) => Promise<Dict>;

/** The handler of each kind of result a stage writes. */
export const STAGE_HANDLERS: Readonly<Record<string, Handler>> = {
  triage: doTriage,
  plan: doPlan,
  implement: doImplement,
  verify: doVerify,
  stage: doStage,
};

/** The handler of each core phase, by its state. A stage ID is lower case, so none can name a phase. */
export const PHASE_HANDLERS: Readonly<Record<string, Handler>> = {
  GRADE: doGrade,
  OPEN_PR: doOpenPr,
};

/** The handler of the step's state: a core phase's own, else the one for the kind of its stage. */
function handlerOf(ctx: StepCtx, state: string): Handler {
  const handler = Object.hasOwn(PHASE_HANDLERS, state)
    ? PHASE_HANDLERS[state]!
    : STAGE_HANDLERS[assignmentFor(ctx.cfg, state).kind];
  if (!handler) throw new Error(`no handler for state ${state}`);
  return handler;
}

/**
 * Record how a claimed step ended. The write holds only while the step is still running and its run is still at the
 * step's visit: a step that Stop, Cancel, Rewind, Rerun or the sweep already interrupted keeps that ending, a step whose
 * run moved on is interrupted instead, and either way this worker's outcome is dropped.
 */
async function endStep(ctx: StepCtx, stepId: string, end: StepEnd): Promise<boolean> {
  if (await ctx.db.completeStep(stepId, end)) return true;
  log.info(`step ${stepId} has ended or its run moved on; its ${end.status} outcome is not recorded`);
  return false;
}

/** Delete a snapshot nothing resumes from. A failure is logged: a leaked snapshot costs disk, not the step. */
async function discardSnapshot(ctx: StepCtx, snapshot: string): Promise<void> {
  try {
    await ctx.sandboxes.deleteSnapshot(snapshot);
  } catch (error) {
    log.warning(`could not delete snapshot ${snapshot}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Run one claimed step to completion and record its outcome. Never throws. */
export async function execute(ctx: StepCtx, stepId: string): Promise<void> {
  const step = (await ctx.db.getStep(stepId))!;
  const run = (await ctx.db.getRun(step.run_id))!;
  log.info(`step ${stepId} (${step.state}) started`);
  try {
    await using sessionSnapshot = new SessionSnapshot(ctx.sandboxes);
    const transition = isTransitionRole(step.role);
    const handler = step.follow_up_id ? doFollowUp : transition ? doTransition : handlerOf(ctx, step.state);
    // The run may have moved on since the step was claimed: a step that no longer counts does no work.
    await ensureCurrent(ctx, step);
    let outcome = await handler(ctx, run, step, {
      ...sandboxEntry(run, step),
      ...(!step.follow_up_id || !isTerminalState(run.state) ? { sessionSnapshot } : {}),
    });
    if (!transition && !step.follow_up_id) {
      const reply = waitReplyForStage(run.wait_snapshot_id, run.feedback, step.state);
      if (reply?.gates) outcome = { ...outcome, gates: reply.gates };
      outcome = await recordChildRun(ctx, run, step, outcome);
    }
    outcome = redactJson(outcome, (text) => ctx.redactor.text(text)) as Dict; // agent text is stored redacted
    const snapshot = sessionSnapshot.id;
    if (
      await endStep(ctx, stepId, {
        status: "succeeded",
        outcome,
        finished_at: now(),
        ...(snapshot === undefined
          ? {}
          : { session_snapshot_id: snapshot, session_scope: sessionScope(ctx, step) ?? null }),
      })
    ) {
      sessionSnapshot.recorded();
      log.info(`step ${stepId} succeeded`);
    } else {
      if (typeof outcome.snapshot_id === "string") await discardSnapshot(ctx, outcome.snapshot_id);
    }
  } catch (error) {
    try {
      if (error instanceof Superseded) {
        await endStep(ctx, stepId, { status: "interrupted", error: error.message, finished_at: now() });
      } else if (error instanceof StepFailure || error instanceof SandboxError || error instanceof GitError) {
        await endStep(ctx, stepId, {
          status: "failed",
          error: cut(ctx.redactor.text(error.message), 2000),
          finished_at: now(),
          ...(error instanceof ForemanChoiceFailure ? { outcome: { retryable: false } } : {}),
        });
        log.warning(`step ${stepId} failed: ${cut(ctx.redactor.text(error.message), 500)}`);
      } else {
        const name = error instanceof Error ? error.name : "Error";
        const msg = error instanceof Error ? error.message : String(error);
        log.warning(`step ${stepId} crashed: ${cut(ctx.redactor.text(`${name}: ${msg}`), 500)}`);
        await endStep(ctx, stepId, {
          status: "failed",
          error: cut(ctx.redactor.text(`${name}: ${msg}`), 2000),
          finished_at: now(),
        });
      }
    } catch (error) {
      log.exception(`step ${stepId}: could not record its failure`, error);
    }
  } finally {
    // The end is recorded, or was dropped: shutdown no longer waits for a push's step (PushBroker.awaitingEnd).
    ctx.pushBroker.endRecorded(stepId);
  }
}
