/**
 * Step handlers (orchestrator/steps.py). Each blueprint stage a run is in, and each core phase (GRADE, OPEN_PR), is one
 * step; agent steps run in a fresh sandbox (sandbox-runner.ts) that is destroyed when the step ends. A stage's handler
 * is the one for the kind of result its Worker's role writes (blueprint.ts ResultKind).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { withOperatorComments } from "./adapters/intake.js";
import { assignmentFor, stageOf } from "./blueprint.js";
import type { StageAssignment } from "./blueprint.js";
import type { StepCtx } from "./ctx.js";
import { now } from "./db.js";
import type { Run, StakeAttachment, StakeGrade, Step, StepEnd } from "./db.js";
import { GitError, PolicyError } from "./gitops.js";
import type { Workspace } from "./gitops.js";
import { headBindingViolations, tamperViolations } from "./guardrails.js";
import { getLogger } from "./log.js";
import { runOcrReview } from "./ocr-review.js";
import type { ShadowReviewResult } from "./ocr-review.js";
import { SandboxError } from "./opensandbox.js";
import { codepointCompare, isFile } from "./paths.js";
import { redactJson } from "./redact.js";
import * as schedule from "./schedule.js";
import {
  AgentSandbox,
  clock,
  cut,
  DONE_CHECK_OUTPUT,
  ensureCurrent,
  fenceOf,
  jsonIndent,
  runDir,
  StepFailure,
  Superseded,
  tail,
} from "./sandbox-runner.js";
import { redactStakeCheck, stakeContentHash } from "./stakes.js";
import * as tamper from "./tamper.js";
import type { EnforcedRule, Lapse, StageContext, Verification } from "./templates.js";
import { recordPullRequest, recordPush } from "./push-broker.js";

export { AgentSandbox, buildTar, StepFailure, Superseded } from "./sandbox-runner.js";

const log = getLogger("factory.steps");

type Dict = Record<string, any>;

/** Python's str() of a value that may be None. */
function py(v: unknown): string {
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

/** The ticket the agents read: the source's current ticket, with the operator's comments the run holds. */
export async function ticket(ctx: StepCtx, run: Run): Promise<Dict> {
  const t = withOperatorComments(await ctx.intake.get(run.issue_ref), run.ticket);
  await ctx.db.updateRun(run.id, { ticket: t });
  return t;
}

// ---- handlers: each returns the step outcome (an object) ----

/**
 * What a stage's prompt is built from: its Worker's prompt, its instructions (the blueprint entry's inline `prompt`, else
 * stages/<id>.md), its outgoing routes and Skills, and the run's context.
 */
export function stageContext(ctx: StepCtx, a: StageAssignment, over: { verification?: Verification | null; enforced?: Array<EnforcedRule> } = {}): StageContext {
  const stage = stageOf(ctx.cfg.blueprint!, a.stage);
  const file = ctx.cfg.stages.get(stage.id) ?? ctx.cfg.stages.get(stage.leafId);
  const worker = a.worker === null ? undefined : ctx.cfg.workers.get(a.worker);
  return {
    id: stage.id,
    kind: a.kind,
    label: stage.label,
    workerPrompt: worker?.prompt ?? "",
    instructions: stage.prompt ?? file?.body ?? "",
    verification: over.verification ?? null,
    enforced: over.enforced ?? [],
    routes: stage.routes,
    skills: a.referencedSkills,
    goalRounds: stage.goalRounds,
  };
}

/**
 * A stage that only reads: triage, plan and a plain stage. Its sandbox holds the ticket and the repository (the run's head
 * when it has one, else the base branch) and the Worker writes its result from them.
 */
async function doRead(ctx: StepCtx, run: Run, step: Step, extra: (run: Run) => Promise<Dict>): Promise<Dict> {
  const ws = ctx.pushBroker.workspace(run);
  await ws.checkout(run.head_sha ?? (await freshBase(ws)));
  return AgentSandbox.use(ctx, run, step, async (sb) => {
    await sb.loadInputs(ws, { "ticket.json": await ticket(ctx, run), ...(await extra(run)) });
    return sb.claude(ctx.cfg.emit("stage-prompt", run, { stage: stageContext(ctx, sb.assignment) }));
  });
}

export const doTriage = (ctx: StepCtx, run: Run, step: Step): Promise<Dict> => doRead(ctx, run, step, async () => ({}));

export const doPlan = (ctx: StepCtx, run: Run, step: Step): Promise<Dict> => doRead(ctx, run, step, async (r) => ({ "deliverable.json": await deliverable(ctx, r) }));

/** A plain stage reads the run's feedback too: a gate's Worker gets the person's reply there (engine.ts resumeGate). */
export const doStage = (ctx: StepCtx, run: Run, step: Step): Promise<Dict> =>
  doRead(ctx, run, step, async (r) => ({ "deliverable.json": await deliverable(ctx, r), "plan.json": r.plan || {}, ...(r.feedback ? { "feedback.json": r.feedback } : {}) }));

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
  return ctx.db.attachStakes(run, stakes, ctx.cfg.scheduler, new Date(clock(ctx).now()));
}

