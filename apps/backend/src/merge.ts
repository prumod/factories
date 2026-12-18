import { z } from "zod";
import { GitHubError } from "./adapters/github.js";
import type { GitHubApi } from "./adapters/github.js";
import type { StepCtx } from "./ctx.js";
import type { Run, Step } from "./db.js";
import { headBindingViolations } from "./guardrails.js";
import { independentReview } from "./risk.js";
import type { RiskReport } from "./risk.js";
import { mergeChecks, publishChecks } from "./merge-checks.js";
import { fenceOf } from "./sandbox-runner.js";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const ref = z.object({ ref: z.string(), sha, repo: z.object({ full_name: z.string() }) });
const pull = z.object({
  number: z.number().int().positive(),
  head: ref,
  base: ref,
  user: z.object({ id: z.number() }),
  state: z.enum(["open", "closed"]),
  draft: z.boolean(),
  merged: z.boolean(),
  merged_at: z.string().nullable(),
  merge_commit_sha: sha.nullable(),
  merged_by: z.object({ login: z.string() }).nullish(),
});
type Pull = z.infer<typeof pull>;

const reviews = z.array(
  z.object({
    id: z.number().int().positive(),
    body: z.string().nullable(),
    user: z.object({ id: z.number(), type: z.string(), login: z.string() }).nullable(),
    state: z.enum(["APPROVED", "CHANGES_REQUESTED", "DISMISSED", "COMMENTED", "PENDING"]),
    commit_id: sha.nullable(),
  }),
);

export async function reviewDecision(github: GitHubApi, repo: string, current: Pull) {
  const submitted = reviews.parse(await github.paged(`/repos/${repo}/pulls/${current.number}/reviews`, {}, Infinity));
  // GitHub returns reviews chronologically. Comments do not revoke an earlier decision.
  const latest = new Map(
    submitted
      .filter(
        ({ user, state }) =>
          user?.type === "User" && user.id !== current.user.id && state !== "COMMENTED" && state !== "PENDING",
      )
      .map((review) => [review.user!.id, review]),
  );
  const decisions = [...latest.values()].filter(
    (review) =>
      review.state === "CHANGES_REQUESTED" || (review.commit_id === current.head.sha && review.state === "APPROVED"),
  );
  const eligible = await Promise.all(
    decisions.map(async (review) => {
      const access = await github.json(
        "GET",
        `/repos/${repo}/collaborators/${encodeURIComponent(review.user!.login)}/permission`,
      );
      return ["admin", "maintain", "write"].includes(access?.permission) ? review : null;
    }),
  );
  return {
    approvals: eligible.filter((review) => review?.state === "APPROVED").length,
    changes: eligible.filter((review) => review?.state === "CHANGES_REQUESTED").filter((review) => review !== null),
  };
}

const workflows = z.object({
  total_count: z.number().int().nonnegative(),
  workflow_runs: z.array(z.object({ head_sha: sha, status: z.string(), conclusion: z.string().nullable() })),
});

async function passingCi(github: GitHubApi, repo: string, head: string): Promise<boolean> {
  const page = workflows.parse(
    await github.json("GET", `/repos/${repo}/actions/runs`, { params: { head_sha: head, per_page: 100 } }),
  );
  return (
    page.total_count > 0 &&
    page.total_count === page.workflow_runs.length &&
    page.workflow_runs.every(
      (run) => run.head_sha === head && run.status === "completed" && run.conclusion === "success",
    )
  );
}

function matchesRun(current: Pull, run: Run, repo: string, base: string): boolean {
  return (
    current.number === run.pr?.number &&
    current.head.ref === run.branch &&
    current.base.ref === base &&
    [current.base, current.head].every((side) => side.repo.full_name.toLowerCase() === repo.toLowerCase())
  );
}

function confirmation(current: Pull) {
  if (!current.merged || !current.merged_at || !current.merge_commit_sha)
    return { merge_error: "GitHub has not confirmed the merge" };
  return {
    merged_at: current.merged_at,
    merge_commit_sha: current.merge_commit_sha,
    merged_by: current.merged_by?.login ?? null,
  };
}

/** Reconcile before touching the branch. GitHub may have deleted it after a successful merge. */
export async function previousMerge(ctx: StepCtx, run: Run) {
  if (!run.pr?.merge_action || !run.pr.number || run.pr.head_sha !== run.head_sha) return null;
  const repo = ctx.cfg.currentTargetRepo;
  const current = pull.parse(await ctx.gh.json("GET", `/repos/${repo}/pulls/${run.pr.number}`));
  if (!matchesRun(current, run, repo, ctx.cfg.baseBranch)) return { merge_error: "Pull request identity changed" };
  if (current.merged)
    return current.head.sha === run.head_sha
      ? { ...confirmation(current), ci: run.pr.ci }
      : { merge_error: "Merged head differs from the verified change" };
  return current.state === "closed" ? { merge_error: "Pull request closed without merging" } : null;
}

