import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { parse, stringify } from "yaml";
import { GitHubError } from "../src/adapters/github.js";
import { Engine } from "../src/engine.js";
import { nextOf } from "../src/blueprint.js";
import { load } from "../src/config.js";
import type { Dict } from "../src/config.js";
import { doImplement, doOpenPr, doVerify, execute } from "../src/steps.js";
import { AUTHOR, sh, tmp } from "./fakes.js";
import { build } from "../src/records.js";
import { repoRoot } from "../src/paths.js";
import { validate } from "./helpers.js";
import { engineDefinition } from "./engine-definition.js";
import { implementResult, expectNoGitHubToken, moveRun, stepFor, world } from "./step-harness.js";

function definitionFolder(requirements: unknown) {
  const root = engineDefinition();
  const file = join(root, "factory.yaml");
  const factory = parse(readFileSync(file, "utf8"));
  factory.merge = { enabled: true };
  factory.blueprint.stages.verify.to = "land";
  factory.blueprint.stages.land = { action: "merge", require: requirements };
  writeFileSync(file, stringify(factory));
  return root;
}

function definition(requirements: unknown) {
  return load(definitionFolder(requirements), undefined, {
    repo: "prumod/factory-test",
    path: ".prumod-factory",
    sha: "a".repeat(40),
  });
}

test.each(
  [
    undefined,
    null,
    [{ ci: "skip" }],
    [{ ci: "pass", verdict: "pass" }],
    [{ approvals: 0 }],
    [{ approvals: 1 }, { approvals: 2 }],
  ].map((requirements) => ({ requirements })),
)("rejects malformed or missing require $requirements", ({ requirements }) => {
  const result = validate(definitionFolder(requirements));
  expect(result.returncode).toBe(1);
  expect(result.stderr).toMatch(/require/i);
  expect(() => definition(requirements)).toThrow(/require/i);
});

test("an explicit empty list is a valid trusted terminal action", () => {
  const factory = definition([]);
  const blueprint = factory.blueprint!;
  expect(nextOf(blueprint, blueprint.stages.get("verify")!.routes[0]!)).toEqual({ kind: "terminal", outcome: "merge" });
  expect(blueprint.mergeActions?.get("land")).toEqual([]);
  expect(factory.mergeEnabled).toBe(false);
});