export async function doImplement(ctx: StepCtx, run: Run, step: Step): Promise<Dict> {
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
  if (run.feedback) inputs["feedback.json"] = run.feedback;
  let result: Dict = {};
  const rounds: Array<Dict> = [];
  let failing: { exitCode: number; output: string } | null = null;
  const bundle = await AgentSandbox.use(ctx, run, step, async (sb): Promise<Buffer | null | "NO_CHANGES"> => {
    await sb.loadInputs(ws, inputs);
    const stage = stageContext(ctx, sb.assignment, { verification: d.verification ?? null, enforced });
    result = await sb.claude(ctx.cfg.emit("stage-prompt", run, { stage }));
    if (check !== null) {
      // The goal loop: continue the session while the verification command fails, up to max_goal_rounds sessions.
      const of = ctx.cfg.limit("max_goal_rounds");
      for (let round = 1; ; round++) {
        const c = await sb.doneCheck(check);
        rounds.push({ round, exit_code: c.exitCode });
        failing = c.exitCode === 0 ? null : c;
        if (failing === null || result.status === "blocked" || round >= of || sb.remainingS() < ROUND_MIN_S) break;
        const prompt = ctx.cfg.emit("goal-round-prompt", run, {
          stage,
          check: { command: check, exitCode: c.exitCode, output: c.output, round: round + 1, of },
        });
        result = await sb.claude(prompt, round + 1);
      }
    }
    const r = await sb.sh(COMMIT_AND_BUNDLE, {
      STEP_COMMIT_MESSAGE: cut(result.commit_message, 500),
      STEP_START_SHA: start,
      ...ctx.cfg.gitAuthorEnv,
    });
    if (r.exitCode !== 0) throw new StepFailure(`could not commit the agent's changes: ${tail(r.stderr, 400)}`);
    if (r.stdout.includes("NO_CHANGES")) return "NO_CHANGES";
    return sb.fetch("/workspace/.factory/out.bundle");
  });
  const goal: Dict = check === null ? {} : { done_check: { command: check, rounds } };
  if (bundle === "NO_CHANGES") return { ok: false, reason: "the coder made no changes", implement: result, ...goal };
  if (!bundle || bundle.length === 0) throw new StepFailure("bundle missing after commit");
  let head: string;
  try {
    // The apply, the push, its record and the run's head update happen under the push lock, fenced to this step.
    head = await ctx.pushBroker.fenced(run.id, fenceOf(step), async () => {
      const sha = await ws.applyBundle(bundle, start);
      const baseSha = run.base_sha ?? (run.branch ? await ws.mergeBase(sha) : start);
      await ws.push(sha);
      await recordPush(ctx.db, run.id, ws.branch, sha);
      await ctx.db.updateRun(run.id, { head_sha: sha, branch: ws.branch, ...(run.base_sha ? {} : { base_sha: baseSha }) });
      return sha;
    });
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, reason: `policy: ${error.message}`, implement: result, ...goal };
    throw error;
  }
  if (failing !== null && result.status === "done") {
    const f: { exitCode: number; output: string } = failing;
    const reason = `done check \`${check}\` still exits ${f.exitCode} after ${rounds.length} round(s): ${tail(f.output.trim(), 300)}`;
    return { ok: false, head_sha: head, branch: ws.branch, reason, implement: result, ...goal };
  }
  return { ok: result.status === "done", head_sha: head, branch: ws.branch, reason: result.notes || result.summary, implement: result, ...goal };
}

const MEDIA = [".png", ".jpg", ".jpeg", ".webm", ".mp4"];

