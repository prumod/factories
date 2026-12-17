import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parse, stringify } from "yaml";
import { GitHubError } from "../src/adapters/github.js";
import { Engine } from "../src/engine.js";
import { nextOf } from "../src/blueprint.js";
import { load } from "../src/config.js";
import type { Dict } from "../src/config.js";
import { doImplement, doOpenPr, doVerify, execute } from "../src/steps.js";
import { validate } from "./helpers.js";
import { engineDefinition } from "./engine-definition.js";
import { expectNoGitHubToken, moveRun, stepFor, world } from "./step-harness.js";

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

async function ready() {
  const factory = definition([{ ci: "pass" }, { verdict: "pass" }, { approvals: 1 }]);
  factory.environment = "staging";
  const scenario = await world("implement", {}, factory);
  const { ctx, gh } = scenario;
  const change = await doImplement(ctx, scenario.run, stepFor(scenario));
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
  const review = { user: { id: 2, type: "User", login: "owner" }, state: "APPROVED", commit_id: head };
  const checks = { total_count: 1, workflow_runs: [{ head_sha: head, status: "completed", conclusion: "success" }] };
  const writes: Array<unknown> = [];
  const settings = { refuse: false, confirm: true, permission: "write", reviews: [review] };
  ctx.gh = {
    text: gh.text.bind(gh),
    paged: async (path, params, limit) =>
      path.endsWith("/reviews") ? settings.reviews : gh.paged(path, params, limit),
    json: async (method, path, options) => {
      if (method === "GET" && /\/pulls\/\d+$/.test(path)) return { ...current, number: gh.pulls[0]!.number };
      if (path.endsWith("/git/ref/heads/main")) return { object: { sha: scenario.base } };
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
  return { scenario, settings, current, review, checks, writes, open, head, run };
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
  settings.reviews.push({ user: other, state: "CHANGES_REQUESTED", commit_id: scenario.base });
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