const low = { level: "low", why: "The spelling correction leaves runtime behavior unchanged." };
const lowRatings = { impact: low, verification: low, alignment: low, rollback: low, detection: low };
async function ready(risk?: { method: "pr-risk" | "merge-risk"; files: Record<string, string> }) {
  const factory = definition([{ ci: "pass" }, { verdict: "pass" }, ...(risk ? [] : [{ approvals: 1 }])]);
  if (risk) factory.raw.merge.review = { method: risk.method, model: "gemini-test", provider: "agy", checks: ["test"] };
  factory.environment = "staging";
  const scenario = await world("implement", {}, factory);
  const { ctx, gh } = scenario;
  if (risk) {
    const auth = join(tmp("review-"), "fake");
    writeFileSync(auth, "{}");
    ctx.credentials = { claudeOauthToken: () => "test-token", agyAuthFile: () => auth };
    if (risk.method === "pr-risk") {
      const workspace = ctx.pushBroker.workspace(scenario.run);
      await workspace.checkoutWorkBranch();
      sh(workspace.path, "git checkout -q main", AUTHOR);
      writeFileSync(join(workspace.path, ".pr-risk.json"), readFileSync(join(repoRoot(), ".pr-risk.json")));
      mkdirSync(join(workspace.path, "docs"));
      writeFileSync(join(workspace.path, "docs/running.md"), "Runnning\n");
      sh(workspace.path, "git add . && git commit -qm policy && git push -q origin main", AUTHOR);
      scenario.base = sh(workspace.path, "git rev-parse HEAD");
    }
    scenario.results.implement = (call) =>
      implementResult(call, (root) => {
        for (const [name, text] of Object.entries(risk.files)) {
          mkdirSync(dirname(join(root, name)), { recursive: true });
          writeFileSync(join(root, name), text);
        }
      });
    scenario.results.risk = () => ({ skill: "risk", ratings: lowRatings });
  }
  const coder = stepFor(scenario);
  const change = await doImplement(ctx, scenario.run, coder);
  await ctx.db.updateStep(coder.id, { models_used: ["claude-test"] });
  const head = change.head_sha;
  const verification = moveRun(scenario, "verify", { head_sha: head, branch: scenario.branch });
  const verifyStep = stepFor(scenario);
  const verdict = await doVerify(ctx, verification, verifyStep);
  if (verdict.verdict !== "pass") throw new Error("Fixture failed verification");
  await new Engine({ ...ctx, execute }).onSuccess(verification, {
    ...verifyStep,
    status: "succeeded",
    outcome: verdict,
  });
  const run = (await ctx.db.getRun(verification.id))!;
  if (run.state !== "OPEN_PR" || run.pr?.merge_action !== "land")
    throw new Error("Fixture failed to enter trusted delivery");
  const repo = { full_name: factory.currentTargetRepo };
  const current: Dict = {
    state: "open",
    draft: false,
    user: { id: 1 },
    head: { sha: head, ref: scenario.branch, repo },
    base: { ref: "main", sha: scenario.base, repo },
    merged: false,
    merged_at: null,
    merge_commit_sha: null,
  };
  const review = {
    id: 76,
    body: "Adjust handling",
    user: { id: 2, type: "User", login: "owner" },
    state: "APPROVED",
    commit_id: head,
  };
  const checks = { total_count: 1, workflow_runs: [{ head_sha: head, status: "completed", conclusion: "success" }] };
  const writes: Array<unknown> = [];
  const settings = {
    refuse: false,
    confirm: true,
    permission: "write",
    reviews: risk ? [] : [review],
    strict: true,
    bypass: "never",
    ciApp: 15_368,
    tip: scenario.base,
    secondCheck: "",
  };
  const published: Array<Dict> = [];
  ctx.gh = {
    text: gh.text.bind(gh),
    paged: async (path, params, limit) => {
      if (path.includes("/rules/branches/")) {
        return [
          {
            type: "required_status_checks",
            ruleset_id: 15,
            parameters: {
              strict_required_status_checks_policy: settings.strict,
              required_status_checks: [
                { context: "test", integration_id: 15_368 },
                ...["factory/verdict", "factory/tamper", "factory/risk"].map((context) => ({
                  context,
                  integration_id: 42,
                })),
              ],
            },
          },
        ];
      }
      if (path.endsWith("/reviews")) return settings.reviews;
      if (path.endsWith("/reviews/76/comments")) {
        return [{ user: review.user, path: "payments/bill.ts", line: 1, body: "Check the total" }];
      }
      return gh.paged(path, params, limit);
    },
    json: async (method, path, options) => {
      if (path.endsWith("/rulesets/15"))
        return { id: 15, enforcement: "active", current_user_can_bypass: settings.bypass };
      if (path.endsWith("/check-runs")) {
        if (method === "POST") {
          const created = { ...Object(options?.json), id: published.length + 2, app: { id: 42 } };
          published.push(created);
          return created;
        }
        const items = [
          {
            id: 1,
            head_sha: head,
            name: "test",
            app: { id: settings.ciApp },
            status: "completed",
            conclusion: "success",
          },
          ...published,
          ...(settings.secondCheck
            ? [
                {
                  id: 33,
                  head_sha: head,
                  name: "test",
                  app: { id: settings.ciApp },
                  status: "completed",
                  conclusion: settings.secondCheck,
                },
              ]
            : []),
        ];
        return { total_count: items.length, check_runs: items };
      }
      if (method === "GET" && /\/pulls\/\d+$/.test(path)) return { ...current, number: gh.pulls[0]!.number };
      if (path.endsWith("/git/ref/heads/main")) return { object: { sha: settings.tip } };
      if (method === "GET" && path.endsWith("/permission")) return { permission: settings.permission };
      if (method === "GET" && path.endsWith("/actions/runs") && options?.params?.head_sha === head) return checks;
      if (method === "PUT" && path.endsWith("/merge")) {
        writes.push(options?.json);
        if (settings.refuse) throw new GitHubError("405: protected branch", 405);
        if (settings.confirm)
          Object.assign(current, {
            state: "closed",
            merged: true,
            merged_at: "2026-01-02T00:00:00Z",
            merge_commit_sha: "b".repeat(40),
          });
        return { merged: true };
      }
      return gh.json(method, path, options);
    },
  };
  const open = async () => doOpenPr(ctx, (await ctx.db.getRun(run.id))!, stepFor(scenario));
  return { scenario, settings, current, review, checks, writes, open, head, run, published };
}