export async function doVerify(ctx: StepCtx, run: Run, step: Step): Promise<Dict> {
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
  const verdict = await AgentSandbox.use(ctx, run, step, async (sb) => {
    await sb.loadInputs(ws, {
      "ticket.json": await ticket(ctx, run),
      "deliverable.json": d,
      "plan.json": run.plan || {},
      "verify-context.json": context,
    });
    if (ctx.cfg.testCommand) {
      const t = await sb.sh(
        `cd /workspace/repo && (${ctx.cfg.testCommand}) > /workspace/.factory/evidence/test-command-output.txt 2>&1`,
        null,
        900,
      );
      testExit = t.exitCode;
    }
    if (check !== null) checkExit = (await sb.doneCheck(check)).exitCode;
    const verdict = await sb.claude(ctx.cfg.emit("stage-prompt", run, { stage: stageContext(ctx, sb.assignment) }));
    const files = new Map<string, string>([
      ["test-command-output.txt", "/workspace/.factory/evidence/test-command-output.txt"],
      ["done-check-output.txt", DONE_CHECK_OUTPUT],
    ]);
    for (const ev of get(verdict, "evidence", []) as Array<Dict>) files.set(basename(ev.path), "/workspace/" + ev.path);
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
    return verdict;
  });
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
    checks.push({ name: "factory done check", result: checkExit === 0 ? "pass" : "fail", detail: `\`${check}\` exited ${checkExit}` });
    if (checkExit !== 0) verdict.verdict = "fail";
  }
  for (const violation of headBindingViolations(verdict.commit_sha, head)) {
    checks.push({ name: "commit", result: "fail", detail: violation });
    verdict.verdict = "fail";
  }
  if (protectedHits.length > 0) {
    checks.push({ name: "protected paths", result: "fail", detail: `change touches protected paths: ${protectedHits.join(", ")}` });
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
    writeFileSync(shadowPath, JSON.stringify({ run_id: run.id, step_id: step.id, head_sha: head, primary_verdict: verdict.verdict, shadow_review: redactedShadow }, null, 2));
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

/** The redacted transcript of the implement stage's step that produced the run's head. */
function implementTranscript(steps: Array<Step>): string {
  const implement = steps.filter((s) => s.role === "coder" && s.status === "succeeded").at(-1);
  const path = implement?.transcripts?.find((p) => p.endsWith(".jsonl"));
  if (!path || !isFile(path)) throw new StepFailure("GRADE: the run has no implement transcript");
  return readFileSync(path, "utf8");
}

/** What the factory saw when it ran a stake's command check. */
interface StakeCommand {
  exit_code: number;
  output: string;
}

/** Check the grader's result against the run's unaided attachments: exactly one result each. */
function gradesFor(result: Dict, unaided: Array<StakeAttachment>, commands: Map<string, StakeCommand>): Array<StakeGrade> {
  const grades = result.grades as Array<StakeGrade>;
  const names = unaided.map((a) => a.stake).sort(codepointCompare);
  const given = grades.map((g) => g.stake).sort(codepointCompare);
  if (given.length !== names.length || given.some((g, i) => g !== names[i])) {
    throw new StepFailure(`grade: expected one result each for ${names.join(", ")}; got ${given.join(", ")}`);
  }
  return grades.map((g) => {
    const command = commands.get(g.stake);
    if (command === undefined) {
      if (g.grade === "again" && g.cited_lines.length === 0) throw new StepFailure(`grade: ${g.stake}: a criterion violation needs cited lines`);
      return g;
    }
    // The factory's exit code decides a command check, in both directions.
    if (command.exit_code === 0) {
      if (g.grade === "again") throw new StepFailure(`grade: ${g.stake}: the command check passed, so its grade cannot be again`);
      return g;
    }
    if (g.grade === "again") return g;
    return { ...g, grade: "again", violation_count: 1, cited_lines: [], reason: `The command check exited ${command.exit_code}.` };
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
  const transcript = implementTranscript(await ctx.db.stepsForRun(run.id));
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
        attachments: unaided.map((a) => ({ stake: a.stake, rule: a.rule, check: a.stake_check, command: commands.get(a.stake) ?? null })),
      }),
      "change.diff": diff,
      "implement-transcript.jsonl": transcript,
    });
    return sb.claude(ctx.cfg.emit("grading-prompt", run, { worker: sb.worker! }));
  });
  const grades = redactJson(gradesFor(result, unaided, commands), (text) => ctx.redactor.text(text)) as Array<StakeGrade>;
  if (!(await ctx.db.recordGrades(run, grades))) throw new Superseded(`run ${run.id} left GRADE`);
  return { commit_sha: head, grades };
}

