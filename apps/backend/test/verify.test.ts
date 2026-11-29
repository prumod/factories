/** VERIFY (doVerify in src/steps.ts). The world they run in is in step-harness.ts. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { assignmentFor } from "../src/blueprint.js";
import { doImplement, doVerify } from "../src/steps.js";
import { CFG, GH_TOKEN, implementResult, moveRun, PLAN_OK, stepFor, verifyResult, world } from "./step-harness.js";
import type { World } from "./step-harness.js";

describe("VERIFY", () => {
  async function implemented(edit?: (repo: string) => void): Promise<World> {
    const w = await world("implement", { plan: PLAN_OK });
    if (edit) w.results.implement = (c) => implementResult(c, edit);
    await doImplement(w.ctx, w.run, stepFor(w));
    moveRun(w, "verify", { head_sha: w.mem.runs.get("run-1")!.head_sha });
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
      model: assignmentFor(CFG, "verify").model,
      step_id: step.id,
      evidence_files: [join(dir, "test-command-output.txt"), join(dir, "notes.txt"), join(dir, "shot.png")],
    });
    expect(v.checks).toEqual([
      { name: "unit | tests", result: "pass", detail: "1 | 1 passed" },
      { name: "factory test command", result: "pass", detail: "`sh run-tests.sh` exited 0" },
    ]);
    expect(w.mem.steps.get(step.id)!.evidence).toEqual(v.evidence_files);
    expect(readFileSync(join(dir, "test-command-output.txt"), "utf8")).toBe("tests ran\n");
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("checked with [REDACTED]\n");
    expect(readFileSync(join(dir, "shot.png"), "latin1")).toContain(GH_TOKEN); // media is stored as is
    const ctxFile = JSON.parse(
      readFileSync(join(w.sb.roots.get("sb-2")!, "workspace/.factory/verify-context.json"), "utf8"),
    );
    expect(ctxFile).toEqual({
      base_sha: w.base,
      head_sha: run.head_sha,
      changed_files: [{ status: "A", path: "src/sub.js" }],
      factory_tamper_findings: [],
      test_command: "sh run-tests.sh",
    });
  });

  test("a deleted assertion is a factory tamper finding: suspicious and failed whatever the agent says", async () => {
    const w = await implemented((repo) =>
      writeFileSync(join(repo, "test/index.test.js"), "test('adds', () => {\n});\n"),
    );
    const run = structuredClone(w.mem.runs.get("run-1")!);
    const v = await doVerify(w.ctx, run, stepFor(w));
    expect(v.verdict).toBe("fail");
    expect(v.tamper_check).toBe("suspicious");
    expect(v.tamper_reasons).toEqual([
      "factory: removed or edited an assertion in test/index.test.js: expect(add(1, 2)).toBe(3);",
    ]);
  });

  test("a failing test command and a verdict on another commit both fail it; the factory names the real head", async () => {
    const w = await implemented((repo) =>
      writeFileSync(join(repo, "src/index.js"), "module.exports = (x, y) => x * y;\n"),
    );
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