test("all requirements pass and replay observes the merged PR without a second write", async () => {
  const { scenario, writes, open, head } = await ready();
  const result = await open();
  const replay = await open();
  await new Engine({ ...scenario.ctx, execute }).onSuccess(
    (await scenario.mem.getRun(scenario.run.id))!,
    stepFor(scenario, { status: "succeeded", outcome: replay }),
  );
  expect(await scenario.mem.getRun(scenario.run.id)).toMatchObject({
    state: "DONE",
    pr: { done: true, merge_commit_sha: "b".repeat(40) },
  });
  expect(result.merge_commit_sha).toBe("b".repeat(40));
  expect(replay.merge_commit_sha).toBe(result.merge_commit_sha);
  expect(writes).toEqual([{ sha: head }]);
  expectNoGitHubToken(scenario);
});

test.each([
  "old verdict",
  "no approval",
  "stale review",
  "dismissed",
  "read access",
  "other CI head",
  "neutral CI",
  "other base",
  "draft",
  "production",
])("does not merge with %s", async (reason) => {
  const { scenario, writes, open, settings, current, review, checks, run } = await ready();
  if (reason === "old verdict")
    await scenario.mem.updateRun(run.id, { verdict: { ...run.verdict, commit_sha: scenario.base } });
  if (reason === "no approval") settings.reviews = [];
  if (reason === "stale review") review.commit_id = scenario.base;
  if (reason === "dismissed") settings.reviews.push({ ...review, state: "DISMISSED" });
  if (reason === "read access") settings.permission = "read";
  if (reason === "other CI head") checks.workflow_runs[0]!.head_sha = scenario.base;
  if (reason === "neutral CI") checks.workflow_runs[0]!.conclusion = "neutral";
  if (reason === "other base") current.base.ref = "release";
  if (reason === "draft") current.draft = true;
  if (reason === "production") scenario.ctx.cfg.environment = null;
  const result = await open();
  expect(writes).toEqual([]);
  expect(result.merge_commit_sha).toBeUndefined();
  if (reason === "old verdict") expect(result.invalidated).toBe(true);
  else if (reason === "other base" || reason === "draft") expect(result.merge_error).toBeTruthy();
  else if (reason === "production") expect(result.ci).toBe("success");
  else expect(result.merge_pending).toBeTruthy();
});

test.each([true, false])("records a refusal or a missing confirmation (refused %s)", async (refuse) => {
  const { settings, open, writes } = await ready();
  settings.refuse = refuse;
  settings.confirm = false;
  const result = await open();
  expect(result.merge_error).toContain(refuse ? "protected branch" : "not confirmed");
  expect(writes).toHaveLength(1);
});

test("an outstanding change request blocks a newer approval until resolved on the same PR", async () => {
  const { scenario, writes, open, settings, review, head } = await ready();
  const other = { id: 3, type: "User", login: "maintainer" };
  settings.reviews.push({ ...review, user: other, state: "CHANGES_REQUESTED", commit_id: scenario.base });
  const waiting = await open();
  const attempts = writes.length;
  settings.reviews.push({ ...review, user: other });
  const result = await open();
  expect(waiting.merge_pending).toBeTruthy();
  expect(attempts).toBe(0);
  expect(result.merge_commit_sha).toBeTruthy();
  expect(scenario.gh.pulls).toHaveLength(1);
  expect(writes).toEqual([{ sha: head }]);
});

test("a new PR head during CI goes back to verification without a merge", async () => {
  const { current, scenario, writes, open } = await ready();
  current.head.sha = "d".repeat(40);
  const outcome = await open();
  await new Engine({ ...scenario.ctx, execute }).onSuccess(
    (await scenario.mem.getRun(scenario.run.id))!,
    stepFor(scenario, { status: "succeeded", outcome }),
  );
  expect(await scenario.mem.getRun(scenario.run.id)).toMatchObject({ state: "verify", head_sha: current.head.sha });
  expect(writes).toEqual([]);
});

