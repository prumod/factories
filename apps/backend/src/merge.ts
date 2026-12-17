import { z } from "zod";
import { GitHubError } from "./adapters/github.js";
import type { GitHubApi } from "./adapters/github.js";
import type { StepCtx } from "./ctx.js";
import type { Run, Step } from "./db.js";
import { headBindingViolations } from "./guardrails.js";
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
      return ["admin", "maintain", "write"].includes(access?.permission) ? review.state : null;
    }),
  );
  return {
    approvals: eligible.filter((state) => state === "APPROVED").length,
    changes: eligible.includes("CHANGES_REQUESTED"),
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

export async function mergePull(ctx: StepCtx, step: Step) {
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
    for (const requirement of requirements) {
      if ("ci" in requirement && !(await passingCi(gh, repo, head)))
        return { merge_pending: "Current CI has not passed" };
      if ("approvals" in requirement) {
        const decision = await reviewDecision(gh, repo, current);
        if (decision.changes || decision.approvals < requirement.approvals)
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
    return confirmation(observed);
  });
}