/** The PR description: plan, verdict, checks, evidence links and the test output tail; redacted. */
export function prBody(ctx: StepCtx, run: Run, evidenceBranch: string | null, evidenceNames: Array<string>, lapses: Array<Lapse>): string {
  const testOut = ((run.verdict?.evidence_files ?? []) as Array<string>).find((p) => p.endsWith("test-command-output.txt"));
  const body = ctx.cfg.emit("pr-body", run, {
    evidenceBranch,
    evidenceNames,
    testOutput: testOut && isFile(testOut) ? readFileSync(testOut).toString("utf8") : "",
    lapses,
  });
  return ctx.redactor.text(body);
}

export async function doOpenPr(ctx: StepCtx, run: Run, step: Step): Promise<Dict> {
  const ws = ctx.pushBroker.workspace(run);
  await ws.sync();
  const remote = await ws.remoteBranchSha();
  const v: Dict = run.verdict || {};
  if (v.verdict !== "pass" || v.commit_sha !== run.head_sha || remote !== run.head_sha) {
    return { invalidated: true, remote_sha: remote, reason: `verdict is for ${py(v.commit_sha)}, branch head is ${py(remote)}` };
  }
  await ensureCurrent(ctx, step);
  const evidence = new Map<string, Buffer>();
  for (const p of (get(v, "evidence_files", []) as Array<string>)) if (isFile(p)) evidence.set(basename(p), readFileSync(p));
  const lapses = (await ctx.db.attachmentsForRun(run.id))
    .filter((a) => a.grade === "again")
    .map((a) => ({ stake: a.stake, violation_count: a.violation_count!, reason: a.reason! }));
  const repo = ctx.cfg.targetRepo;
  const owner = repo.split("/")[0]!;
  const title = ctx.redactor.text(`${run.ticket.title} (factory #${run.ticket.number})`);
  // The evidence push, the PR write and its record happen under the push lock, fenced to this step.
  const { pr, existing } = await ctx.pushBroker.fenced(run.id, fenceOf(step), async () => {
    const evidenceBranch = await ws.pushEvidence(evidence);
    const body = prBody(ctx, run, evidenceBranch, [...evidence.keys()].sort(codepointCompare), lapses);
    const existing: Array<Dict> = await ctx.gh.json("GET", `/repos/${repo}/pulls`, { params: { head: `${owner}:${ws.branch}`, state: "all" } });
    let pr: Dict;
    if (existing && existing.length > 0) {
      pr = await ctx.gh.json("PATCH", `/repos/${repo}/pulls/${existing[0]!.number}`, { json: { body, title } });
    } else {
      pr = await ctx.gh.json("POST", `/repos/${repo}/pulls`, { json: { title, head: ws.branch, base: ctx.cfg.baseBranch, body } });
    }
    await recordPullRequest(ctx.db, run.id, pr.number, pr.html_url);
    return { pr, existing };
  });
  // The PR carries the routing label(s) that started the run: the issue's labels that are in
  // the automation's `labels` filter (adding a label the PR already has is a no-op).
  const filterLabels = ctx.cfg.routingLabels(run.automation!);
  const routing = ((run.ticket.labels ?? []) as Array<string>).filter((x) => filterLabels.includes(x));
  if (routing.length > 0) await ctx.gh.json("POST", `/repos/${repo}/issues/${pr.number}/labels`, { json: { labels: routing } });
  if (!(existing && existing.length > 0)) {
    // GitHub timestamps have one-second resolution; post the link comment in a later second
    // than the PR so the issue's history orders them correctly.
    await clock(ctx).sleep(1500);
  }
  const info = {
    url: pr.html_url,
    number: pr.number,
    branch: ws.branch,
    head_sha: run.head_sha,
    merged_at: pr.merged_at ?? null,
    ci: "pending",
    done: false,
  };
  await ctx.db.updateRun(run.id, { pr: info });
  await ctx.intake.comment(run.issue_ref, `${run.id}:pr`, ctx.redactor.text(ctx.cfg.emit("pr-opened", { ...run, pr: info }, {})));
  const [ci, detail] = ctx.cfg.waitForChecks ? await waitForChecks(ctx, run.head_sha!) : (["none", []] as [string, Array<Dict>]);
  if (ci !== "failure") await scheduleStakes(ctx, run, step);
  return { pr_url: pr.html_url, pr_number: pr.number, ci, ci_detail: detail };
}