test.each(["merge-risk", "pr-risk"] as const)(
  "low-risk docs through %s merge with no human approval",
  async (method) => {
    const { scenario, writes, open, head, published } = await ready({
      method,
      files: { "docs/running.md": method === "pr-risk" ? "Running\n" : "line\n".repeat(10) },
    });
    const result = await open();
    const saved = await scenario.mem.getRun(scenario.run.id);
    const record = await build(saved!, scenario.ctx.db, scenario.ctx.cfg);
    const ticket = await scenario.ctx.intake.get(saved!.issue_ref);
    expect(ticket.state).toBe("closed");
    expect(record.pr).toMatchObject({ risk: saved?.pr?.risk });
    expect(saved?.pr?.risk).toMatchObject({
      method,
      overall: "low",
      merger: "agent",
      head,
      base: scenario.base,
      lines: method === "pr-risk" ? 2 : 10,
    });
    expect(result.merge_commit_sha).toBeTruthy();
    expect(published.map((check) => check.name)).toEqual(["factory/verdict", "factory/tamper", "factory/risk"]);
    expect(writes).toEqual([{ sha: head }]);
    expectNoGitHubToken(scenario);
  },
);

test.each(["auth/session.ts", "docs/long.md", ".pr-risk.json"])(
  "human review for %s waits, notifies once and merges after approval",
  async (file) => {
    const { scenario, writes, open, settings, review, head } = await ready({
      method: file === ".pr-risk.json" ? "pr-risk" : "merge-risk",
      files: {
        "docs/running.md": "Running\n",
        [file]:
          file === ".pr-risk.json" ? '{"agentClears":"high"}' : "line\n".repeat(file === "docs/long.md" ? 201 : 1),
      },
    });
    const pending = await open();
    const count = writes.length;
    settings.reviews.push(review);
    const approved = await open();
    expect(pending.merge_pending).toContain("human");
    expect(count).toBe(0);
    expect(scenario.gh.comments.filter((comment) => comment.body.includes("Human review required"))).toHaveLength(1);
    expect(scenario.agentCalls.filter((call) => call.skill === "risk")).toHaveLength(1);
    expect(approved.merge_commit_sha).toBeTruthy();
    expect(writes).toEqual([{ sha: head }]);
  },
);

test("changes requested send the verified run back to implementation", async () => {
  const { scenario, settings, review, open, writes } = await ready({
    method: "merge-risk",
    files: { "payments/bill.ts": "change" },
  });
  settings.reviews.push({ ...review, state: "CHANGES_REQUESTED" });
  const outcome = await open();
  await new Engine({ ...scenario.ctx, execute }).onSuccess(
    (await scenario.mem.getRun(scenario.run.id))!,
    stepFor(scenario, { status: "succeeded", outcome }),
  );
  expect(await scenario.mem.getRun(scenario.run.id)).toMatchObject({
    state: "implement",
    fix_attempts: 1,
    feedback: { source: "review", requests: [{ body: "Adjust handling", comments: [{ body: "Check the total" }] }] },
  });
  expect(writes).toEqual([]);
});

test("a check from the wrong App cannot substitute for CI", async () => {
  const { settings, open, writes, published } = await ready({ method: "merge-risk", files: { "docs/fix.md": "fix" } });
  settings.ciApp = 77;
  expect((await open()).merge_pending).toContain("checks");
  expect(published).toEqual([]);
  expect(writes).toEqual([]);
});

test("a missing or malformed assessment never authorizes a merge", async () => {
  const { scenario, open, writes, published } = await ready({ method: "merge-risk", files: { "docs/fix.md": "fix" } });
  scenario.results.risk = () => ({ skill: "risk", overall: "low", merger: "agent" });
  await expect(open()).rejects.toThrow(/schema/);
  expect(published).toEqual([]);
  expect(writes).toEqual([]);
});

test("a base change while waiting invalidates the report and blocks even an approval", async () => {
  const { scenario, open, writes, settings, review } = await ready({
    method: "merge-risk",
    files: { "infra/demo": "change" },
  });
  const first = await open();
  const remote = scenario.remote;
  const root = tmp("base-move-");
  sh(
    root,
    `git clone -q ${remote} base && cd base && echo advanced > changed && git add changed && git commit -qm advance && git push -q origin main`,
    AUTHOR,
  );
  settings.reviews.push(review);
  const next = await open();
  expect(first.merge_pending).toContain("human");
  expect(next.invalidated).toBe(true);
  expect(next.remote_sha).not.toBe(review.commit_id);
  expect(sh(root, "cd base && git fetch -q origin && git rev-parse origin/" + scenario.branch)).toBe(next.remote_sha);
  expect(sh(root, "cd base && git rev-parse " + next.remote_sha + "^2")).toBe(
    sh(root, "cd base && git rev-parse main"),
  );
  expect(writes).toEqual([]);
});

