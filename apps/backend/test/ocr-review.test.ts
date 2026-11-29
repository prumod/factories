/** Unit tests for batched OCR + agy code review (src/ocr-review.ts) and its VERIFY integration. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import {
  buildBatches,
  mergeBatchResults,
  parseAgyOutput,
  parseNumstat,
  parseOcrRuleGroups,
} from "../src/ocr-review.js";
import type { BatchRunResult } from "../src/ocr-review.js";
import type { CodeReviewConfig } from "../src/config.js";
import { doImplement, doVerify } from "../src/steps.js";
import { tmp } from "./fakes.js";
import { implementResult, moveRun, PLAN_OK, stepFor, world } from "./step-harness.js";
import type { World } from "./step-harness.js";

const BASE_CFG: CodeReviewConfig = {
  enabled: true,
  mode: "shadow",
  provider: "agy-ocr",
  model: "test-model",
  maxFilesPerBatch: 4,
  maxLinesPerBatch: 400,
  batchConcurrency: 3,
  batchTimeoutS: 180,
  ruleFile: ".opencodereview/rule.json",
};

describe("ocr-review pure helpers", () => {
  test("parseNumstat handles normal files, binaries, and renames", () => {
    const out = [
      "120\t30\tapps/backend/src/chat.ts",
      "-\t-\tassets/logo.png",
      "10\t5\tapps/backend/src/{old.ts => new.ts}",
      "3\t1\told-name.ts => new-name.ts",
    ].join("\n");
    const counts = parseNumstat(out);
    expect(counts.get("apps/backend/src/chat.ts")).toBe(150);
    expect(counts.get("assets/logo.png")).toBe(0);
    expect(counts.get("apps/backend/src/new.ts")).toBe(15);
    expect(counts.get("new-name.ts")).toBe(4);
  });

  test("buildBatches enforces both file count and line budget per rule group", () => {
    const groups = parseOcrRuleGroups(
      JSON.stringify({
        groups: [
          {
            source: "custom",
            pattern: "src/**/*.ts",
            rule: "check security",
            files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
          },
          {
            source: "system",
            pattern: "default",
            rule: "general",
            files: ["README.md"],
          },
        ],
      }),
      [],
    );
    const lines = new Map([
      ["a.ts", 250],
      ["b.ts", 200], // 250 + 200 > 400 -> starts new batch
      ["c.ts", 100], // 200 + 100 <= 400 -> same batch
      ["d.ts", 500], // > 400 -> alone in its own batch
      ["e.ts", 20], // starts new batch
      ["README.md", 10],
    ]);
    const batches = buildBatches(groups, lines, 4, 400);
    expect(batches.map((b) => ({ label: b.label, files: b.files, lines: b.lines }))).toEqual([
      { label: "custom:src/**/*.ts (1/4)", files: ["a.ts"], lines: 250 },
      { label: "custom:src/**/*.ts (2/4)", files: ["b.ts", "c.ts"], lines: 300 },
      { label: "custom:src/**/*.ts (3/4)", files: ["d.ts"], lines: 500 },
      { label: "custom:src/**/*.ts (4/4)", files: ["e.ts"], lines: 20 },
      { label: "system:default", files: ["README.md"], lines: 10 },
    ]);
  });

  test("parseAgyOutput extracts structured output and handles non-JSON prefix lines", () => {
    const stdout = [
      "AGY_WARN: minor notice",
      JSON.stringify({
        status: "SUCCESS",
        duration_seconds: 12.34,
        usage: { total_tokens: 42_000 },
        structured_output: {
          verdict: "fail",
          tamper_check: "clean",
          summary: "Missing CSRF guard",
          checks: [{ name: "csrf", result: "fail", detail: "add csrf() middleware" }],
        },
      }),
    ].join("\n");
    const parsed = parseAgyOutput(stdout, "", 0);
    expect(parsed).toEqual({
      ok: true,
      verdict: "fail",
      tamperCheck: "clean",
      summary: "Missing CSRF guard",
      checks: [{ name: "csrf", result: "fail", detail: "add csrf() middleware" }],
      durationS: 12.3,
      totalTokens: 42_000,
    });
  });

  test("mergeBatchResults reports partial failures without dropping passing findings", () => {
    const batchResults: Array<BatchRunResult> = [
      {
        index: 1,
        label: "custom:src (1/2)",
        files: ["a.ts"],
        lines: 50,
        ok: true,
        verdict: "fail",
        checks: [{ name: "csrf", result: "fail", detail: "missing guard" }],
        durationS: 10,
        totalTokens: 1000,
      },
      {
        index: 2,
        label: "custom:src (2/2)",
        files: ["b.ts"],
        lines: 80,
        ok: false,
        verdict: "error",
        checks: [],
        durationS: 180,
        totalTokens: 500,
        error: "timeout",
      },
    ];
    const merged = mergeBatchResults(BASE_CFG, batchResults, 181.2);
    expect(merged.status).toBe("partial");
    expect(merged.verdict).toBe("fail");
    expect(merged.total_tokens).toBe(1500);
    expect(merged.checks).toEqual([
      { name: "[custom:src (1/2)] csrf", result: "fail", detail: "missing guard" },
      { name: "[custom:src (2/2)] batch-error", result: "fail", detail: "Files: b.ts. Error: timeout" },
    ]);
  });
});

