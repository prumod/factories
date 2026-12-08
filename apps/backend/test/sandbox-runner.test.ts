/** AgentSandbox's creation fences and its provider credentials (src/sandbox-runner.ts). The world they run in is in step-harness.ts. */
import { describe, expect, test } from "vitest";

import { AgentSandbox, LiveSandbox, StepFailure, Superseded } from "../src/sandbox-runner.js";
import { doTriage } from "../src/steps.js";
import { writeIn } from "./fakes.js";
import { moveRun, stepFor, TRIAGE_OK, world } from "./step-harness.js";

describe("AgentSandbox's creation fences", () => {
  test("a step whose run moved on gets no sandbox at all", async () => {
    const w = await world();
    const step = stepFor(w);
    moveRun(w, "STOPPED", { resume_state: "triage" });

    await expect(AgentSandbox.use(w.ctx, w.run, step, async () => 1)).rejects.toBeInstanceOf(Superseded);
    expect(w.sb.created).toEqual([]);
  });

  test("a run that moves on while its sandbox is created loses the sandbox at once", async () => {
    const w = await world();
    const step = stepFor(w);
    const create = w.ctx.sandboxes.create.bind(w.ctx.sandboxes);
    w.ctx.sandboxes.create = async (opts) => {
      const id = await create(opts);
      moveRun(w, "STOPPED", { resume_state: "triage" }); // a Stop lands during the creation
      return id;
    };

    await expect(AgentSandbox.use(w.ctx, w.run, step, async () => 1)).rejects.toBeInstanceOf(Superseded);
    expect(w.sb.created).toHaveLength(1);
    expect(w.sb.deleted).toEqual(["sb-1"]);
    expect(w.mem.steps.get(step.id)!.sandbox_id).toBe("sb-1");
  });
});