/**
 * The run's change reached its PR: move the schedule of each stake it carried, once per run. An enforced attachment
 * passes its learning or relearning step as Good; an unaided attachment moves its stake by its grade.
 */
async function scheduleStakes(ctx: StepCtx, run: Run, step: Step): Promise<void> {
  const settings = ctx.cfg.scheduler;
  const at = new Date(clock(ctx).now());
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
      const batch: Array<Dict> = (await ctx.gh.json("GET", `/repos/${repo}/actions/runs/${run.id}/jobs`, { params: { filter: "latest", per_page: 100, page } })).jobs;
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
        return ctx.redactor.text((await ctx.gh.text(`/repos/${repo}/actions/jobs/${j.id}/logs`)).split("\n").slice(-CI_LOG_TAIL_LINES).join("\n"));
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
  const repo = ctx.cfg.targetRepo;
  const c = clock(ctx);
  const deadline = c.now() + Math.max(300, ctx.cfg.timeoutS("OPEN_PR") - 300) * 1000;
  const firstSeen = c.now() + 180_000;
  while (c.now() < deadline) {
    // GitHub Actions workflow runs, not check runs: fine-grained tokens can read them (Actions: Read).
    const runs: Array<Dict> = (await ctx.gh.json("GET", `/repos/${repo}/actions/runs`, { params: { head_sha: sha, per_page: 100 } }))
      .workflow_runs;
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

export type Handler = (ctx: StepCtx, run: Run, step: Step) => Promise<Dict>;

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
  const handler = Object.hasOwn(PHASE_HANDLERS, state) ? PHASE_HANDLERS[state]! : STAGE_HANDLERS[assignmentFor(ctx.cfg, state).kind];
  if (!handler) throw new Error(`no handler for state ${state}`);
  return handler;
}

/**
 * Record how a claimed step ended. The write holds only while the step is still running: a step that Stop, Cancel,
 * Rewind, Rerun or the sweep already interrupted keeps that ending, and this worker's outcome is dropped.
 */
async function endStep(ctx: StepCtx, stepId: string, end: StepEnd): Promise<boolean> {
  if (await ctx.db.completeStep(stepId, end)) return true;
  log.info(`step ${stepId} is no longer running; its ${end.status} outcome is not recorded`);
  return false;
}

/** Run one claimed step to completion and record its outcome. Never throws. */
export async function execute(ctx: StepCtx, stepId: string): Promise<void> {
  const step = (await ctx.db.getStep(stepId))!;
  const run = (await ctx.db.getRun(step.run_id))!;
  log.info(`step ${stepId} (${step.state}) started`);
  try {
    const handler = handlerOf(ctx, step.state);
    // The run may have moved on since the step was claimed: a step that no longer counts does no work.
    await ensureCurrent(ctx, step);
    let outcome = await handler(ctx, run, step);
    outcome = redactJson(outcome, (text) => ctx.redactor.text(text)) as Dict; // agent text is stored redacted
    if (await endStep(ctx, stepId, { status: "succeeded", outcome, finished_at: now() })) log.info(`step ${stepId} succeeded`);
  } catch (error) {
    try {
      if (error instanceof Superseded) {
        await endStep(ctx, stepId, { status: "interrupted", error: error.message, finished_at: now() });
      } else if (error instanceof StepFailure || error instanceof SandboxError || error instanceof GitError) {
        await endStep(ctx, stepId, { status: "failed", error: cut(ctx.redactor.text(error.message), 2000), finished_at: now() });
        log.warning(`step ${stepId} failed: ${cut(ctx.redactor.text(error.message), 500)}`);
      } else {
        const name = error instanceof Error ? error.name : "Error";
        const msg = error instanceof Error ? error.message : String(error);
        log.warning(`step ${stepId} crashed: ${cut(ctx.redactor.text(`${name}: ${msg}`), 500)}`);
        await endStep(ctx, stepId, { status: "failed", error: cut(ctx.redactor.text(`${name}: ${msg}`), 2000), finished_at: now() });
      }
    } catch (error) {
      log.exception(`step ${stepId}: could not record its failure`, error);
    }
  }
}

