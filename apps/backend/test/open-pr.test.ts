/** OPEN_PR, its wait for CI checks and the PR body (doOpenPr, waitForChecks and prBody in src/steps.ts). The world they run in is in step-harness.ts. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { assignmentFor } from "../src/blueprint.js";
import type { Run } from "../src/db.js";
import { doImplement, doOpenPr, doVerify, prBody, Superseded, waitForChecks } from "../src/steps.js";
import { remoteSha, sh, tmp } from "./fakes.js";
import {
  CFG,
  expectNoGitHubToken,
  GH_TOKEN,
  implementResult,
  moveRun,
  PLAN_OK,
  stepFor,
  world,
} from "./step-harness.js";
import type { World } from "./step-harness.js";

describe("OPEN_PR", () => {
  async function verified(): Promise<World> {
    const w = await world("implement", { plan: PLAN_OK });
    await doImplement(w.ctx, w.run, stepFor(w));
    moveRun(w, "verify", { head_sha: w.mem.runs.get("run-1")!.head_sha });
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const v = await doVerify(w.ctx, run, stepFor(w));
    moveRun(w, "OPEN_PR", { verdict: JSON.parse(w.ctx.redactor.text(JSON.stringify(v))) });
    return w;
  }

  test("a shutdown is not held by CI: the push hold ends once the PR is recorded, while the checks are still pending", async () => {
    const w = await verified();
    // doImplement runs without execute(), which records a step's end: release the implement step's hold here.
    for (const step of w.mem.steps.values()) w.ctx.pushBroker.endRecorded(step.id);
    const run = structuredClone(w.mem.runs.get("run-1")!);
    let idleWhileChecksPend: boolean | null = null;
    w.gh.workflowRuns = async () => {
      idleWhileChecksPend ??= await w.ctx.pushBroker.idle(1000);
      return [{ name: "ci", status: "in_progress" }];
    };
    await doOpenPr(w.ctx, run, stepFor(w, { id: "run-1-s4-t2", try: 2 }));
    expect(idleWhileChecksPend).toBe(true);
  });

  test("the factory never merges: no request to GitHub merges the PR, whatever the run did", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    await doOpenPr(w.ctx, run, stepFor(w));
    await doOpenPr(w.ctx, run, stepFor(w, { id: "run-1-s4-t2", try: 2 }));
    const merges = w.gh.calls.filter((c) => /merge/i.test(c));
    expect(merges).toEqual([]);
    expect(w.gh.pulls[0]!.merged_at).toBeNull();
  });

  test("opens the PR once, labels it, links it on the issue once and mirrors it; a repeat updates instead", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    const label = CFG.issueTriggers()[0]!.filter.labels[0];
    expect(w.gh.pulls).toHaveLength(1);
    const pr = w.gh.pulls[0]!;
    expect(pr).toMatchObject({
      head: w.branch,
      base: CFG.baseBranch,
      title: "Add subtraction (factory #7)",
      labels: [label],
    });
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
    const opened = () => w.mem.outbox.filter((e) => e.kind === "pr_opened");
    expect(opened().map((e) => e.payload)).toEqual([{ number: pr.number, url: pr.html_url }]);
    expect(w.gh.comments[0]!.body).toContain(CFG.emit("pr-opened", { ...run, pr: { url: pr.html_url } }, {}));
    expect(w.clock.slept).toEqual([1500]); // the link comment lands a second after the PR

    // Evidence branch: an orphan commit by the factory's git author holding the evidence files.
    const ev = `refs/heads/${w.branch}-evidence`;
    const a = CFG.raw.git_author;
    expect(sh(w.remote, `git log --format='%an <%ae>|%P|%s' ${ev}`)).toBe(
      `${a.name} <${a.email}>||Evidence for factory run run-1`,
    );
    expect(sh(w.remote, `git ls-tree --name-only ${ev}`).split("\n")).toEqual([
      "notes.txt",
      "shot.png",
      "test-command-output.txt",
    ]);
    expect(pr.body).toContain(
      `![shot.png](https://github.com/${CFG.targetRepo}/blob/${w.branch}-evidence/shot.png?raw=true)`,
    );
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

  test("a PR on the branch that was closed without merging is left alone: the run opens a new PR and records that one", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.gh.pulls.push({
      number: 90,
      head: w.branch,
      base: CFG.baseBranch,
      title: "old",
      body: "old",
      state: "closed",
      labels: [],
      merged_at: null,
      html_url: "https://github.example.test/pull/90",
    });
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    expect(out.pr_number).not.toBe(90);
    expect(w.gh.pulls).toHaveLength(2);
    expect(w.gh.pulls[0]).toMatchObject({ number: 90, state: "closed", title: "old", body: "old" });
    expect(w.gh.pulls[1]).toMatchObject({ number: out.pr_number, state: "open", head: w.branch });
    expect(w.mem.runs.get("run-1")!.pr).toMatchObject({ number: out.pr_number, url: w.gh.pulls[1]!.html_url });
    expect(w.clock.slept).toEqual([1500]); // a new PR's link comment waits a second, as for any first opening

    // A retry reuses the new PR: the closed one is never patched.
    const again = await doOpenPr(w.ctx, run, stepFor(w, { id: "run-1-s4-t2", try: 2 }));
    expect(again.pr_number).toBe(out.pr_number);
    expect(w.gh.pulls).toHaveLength(2);
    expect(w.gh.calls).not.toContain(`PATCH /repos/${CFG.targetRepo}/pulls/90`);
  });

  test("a merged PR on the branch is reused, not replaced", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.gh.pulls.push({
      number: 91,
      head: w.branch,
      base: CFG.baseBranch,
      title: "old",
      body: "old",
      state: "closed",
      labels: [],
      merged_at: "2026-11-26T00:00:00Z",
      html_url: "https://github.example.test/pull/91",
    });
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    expect(out.pr_number).toBe(91);
    expect(w.gh.pulls).toHaveLength(1);
  });

  test("a verdict that no longer matches the branch head is invalidated: no PR", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    sh(w.remote, `git update-ref refs/heads/${w.branch} ${w.base}`); // someone moved the branch
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    expect(out).toEqual({
      invalidated: true,
      remote_sha: w.base,
      reason: `verdict is for ${run.head_sha}, branch head is ${w.base}`,
    });
    expect(w.gh.pulls).toEqual([]);
    sh(w.remote, `git update-ref -d refs/heads/${w.branch}`);
    const gone = await doOpenPr(w.ctx, run, stepFor(w, { id: "x2", try: 2 }));
    expect(gone).toEqual({
      invalidated: true,
      remote_sha: null,
      reason: `verdict is for ${run.head_sha}, branch head is None`,
    });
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

  test("CI failure is reported with each failing workflow run", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.gh.workflowRuns = async () => [
      { id: 1, name: "lint", status: "completed", conclusion: "success", html_url: "u1" },
      { id: 2, name: "test", status: "completed", conclusion: "failure", html_url: "u2" },
      { id: 3, name: "skip", status: "completed", conclusion: "skipped", html_url: "u3" },
    ];
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    expect(out.ci).toBe("failure");
    expect(out.ci_detail).toEqual([{ name: "test", conclusion: "failure", url: "u2" }]);
    expect(w.gh.calls).toContain(`GET /repos/${CFG.targetRepo}/actions/runs`);
  });

  test("a failed CI job's log reaches the fix feedback, so the coder can see the failing assertion", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.gh.workflowRuns = async () => [
      {
        id: 7,
        name: "Agent checks",
        status: "completed",
        conclusion: "failure",
        html_url: "https://ci.example.test/runs/7",
      },
    ];
    w.gh.workflowJobs = async () => [{ id: 70, name: "Agent checks", conclusion: "failure" }];
    w.gh.jobLog = async () =>
      [
        "2026-11-25T22:09:11.4575323Z   1) [chromium] › theme-choice › the page does not show the wrong theme before it appears",
        '2026-11-25T22:09:11.4576531Z     Expected: "dark|loading"',
        "2026-11-25T22:09:11.4576532Z     Received: null",
      ].join("\n");
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    expect(out.ci).toBe("failure");
    expect(out.ci_detail).toHaveLength(1);
    expect(out.ci_detail[0]).toMatchObject({ name: "Agent checks", url: "https://ci.example.test/runs/7" });
    expect(out.ci_detail[0].log).toContain("Received: null");
  });

  test("the fix attempt after a CI failure reads the failing job's log in feedback.json", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.gh.workflowRuns = async () => [
      {
        id: 7,
        name: "Agent checks",
        status: "completed",
        conclusion: "failure",
        html_url: "https://ci.example.test/runs/7",
      },
    ];
    w.gh.workflowJobs = async () => [{ id: 70, name: "Agent checks", conclusion: "failure" }];
    w.gh.jobLog = async () =>
      [
        '2026-11-25T22:09:11.4576531Z     Expected: "dark|loading"',
        "2026-11-25T22:09:11.4576532Z     Received: null",
      ].join("\n");
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    // The engine turns a CI failure into the next attempt's feedback (fixOrEscalate with source "ci").
    const fixRun = moveRun(w, "implement", { fix_attempts: 1, feedback: { source: "ci", checks: out.ci_detail } });
    let seen = "";
    w.results.implement = (call) => {
      seen = readFileSync(join(call.root, "workspace/.factory/feedback.json"), "utf8");
      return implementResult(call);
    };
    await doImplement(w.ctx, fixRun, stepFor(w));
    expect(JSON.parse(seen).checks[0].log).toContain("Received: null");
  });

  test("only the last 200 lines of a failed job's log reach the feedback", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.gh.workflowRuns = async () => [
      {
        id: 7,
        name: "Agent checks",
        status: "completed",
        conclusion: "failure",
        html_url: "https://ci.example.test/runs/7",
      },
    ];
    w.gh.workflowJobs = async () => [{ id: 70, name: "Agent checks", conclusion: "failure" }];
    w.gh.jobLog = async () => Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    const lines = out.ci_detail[0].log.split("\n");
    expect(lines).toHaveLength(200);
    expect(lines.at(-1)).toBe("line 300");
    expect(lines).not.toContain("line 100");
  });

  test("a log GitHub will not give does not stop the fix attempt: the run is still a CI failure, and the feedback says so", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.gh.workflowRuns = async () => [
      {
        id: 7,
        name: "Agent checks",
        status: "completed",
        conclusion: "failure",
        html_url: "https://ci.example.test/runs/7",
      },
    ];
    w.gh.workflowJobs = async () => [{ id: 70, name: "Agent checks", conclusion: "failure" }];
    w.gh.jobLog = async () => {
      throw new Error("GET /repos/o/r/actions/jobs/70/logs: HTTP 410: logs expired");
    };
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    expect(out.ci).toBe("failure");
    expect(out.ci_detail[0].log).toContain("the log of Agent checks unavailable");
    expect(out.ci_detail[0].log).toContain("logs expired");
  });

  test("a failed job past the first 100 jobs of the run still reaches the feedback", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.gh.workflowRuns = async () => [
      {
        id: 7,
        name: "Agent checks",
        status: "completed",
        conclusion: "failure",
        html_url: "https://ci.example.test/runs/7",
      },
    ];
    w.gh.workflowJobs = async () => [
      ...Array.from({ length: 149 }, (_, i) => ({ id: 1000 + i, name: `job ${i}`, conclusion: "success" })),
      { id: 150, name: "last job", conclusion: "failure" },
    ];
    w.gh.jobLog = async (id) => `log of job ${id}`;
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    expect(out.ci_detail[0].log).toBe("log of job 150");
  });

  test("a timed-out job's log reaches the feedback", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.gh.workflowRuns = async () => [
      {
        id: 7,
        name: "Agent checks",
        status: "completed",
        conclusion: "failure",
        html_url: "https://ci.example.test/runs/7",
      },
    ];
    w.gh.workflowJobs = async () => [{ id: 71, name: "slow suite", conclusion: "timed_out" }];
    w.gh.jobLog = async () => "the job ran past its limit";
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    expect(out.ci_detail[0].log).toBe("the job ran past its limit");
  });

  test("a CI log is redacted before it reaches the feedback", async () => {
    const w = await verified();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    w.gh.workflowRuns = async () => [
      {
        id: 7,
        name: "Agent checks",
        status: "completed",
        conclusion: "failure",
        html_url: "https://ci.example.test/runs/7",
      },
    ];
    w.gh.workflowJobs = async () => [{ id: 70, name: "Agent checks", conclusion: "failure" }];
    w.gh.jobLog = async () => `Authorization: Bearer ${GH_TOKEN}`;
    const out = await doOpenPr(w.ctx, run, stepFor(w));
    expect(out.ci_detail[0].log).not.toContain(GH_TOKEN);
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
        checks: [
          { name: "a", result: "pass", detail: "x|y" },
          { name: "b", result: "fail", detail: null },
        ],
        evidence_files: [testOut],
      },
    } as Run;
    const body = prBody(w.ctx, run, "factory/issue-7-x-evidence", ["log.txt", "s.PNG"], []);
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
        `**PASS** on \`abc\` by \`m-v\` (coder: \`${assignmentFor(CFG, "implement").model}\`). Tamper check: **clean**.`,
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
    const body = prBody(w.ctx, { ...w.run, plan: null, verdict: null }, null, [], []);
    expect(body).toBe(
      "Factory run `run-1` for #7. Closes #7.\n\nA human reviews and merges this PR. The factory never merges.",
    );
  });
});