async function prepareRisk(ctx: StepCtx, step: Step) {
  const review = ctx.cfg.riskReview;
  if (!review) return null;
  const run = await ctx.db.getRun(step.run_id);
  if (!run) throw new Error("Missing risk review run");
  fenceOf(step)(run);
  if (
    !ctx.cfg.mergeEnabled ||
    run.pr?.merge_version !== ctx.cfg.mergeVersion ||
    !run.head_sha ||
    !run.pr?.number ||
    run.verdict?.verdict !== "pass" ||
    run.verdict.commit_sha !== run.head_sha ||
    run.verdict.tamper_check !== "clean"
  )
    return { merge_error: "Missing current verification or merge authorization" };
  const repo = ctx.cfg.currentTargetRepo;
  const current = pull.parse(await ctx.gh.json("GET", `/repos/${repo}/pulls/${run.pr.number}`));
  if (!matchesRun(current, run, repo, ctx.cfg.baseBranch) || current.draft || current.state !== "open")
    return { merge_error: "PR is no longer eligible for review" };
  if (current.head.sha !== run.head_sha)
    return { invalidated: true, remote_sha: current.head.sha, reason: "PR changed before assessment" };
  const head = run.head_sha;
  const workspace = ctx.pushBroker.workspace(run);
  await workspace.sync();
  const base = await workspace.baseSha();
  if ((await workspace.remoteBranchSha()) !== head) return { merge_pending: "Waiting for current PR head" };
  if (
    !(await passingCi(ctx.gh, repo, head)) ||
    !(await mergeChecks(ctx.gh, repo, ctx.cfg.baseBranch, head, review.checks)).passed
  )
    return { merge_pending: "Required checks have not passed" };
  if ((await workspace.mergeBase(head)) !== base) {
    // Update only the run branch, with a lease. An old verdict cannot authorize the resulting merge commit.
    return ctx.pushBroker.fenced(run.id, fenceOf(step), async () => {
      if ((await workspace.checkoutWorkBranch()) !== head || (await workspace.baseSha()) !== base)
        return { merge_pending: "Refs changed before the branch update" };
      const updated = await workspace.includeBase(head, base);
      return { invalidated: true, remote_sha: updated, reason: "Recheck the change against the latest base" };
    });
  }
  const report = await independentReview(ctx, run, step, review, base, head, workspace);
  return { report };
}

async function riskDecision(ctx: StepCtx, run: Run, current: Pull, report: RiskReport, minimumApprovals: number) {
  const repo = ctx.cfg.currentTargetRepo;
  const review = ctx.cfg.riskReview!;
  const checks = await mergeChecks(ctx.gh, repo, ctx.cfg.baseBranch, current.head.sha, review.checks);
  if (!checks.passed) return { merge_pending: "Required checks changed" };
  const votes = await reviewDecision(ctx.gh, repo, current);
  const automatic = report.merger === "agent";
  if (!automatic) {
    const text = ctx.cfg.emit("output-comment", run, {
      stage: "OPEN_PR",
      output: "Human review required",
      text: JSON.stringify(report, null, 2).replaceAll("@", "@\u200b"),
    });
    await ctx.intake.comment(run.issue_ref, `${run.id}:risk:${report.head}:${report.base}`, ctx.redactor.text(text));
  }
  const allowed =
    !votes.changes.length &&
    report.merger !== "blocked" &&
    votes.approvals >= Math.max(minimumApprovals, automatic ? 0 : 1);
  await publishChecks(ctx.gh, repo, report, run.id, allowed, checks);
  if (votes.changes.length) {
    const requests = votes.changes.filter((change) => change.commit_id === current.head.sha);
    if (!requests.length) return { merge_pending: "Waiting for re-review of the revised head" };
    const feedback = await Promise.all(
      requests.map(async (request) => {
        const comments = await ctx.gh.paged(
          `/repos/${repo}/pulls/${current.number}/reviews/${request.id}/comments`,
          {},
          Infinity,
        );
        return {
          body: ctx.redactor.text(request.body ?? ""),
          comments: comments
            .filter((item) => item.user?.id === request.user?.id)
            .map((item) => ({
              path: ctx.redactor.text(item.path),
              line: item.line,
              body: ctx.redactor.text(item.body),
            })),
        };
      }),
    );
    return { changes_requested: feedback };
  }
  if (report.merger === "blocked") return { merge_error: "Risk policy blocks merging" };
  if (!allowed) return { merge_pending: "Waiting for human review" };
  return null;
}