test("missing strict branch rules stop the assessment and merge", async () => {
  const { settings, open, writes, published } = await ready({ method: "merge-risk", files: { "docs/fix.md": "fix" } });
  settings.strict = false;
  await expect(open()).rejects.toThrow(/strict/);
  expect(published).toEqual([]);
  expect(writes).toEqual([]);
});

test("every matching CI job must pass including push and PR jobs, then the same delivery proceeds", async () => {
  const { open, settings, writes, head, scenario } = await ready({
    method: "merge-risk",
    files: { "docs/fix.md": "fix" },
  });
  settings.secondCheck = "failure";
  const first = await open();
  const assessed = scenario.agentCalls.some((call) => call.skill === "risk");
  settings.secondCheck = "success";
  const result = await open();
  expect(first.merge_pending).toBeTruthy();
  expect(assessed).toBe(false);
  expect(result.merge_commit_sha).toBeTruthy();
  expect(writes).toEqual([{ sha: head }]);
});

test("a moved base at final preflight and a disabled pending action cannot finish delivery", async () => {
  const { open, settings, writes, scenario } = await ready({ method: "merge-risk", files: { "docs/fix.md": "fix" } });
  settings.tip = "e".repeat(40);
  const pending = await open();
  scenario.ctx.cfg.environment = null;
  const disabled = await open();
  expect(pending.merge_pending).toContain("advanced");
  expect(disabled.merge_error).toContain("removed");
  expect(writes).toEqual([]);
});

test("a second author model from the reviewer's family prevents automatic clearance", async () => {
  const { open, scenario, writes } = await ready({ method: "pr-risk", files: { "docs/running.md": "Running\n" } });
  const coder = (await scenario.ctx.db.stepsForRun(scenario.run.id)).find((item) => item.role === "coder")!;
  await scenario.ctx.db.updateStep(coder.id, { models_used: ["claude-test", "gemini-test"] });
  const waiting = await open();
  expect(waiting.merge_pending).toContain("human");
  expect(writes).toEqual([]);
});

test("the repaired head waits for the requester to re-review without spending another fix attempt", async () => {
  const { settings, review, scenario, open, writes, head } = await ready({
    method: "merge-risk",
    files: { "payments/bill.ts": "fixed" },
  });
  settings.reviews.push({ ...review, state: "CHANGES_REQUESTED", commit_id: scenario.base });
  const waiting = await open();
  settings.reviews.push(review);
  const approved = await open();
  expect(waiting.merge_pending).toContain("re-review");
  expect(waiting.changes_requested).toBeUndefined();
  expect(approved.merge_commit_sha).toBeTruthy();
  expect(writes).toEqual([{ sha: head }]);
});

test("even strict checks cannot authorize an App with bypass access", async () => {
  const { settings, open, writes, published } = await ready({ method: "merge-risk", files: { "docs/a.md": "fix" } });
  settings.bypass = "pull_requests_only";
  await expect(open()).rejects.toThrow(/bypass/);
  expect(published).toEqual([]);
  expect(writes).toEqual([]);
});

test("recording an independent risk report preserves concurrent updates to run.pr", async () => {
  const { scenario, open } = await ready({ method: "merge-risk", files: { "docs/a.md": "fix" } });
  const originalRisk = scenario.results.risk;
  let concurrentUpdate: Promise<void> = Promise.resolve();
  scenario.results.risk = (call) => {
    concurrentUpdate = scenario.ctx.db.getRun(scenario.run.id).then(async (live) => {
      if (live)
        await scenario.ctx.db.updateRun(scenario.run.id, { pr: { ...live.pr, concurrent_marker: "preserved" } });
    });
    return originalRisk!(call);
  };
  await open();
  await concurrentUpdate;
  const stored = await scenario.ctx.db.getRun(scenario.run.id);
  expect(stored?.pr?.concurrent_marker).toBe("preserved");
  expect(stored?.pr?.risk?.overall).toBe("low");
});
