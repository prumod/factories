/** The sandbox plumbing every step shares (src/steps.ts): Claude result handling, execute, AgentSandbox and the input tarball. The world they run in is in step-harness.ts. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { assignmentFor } from "../src/blueprint.js";
import {
  AgentSandbox,
  buildTar,
  doImplement,
  doTriage,
  doVerify,
  execute,
  PHASE_HANDLERS,
  StepFailure,
  STAGE_HANDLERS,
} from "../src/steps.js";
import { tmp, writeIn } from "./fakes.js";
import { CFG, GH_TOKEN, moveRun, OAUTH, PLAN_OK, stepFor, TRIAGE_OK, world } from "./step-harness.js";

describe("Claude result handling", () => {
  test("no result file: StepFailure with the final result event and the stderr tail", async () => {
    const w = await world();
    w.sb.agent = (call) => {
      writeIn(
        call.root,
        "workspace/.factory/transcript.jsonl",
        JSON.stringify({ type: "result", subtype: "error_max_turns", result: "ran out" }) + "\n",
      );
      writeIn(call.root, "workspace/.factory/claude-stderr.txt", "boom\n");
      return 1;
    };
    await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow(
      "triage: no result file (claude exit 1; error_max_turns ran out; stderr: boom\n)",
    );
    expect(w.sb.deleted).toEqual(["sb-1"]); // the sandbox goes even when the step fails
  });

  test("a raw U+2028 inside the final result's text does not lose the result", async () => {
    const w = await world();
    w.sb.agent = (call) => {
      writeIn(
        call.root,
        "workspace/.factory/transcript.jsonl",
        JSON.stringify({ type: "result", subtype: "error_during_execution", result: "first second" }) + "\n",
      );
      return 1;
    };
    await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow("error_during_execution first second;");
  });

  test("records each model once, sorted by code point, skipping lines that are not messages", async () => {
    const w = await world();
    w.sb.agent = (call) => {
      const lines = [
        "[1,2]",
        "null",
        "not json",
        { type: "system", model: "b" },
        { type: "system", model: "" },
        { type: "assistant", message: null },
        { type: "assistant", message: { model: "B" } },
        { type: "result", modelUsage: null },
        { type: "result", modelUsage: { b: {}, a: {} } },
      ];
      writeIn(
        call.root,
        "workspace/.factory/transcript.jsonl",
        lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n",
      );
      writeIn(call.root, "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
      return 0;
    };
    const step = stepFor(w);
    await doTriage(w.ctx, w.run, step);
    expect(w.mem.steps.get(step.id)!.models_used).toEqual(["B", "a", "b"]);
  });

  test("a result that is not JSON or does not match its schema fails the step", async () => {
    const w = await world();
    w.sb.agent = (call) => writeIn(call.root, "workspace/.factory/result.json", "{nope");
    await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow(/^triage: result file is not JSON/);
    w.sb.agent = (call) =>
      writeIn(
        call.root,
        "workspace/.factory/result.json",
        JSON.stringify({ skill: "triage", decision: "maybe", summary: "", extra: 1 }),
      );
    const err = (await doTriage(w.ctx, w.run, stepFor(w, { id: "run-1-s2-t2", try: 2 })).catch(
      (error: unknown) => error,
    )) as Error;
    expect(err).toBeInstanceOf(StepFailure);
    expect(err.message).toMatch(/^triage: result does not match its schema: /);
    expect(err.message).toContain("(root): must NOT have additional properties");
    expect(err.message).toContain("decision: must be equal to one of the allowed values");
    expect(err.message).toContain("summary: must NOT have fewer than 1 characters");
  });

  test("without CLAUDE_CODE_OAUTH_TOKEN the step fails before Claude runs", async () => {
    const w = await world();
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    try {
      await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow("CLAUDE_CODE_OAUTH_TOKEN is not set");
      expect(w.agentCalls).toEqual([]);
    } finally {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = OAUTH;
    }
  });

  test("a failing runner setup command fails the step and the sandbox is still deleted", async () => {
    const w = await world();
    const name = assignmentFor(CFG, "triage").runner;
    const r = CFG.runners.get(name)!;
    const before = r.setupCommands;
    r.setupCommands = ["echo ready > /workspace/ready.txt", "echo nope >&2; exit 3"];
    try {
      await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow(
        `runner ${name} setup command failed (3): nope\n`,
      );
      expect(w.sb.commands.map((c) => c.command)).toContain(
        "cd /workspace/repo 2>/dev/null || cd /workspace; echo ready > /workspace/ready.txt",
      );
      expect(w.sb.deleted).toEqual(["sb-1"]);
    } finally {
      if (before === undefined) delete r.setupCommands;
      else r.setupCommands = before;
    }
  });

  test("a sandbox that fails to extract its inputs fails the step", async () => {
    const w = await world();
    w.sb.before.push((_id, cmd) =>
      cmd.startsWith("tar ") ? { exitCode: 2, stdout: "", stderr: "tar: broken" } : undefined,
    );
    await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow("could not load inputs into sandbox: tar: broken");
  });
});

describe("execute", () => {
  test("records the outcome redacted, or the failure redacted, and never throws", async () => {
    const w = await world("triage");
    w.results.triage = () => ({ ...TRIAGE_OK, summary: `clear ${GH_TOKEN}` });
    const ok = stepFor(w);
    await execute(w.ctx, ok.id);
    expect(w.mem.steps.get(ok.id)).toMatchObject({
      status: "succeeded",
      outcome: { ...TRIAGE_OK, summary: "clear [REDACTED]" },
    });
    expect(w.mem.steps.get(ok.id)!.finished_at).toBeInstanceOf(Date);

    w.sb.agent = (call) => writeIn(call.root, "workspace/.factory/claude-stderr.txt", `leaked ${GH_TOKEN}`);
    const failed = stepFor(w, { id: "run-1-s2-t2", try: 2 });
    await execute(w.ctx, failed.id);
    const f = w.mem.steps.get(failed.id)!;
    expect(f.status).toBe("failed");
    expect(f.error).toContain("stderr: leaked [REDACTED]");

    w.ctx.sandboxes.create = async () => {
      throw new TypeError(`socket hang up ${GH_TOKEN}`);
    };
    const crashed = stepFor(w, { id: "run-1-s2-t3", try: 3 });
    await execute(w.ctx, crashed.id);
    expect(w.mem.steps.get(crashed.id)).toMatchObject({
      status: "failed",
      error: "TypeError: socket hang up [REDACTED]",
    });
  });

  test("an unknown state fails its step; the handler tables cover every stage kind and core phase", async () => {
    const w = await world("RECEIVED");
    const s = stepFor(w);
    await execute(w.ctx, s.id);
    expect(w.mem.steps.get(s.id)).toMatchObject({
      status: "failed",
      error: "Error: blueprint has no leaf stage RECEIVED",
    });
    expect(Object.keys(STAGE_HANDLERS)).toEqual(["triage", "plan", "implement", "verify", "stage"]);
    expect(Object.keys(PHASE_HANDLERS)).toEqual(["GRADE", "OPEN_PR"]);
  });
});

describe("AgentSandbox", () => {
  test("deletes the sandbox when recording its id fails", async () => {
    const w = await world();
    const step = stepFor(w);
    w.ctx.db.updateStep = async () => {
      throw new Error("db down");
    };
    await expect(AgentSandbox.use(w.ctx, w.run, step, async () => 1)).rejects.toThrow("db down");
    expect(w.sb.deleted).toEqual(["sb-1"]);
  });

  test("tags sandbox metadata with factory-env when cfg.environment is set", async () => {
    const w = await world();
    const seen: Array<Record<string, string> | undefined> = [];
    const origCreate = w.ctx.sandboxes.create.bind(w.ctx.sandboxes);
    w.ctx.sandboxes.create = async (opts) => {
      seen.push(opts.metadata);
      return origCreate(opts);
    };
    const prevEnv = w.ctx.cfg.environment;
    try {
      w.ctx.cfg.environment = "staging";
      await AgentSandbox.use(w.ctx, w.run, stepFor(w), async () => 1);
      w.ctx.cfg.environment = null;
      await AgentSandbox.use(w.ctx, w.run, stepFor(w, { id: "run-1-s2-t2", try: 2 }), async () => 1);
    } finally {
      w.ctx.cfg.environment = prevEnv;
    }
    expect(seen[0]?.["factory-env"]).toBe("staging");
    expect(seen[1]?.["factory-env"]).toBeUndefined();
  });

  test("doTriage short-circuits on a Worker wait request with snapshot and single release", async () => {
    // state verification
    const wTriage = await world("triage");
    wTriage.results.triage = () => ({ skill: "question", prompt: "Clarify scope?" });
    const triageOut = await doTriage(wTriage.ctx, wTriage.run, stepFor(wTriage));
    expect(triageOut).toEqual({ skill: "question", prompt: "Clarify scope?", snapshot_id: "snap-sb-1-1" });
    expect(wTriage.sb.snapshots).toEqual([{ sandbox: "sb-1", snapshot: "snap-sb-1-1" }]);
    expect(wTriage.sb.deleted).toEqual(["sb-1"]);
  });

  test("doVerify short-circuits on a Worker wait request before evidence collection", async () => {
    // state verification
    const wVerify = await world("implement", { plan: PLAN_OK });
    await doImplement(wVerify.ctx, wVerify.run, stepFor(wVerify));
    const verifyRun = moveRun(wVerify, "verify", { head_sha: wVerify.mem.runs.get("run-1")!.head_sha });
    wVerify.results.verify = () => ({ skill: "approval", kind: "tool use", text: "Run destructive check?" });
    const verifyStep = stepFor(wVerify);
    const verifyOut = await doVerify(wVerify.ctx, verifyRun, verifyStep);
    expect(verifyOut).toEqual({
      skill: "approval",
      kind: "tool use",
      text: "Run destructive check?",
      snapshot_id: "snap-sb-2-1",
    });
    expect(wVerify.mem.steps.get(verifyStep.id)!.evidence).toEqual([]);
    expect(wVerify.sb.snapshots).toEqual([{ sandbox: "sb-2", snapshot: "snap-sb-2-1" }]);
    expect(wVerify.sb.deleted).toEqual(["sb-1", "sb-2"]);
  });
});

describe("the input tarball", () => {
  test("holds files, directories, symlinks and long paths, readable by tar", () => {
    const src = tmp();
    const long = "d".repeat(60) + "/" + "e".repeat(60);
    mkdirSync(join(src, long), { recursive: true });
    writeFileSync(join(src, long, "f".repeat(30) + ".txt"), "deep");
    writeFileSync(join(src, "run.sh"), "#!/bin/sh\n");
    execFileSync("chmod", ["755", join(src, "run.sh")]);
    symlinkSync("run.sh", join(src, "link"));
    const tgz = buildTar(
      new Map([["workspace/.factory/t.json", Buffer.from('{"a": "ü"}')]]),
      new Map([["workspace/repo", src]]),
    );
    const out = tmp();
    writeFileSync(join(out, "in.tgz"), tgz);
    const r = spawnSync("tar", ["-xzf", "in.tgz", "--no-same-owner"], { cwd: out, encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(readFileSync(join(out, "workspace/repo", long, "f".repeat(30) + ".txt"), "utf8")).toBe("deep");
    expect(readFileSync(join(out, "workspace/.factory/t.json"), "utf8")).toBe('{"a": "ü"}');
    expect(spawnSync("test", ["-x", join(out, "workspace/repo/run.sh")]).status).toBe(0);
    expect(execFileSync("readlink", [join(out, "workspace/repo/link")], { encoding: "utf8" }).trim()).toBe("run.sh");
    expect(existsSync(join(out, "workspace/repo"))).toBe(true);
  });
});