describe("VERIFY code_review integration", () => {
  async function implemented(edit?: (repo: string) => void): Promise<World> {
    const w = await world("implement", { plan: PLAN_OK });
    if (edit) w.results.implement = (c) => implementResult(c, edit);
    await doImplement(w.ctx, w.run, stepFor(w));
    moveRun(w, "verify", { head_sha: w.mem.runs.get("run-1")!.head_sha });
    return w;
  }

  test("shadow mode skips cleanly when auth file is missing and never affects primary verdict", async () => {
    const w = await implemented();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const step = stepFor(w);
    const prevAuth = process.env.FACTORY_AGY_AUTH_FILE;
    const prevReview = w.ctx.cfg.raw.code_review;
    process.env.FACTORY_AGY_AUTH_FILE = join(tmp("missing-auth-"), "nope");
    w.ctx.cfg.raw.code_review = { enabled: true, mode: "shadow", provider: "agy-ocr", model: "test-model" };
    try {
      const v = await doVerify(w.ctx, run, step);
      expect(v.verdict).toBe("pass");
      expect(v.shadow_review).toMatchObject({
        mode: "shadow",
        provider: "agy-ocr",
        status: "skipped",
        verdict: "error",
      });
      // Shadow artifact is saved locally, NOT added to evidence_files (so it never pushes to GitHub).
      const localShadow = join(w.ctx.dataDir!, "runs", "run-1", "shadow-review", `${step.id}.json`);
      expect(existsSync(localShadow)).toBe(true);
      expect(v.evidence_files.every((p: string) => !p.includes("shadow-review"))).toBe(true);
    } finally {
      if (prevAuth === undefined) delete process.env.FACTORY_AGY_AUTH_FILE;
      else process.env.FACTORY_AGY_AUTH_FILE = prevAuth;
      if (prevReview === undefined) delete w.ctx.cfg.raw.code_review;
      else w.ctx.cfg.raw.code_review = prevReview;
    }
  });

  test("shadow mode runs ocr + agy, cleans up auth token, and leaves primary verdict passing on shadow fail", async () => {
    const w = await implemented();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const step = stepFor(w);
    const authFile = join(tmp("agy-auth-"), "antigravity-oauth-token");
    writeFileSync(authFile, "fake-oauth-token-1234567890", { mode: 0o600 });

    const origRun = w.sb.run.bind(w.sb);
    w.sb.run = async (id, command, opts) => {
      if (command.includes("ocr delegate rule")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            groups: [{ source: "custom", pattern: "src/*.js", rule: "check bugs", files: ["src/sub.js"] }],
          }),
          stderr: "",
        };
      }
      if (command.includes("agy --output-format json")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            duration_seconds: 5.2,
            usage: { total_tokens: 9000 },
            structured_output: {
              skill: "verify",
              verdict: "fail",
              tamper_check: "clean",
              commit_sha: run.head_sha,
              summary: "Found edge-case bug",
              checks: [{ name: "edge-case", result: "fail", detail: "src/sub.js:1 missing NaN check" }],
              evidence: [],
            },
          }),
          stderr: "",
        };
      }
      return origRun(id, command, opts);
    };

    const prevAuth = process.env.FACTORY_AGY_AUTH_FILE;
    const prevReview = w.ctx.cfg.raw.code_review;
    process.env.FACTORY_AGY_AUTH_FILE = authFile;
    w.ctx.cfg.raw.code_review = { enabled: true, mode: "shadow", provider: "agy-ocr", model: "test-model" };
    try {
      const v = await doVerify(w.ctx, run, step);
      expect(v.verdict).toBe("pass"); // shadow mode NEVER fails VERIFY
      expect(v.shadow_review).toMatchObject({
        mode: "shadow",
        status: "ok",
        verdict: "fail",
        total_tokens: 9000,
      });
      expect(v.shadow_review.checks).toEqual([
        { name: "[custom:src/*.js] edge-case", result: "fail", detail: "src/sub.js:1 missing NaN check" },
      ]);
      // Auth token must have been cleaned up from the sandbox.
      const sbRoot = w.sb.roots.get("sb-2")!;
      expect(existsSync(join(sbRoot, "home/agent/.gemini/antigravity-cli/antigravity-oauth-token"))).toBe(false);
      expect(existsSync(join(sbRoot, "workspace/.factory/.agy-oauth-stage"))).toBe(false);
      // Local shadow-review artifact records both primary and shadow verdicts.
      const saved = JSON.parse(
        readFileSync(join(w.ctx.dataDir!, "runs", "run-1", "shadow-review", `${step.id}.json`), "utf8"),
      );
      expect(saved.primary_verdict).toBe("pass");
      expect(saved.shadow_review.verdict).toBe("fail");
    } finally {
      if (prevAuth === undefined) delete process.env.FACTORY_AGY_AUTH_FILE;
      else process.env.FACTORY_AGY_AUTH_FILE = prevAuth;
      if (prevReview === undefined) delete w.ctx.cfg.raw.code_review;
      else w.ctx.cfg.raw.code_review = prevReview;
    }
  });

  test("enforce mode fails VERIFY when shadow review reports a failing check", async () => {
    const w = await implemented();
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const step = stepFor(w);
    const authFile = join(tmp("agy-auth-"), "antigravity-oauth-token");
    writeFileSync(authFile, "fake-oauth-token-1234567890", { mode: 0o600 });

    const origRun = w.sb.run.bind(w.sb);
    w.sb.run = async (id, command, opts) => {
      if (command.includes("ocr delegate rule")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            groups: [{ source: "custom", pattern: "src/*.js", rule: "check bugs", files: ["src/sub.js"] }],
          }),
          stderr: "",
        };
      }
      if (command.includes("agy --output-format json")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            duration_seconds: 3.1,
            usage: { total_tokens: 4500 },
            structured_output: {
              skill: "verify",
              verdict: "fail",
              tamper_check: "clean",
              commit_sha: run.head_sha,
              summary: "Blocking bug",
              checks: [{ name: "security", result: "fail", detail: "src/sub.js:1 critical bug" }],
              evidence: [],
            },
          }),
          stderr: "",
        };
      }
      return origRun(id, command, opts);
    };

    const prevAuth = process.env.FACTORY_AGY_AUTH_FILE;
    const prevReview = w.ctx.cfg.raw.code_review;
    process.env.FACTORY_AGY_AUTH_FILE = authFile;
    w.ctx.cfg.raw.code_review = { enabled: true, mode: "enforce", provider: "agy-ocr", model: "test-model" };
    try {
      const v = await doVerify(w.ctx, run, step);
      expect(v.verdict).toBe("fail");
      expect(v.checks).toContainEqual({
        name: "[custom:src/*.js] security",
        result: "fail",
        detail: "src/sub.js:1 critical bug",
      });
    } finally {
      if (prevAuth === undefined) delete process.env.FACTORY_AGY_AUTH_FILE;
      else process.env.FACTORY_AGY_AUTH_FILE = prevAuth;
      if (prevReview === undefined) delete w.ctx.cfg.raw.code_review;
      else w.ctx.cfg.raw.code_review = prevReview;
    }
  });
});