export async function mergePull(ctx: StepCtx, step: Step) {
  // Sandbox work and its own database fences must finish before taking the push lock.
  const risk = await prepareRisk(ctx, step);
  if (risk && !risk.report) return risk;
  return ctx.pushBroker.fenced(step.run_id, fenceOf(step), async () => {
    const run = await ctx.db.getRun(step.run_id);
    if (!run) throw new Error("Missing merge run");
    fenceOf(step)(run);
    const { cfg: factory, gh } = ctx;
    const repo = factory.currentTargetRepo;
    const requirements = factory.blueprint?.mergeActions?.get(run.pr?.merge_action);
    if (!factory.mergeEnabled || !requirements || run.pr?.merge_version !== factory.mergeVersion)
      return { merge_error: "Merge action is disabled or its definition changed" };
    const path = `/repos/${repo}/pulls/${run.pr.number}`;
    const read = async () => pull.parse(await gh.json("GET", path));
    const current = await read();
    if (!matchesRun(current, run, repo, factory.baseBranch)) return { merge_error: "Pull request identity changed" };
    if (current.head.sha !== run.head_sha)
      return { invalidated: true, remote_sha: current.head.sha, reason: "PR head changed" };
    if (current.merged) return confirmation(current);
    if (current.draft || current.state !== "open") return { merge_error: "Pull request is closed or a draft" };
    const head = current.head.sha;
    // Root delivery always requires a bound verdict, even for an explicitly empty list.
    if (
      run.verdict?.verdict !== "pass" ||
      run.verdict.tamper_check !== "clean" ||
      headBindingViolations(run.verdict.commit_sha, head).length
    )
      return { merge_error: "Missing current passing verification" };
    const workspace = ctx.pushBroker.workspace(run);
    await workspace.sync();
    const remote = await workspace.remoteBranchSha();
    if (remote !== head) return { invalidated: true, remote_sha: remote, reason: "Branch changed" };
    const base = await workspace.baseSha();
    if ((await workspace.protectedViolations(head)).length) return { merge_error: "Change touches protected paths" };
    if (factory.riskReview) {
      if (
        !risk?.report ||
        risk.report.head !== head ||
        risk.report.base !== base ||
        risk.report.version !== factory.mergeVersion
      )
        return { merge_pending: "Risk assessment is stale" };
      if (!(await passingCi(gh, repo, head))) return { merge_pending: "Missing current CI" };
      const minimum = requirements.find((item) => "approvals" in item)?.approvals ?? 0;
      const decision = await riskDecision(ctx, run, current, risk.report, minimum);
      if (decision) return decision;
    }
    for (const requirement of factory.riskReview ? [] : requirements) {
      if ("ci" in requirement && !(await passingCi(gh, repo, head)))
        return { merge_pending: "Current CI has not passed" };
      if ("approvals" in requirement) {
        const decision = await reviewDecision(gh, repo, current);
        if (decision.changes.length || decision.approvals < requirement.approvals)
          return { merge_pending: "Missing current approvals" };
      }
    }
    const tip = z
      .object({ object: z.object({ sha }) })
      .parse(
        await gh.json(
          "GET",
          `/repos/${repo}/git/ref/heads/${factory.baseBranch.split("/").map(encodeURIComponent).join("/")}`,
        ),
      );
    if (tip.object.sha !== base) return { merge_pending: "Base branch advanced" };
    const latest = await read();
    if (!matchesRun(latest, run, repo, factory.baseBranch) || latest.draft || latest.state !== "open")
      return { merge_error: "Pull request changed during merge checks" };
    if (latest.head.sha !== head)
      return { invalidated: true, remote_sha: latest.head.sha, reason: "PR head changed during merge checks" };
    try {
      await gh.json("PUT", path + "/merge", {
        json: { sha: head },
        // A transport retry cannot reuse an authorization. Reconcile or let a fresh Step decide.
        landed: async () => {
          const observed = await read();
          if (!observed.merged) throw new Error("Merge outcome uncertain. Recheck before retrying");
          return { status: 200, text: "{}" };
        },
      });
    } catch (error) {
      if (!(error instanceof GitHubError) || !error.status || error.status >= 500) throw error;
      return { merge_error: ctx.redactor.text(error.message) };
    }
    const observed = await read();
    if (observed.head.sha !== head || !matchesRun(observed, run, repo, factory.baseBranch))
      return { merge_error: "Merged pull request identity changed" };
    return {
      ...confirmation(observed),
      ...(factory.riskReview || requirements.some((item) => "ci" in item) ? { ci: "success" } : {}),
    };
  });
}