describe("AgentSandbox's provider credentials", () => {
  test("the agent receives the subscription token the context names, not the one in the environment", async () => {
    const w = await world();
    w.ctx.credentials = {
      claudeOauthToken: () => "sk-ant-oat01-injected",
      agyAuthFile: () => "/nonexistent/agy-token",
    };
    let receivedEnv: Record<string, string> | null = null;
    w.sb.agent = (call) => {
      receivedEnv = call.envs;
      writeIn(call.root, "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
      return 0;
    };

    await doTriage(w.ctx, w.run, stepFor(w));

    expect(receivedEnv).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-injected" });
  });

  test("a gateway replaces the subscription token, and the step runs without one", async () => {
    const w = await world();
    w.ctx.credentials = {
      claudeOauthToken: () => undefined,
      claudeGateway: () => ({ url: "http://gateway.test:8317", token: "gateway-key" }),
      agyAuthFile: () => "/nonexistent/agy-token",
    };
    let receivedEnv: Record<string, string> | null = null;
    w.sb.agent = (call) => {
      receivedEnv = call.envs;
      writeIn(call.root, "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
      return 0;
    };

    await doTriage(w.ctx, w.run, stepFor(w));

    expect(receivedEnv).toMatchObject({
      ANTHROPIC_BASE_URL: "http://gateway.test:8317",
      ANTHROPIC_AUTH_TOKEN: "gateway-key",
    });
    expect(receivedEnv).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  test("a context with no subscription token fails the step, even though the environment has one", async () => {
    const w = await world();
    w.ctx.credentials = { claudeOauthToken: () => undefined, agyAuthFile: () => "/nonexistent/agy-token" };

    await expect(doTriage(w.ctx, w.run, stepFor(w))).rejects.toThrow("CLAUDE_CODE_OAUTH_TOKEN is not set");
    expect(w.sb.commands.filter((c) => c.command.startsWith("unset ANTHROPIC_API_KEY;"))).toEqual([]);
  });
});

describe("LocalSandboxes filesystem-copy snapshots", () => {
  test("snapshot copies files, delete preserves the snapshot, restoreFrom copies them into a fresh isolated sandbox, and deleteSnapshot removes it", async () => {
    // state verification
    const w = await world();
    const baseOpts = {
      image: "img:1",
      env: {},
      metadata: { factory: "f" },
      egressAllow: [],
      cpu: "1",
      memory: "1g",
      timeoutS: 300,
      uid: 1000,
      gid: 1000,
      home: "/home/agent",
    };
    const originalId = await w.sb.create(baseOpts);
    await w.sb.upload(originalId, "/workspace/repo/wip.txt", Buffer.from("in progress"));
    await w.sb.upload(originalId, "/home/agent/.claude/session.json", Buffer.from('{"id":"sess-1"}'));

    const snapshotId = await w.sb.snapshot(originalId);
    await w.sb.delete(originalId);

    const restoredId = await w.sb.create({ ...baseOpts, restoreFrom: snapshotId });
    expect(restoredId).not.toBe(originalId);
    expect(w.sb.restores).toEqual([{ snapshot: snapshotId, sandbox: restoredId }]);
    expect((await w.sb.download(restoredId, "/workspace/repo/wip.txt"))?.toString("utf8")).toBe("in progress");
    expect((await w.sb.download(restoredId, "/home/agent/.claude/session.json"))?.toString("utf8")).toBe(
      '{"id":"sess-1"}',
    );

    // Mutating the restored sandbox does not mutate the stored snapshot.
    await w.sb.upload(restoredId, "/workspace/repo/wip.txt", Buffer.from("mutated"));
    const restoredAgainId = await w.sb.create({ ...baseOpts, restoreFrom: snapshotId });
    expect((await w.sb.download(restoredAgainId, "/workspace/repo/wip.txt"))?.toString("utf8")).toBe("in progress");

    await w.sb.deleteSnapshot(snapshotId);
    expect(w.sb.snapshotsDeleted).toEqual([snapshotId]);
    await expect(w.sb.create({ ...baseOpts, restoreFrom: snapshotId })).rejects.toThrow(`no snapshot ${snapshotId}`);
  });
});

describe("LiveSandbox handle and AgentSandbox lifecycle", () => {
  test("LiveSandbox exposes non-null sid, releases idempotently, snapshots and releases once, and rejects use after release", async () => {
    // state verification
    const w = await world();
    const sid = await w.sb.create({
      image: "img:1",
      env: {},
      metadata: { factory: "f" },
      egressAllow: [],
      cpu: "1",
      memory: "1g",
      timeoutS: 300,
      uid: 1000,
      gid: 1000,
      home: "/home/agent",
    });
    const live = new LiveSandbox(sid, w.sb, false);
    expect(live.sid).toBe(sid);
    expect(live.restored).toBe(false);
    await live.upload("/workspace/note.txt", Buffer.from("hi"));
    expect((await live.download("/workspace/note.txt"))?.toString("utf8")).toBe("hi");

    const snapshotId = await live.snapshotAndRelease();
    expect(w.sb.snapshots).toEqual([{ sandbox: sid, snapshot: snapshotId }]);
    expect(w.sb.deleted).toEqual([sid]);

    // Second release is an idempotent no-op (no double delete).
    await live.release();
    expect(w.sb.deleted).toEqual([sid]);

    // Using or snapshotting after release fails explicitly.
    await expect(live.snapshotAndRelease()).rejects.toBeInstanceOf(StepFailure);
    await expect(live.download("/workspace/note.txt")).rejects.toBeInstanceOf(StepFailure);
  });

  test("AgentSandbox.enter releases the sandbox and throws Superseded when the step is no longer running", async () => {
    // state verification
    const w = await world();
    const step = stepFor(w);
    await w.ctx.db.interruptStep(step.id, "stopped before enter");

    await expect(AgentSandbox.use(w.ctx, w.run, step, async () => 1)).rejects.toBeInstanceOf(Superseded);
    expect(w.sb.created).toHaveLength(1);
    expect(w.sb.deleted).toEqual(["sb-1"]);
  });

  test("AgentSandbox.claude returns typed StepAgentOutcome (Result | Wait), snapshots-and-releases on Wait, and resumes with --continue from restoreFrom", async () => {
    // communication verification
    const w = await world("triage");
    const step1 = stepFor(w);
    w.sb.agent = (call) => {
      writeIn(call.root, "workspace/repo/wip-notes.txt", "turn 1 work");
      writeIn(
        call.root,
        "workspace/.factory/result.json",
        JSON.stringify({ skill: "question", prompt: "Which API version?", choices: ["v1", "v2"] }),
      );
      return 0;
    };

    const waitOutcome = await AgentSandbox.use(w.ctx, w.run, step1, async (sb) => {
      expect(sb.restored).toBe(false);
      expect(sb.sid).toBe("sb-1");
      return sb.claude("triage prompt");
    });

    expect(waitOutcome).toEqual({
      kind: "wait",
      wait: { skill: "question", prompt: "Which API version?", choices: ["v1", "v2"] },
      snapshotId: "snap-sb-1-1",
    });
    expect(w.sb.snapshots).toEqual([{ sandbox: "sb-1", snapshot: "snap-sb-1-1" }]);
    // Deleted exactly once: snapshotAndRelease released it, and AgentSandbox.use's finally was idempotent.
    expect(w.sb.deleted).toEqual(["sb-1"]);

    // Restore from the snapshot into a new step: files survive, create env stays token-free, and claude automatically runs with --continue.
    let sawRestoredFile = "";
    let sawContinue = false;
    let sawToken = "";
    w.sb.agent = (call) => {
      sawContinue = call.command.includes("claude -p --continue ");
      sawToken = call.envs.CLAUDE_CODE_OAUTH_TOKEN ?? "";
      writeIn(call.root, "workspace/.factory/result.json", JSON.stringify(TRIAGE_OK));
      return 0;
    };

    const step2 = stepFor(w, { id: "run-1-s2-t2", try: 2 });
    const resumedOutcome = await AgentSandbox.use(
      w.ctx,
      w.run,
      step2,
      async (sb) => {
        expect(sb.restored).toBe(true);
        sawRestoredFile = (await sb.fetch("/workspace/repo/wip-notes.txt"))?.toString("utf8") ?? "";
        return sb.claude("answer: v2");
      },
      { restoreFrom: "snap-sb-1-1" },
    );

    expect(resumedOutcome).toEqual({ kind: "result", result: TRIAGE_OK });
    expect(sawRestoredFile).toBe("turn 1 work");
    expect(sawContinue).toBe(true);
    expect(sawToken).not.toBe("");
    // CLAUDE_CODE_OAUTH_TOKEN never appears in sandbox create-time env.
    expect(w.sb.created[1]?.restoreFrom).toBe("snap-sb-1-1");
    expect(w.sb.created[1]?.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(w.sb.restores).toEqual([{ snapshot: "snap-sb-1-1", sandbox: "sb-2" }]);
    expect(w.sb.deleted).toEqual(["sb-1", "sb-2"]);
  });

  test("AgentSandbox.claude rejects invalid wait requests and GRADE wait requests without snapshotting", async () => {
    // result verification
    const w = await world("triage");
    w.sb.agent = (call) => {
      writeIn(
        call.root,
        "workspace/.factory/result.json",
        JSON.stringify({ skill: "approval", kind: "invalid-kind", text: "nope" }),
      );
      return 0;
    };
    await expect(AgentSandbox.use(w.ctx, w.run, stepFor(w), (sb) => sb.claude("prompt"))).rejects.toThrow(
      /invalid approval wait request/,
    );
    expect(w.sb.snapshots).toEqual([]);
    expect(w.sb.deleted).toEqual(["sb-1"]);

    const wGrade = await world("GRADE");
    wGrade.sb.agent = (call) => {
      writeIn(
        call.root,
        "workspace/.factory/result.json",
        JSON.stringify({ skill: "question", prompt: "Can I wait in GRADE?" }),
      );
      return 0;
    };
    await expect(
      AgentSandbox.use(wGrade.ctx, wGrade.run, stepFor(wGrade), (sb) => sb.claude("grade prompt")),
    ).rejects.toThrow(/wait requests are not allowed in GRADE/);
    expect(wGrade.sb.snapshots).toEqual([]);
  });
});
