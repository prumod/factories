/**
 * A paused step's sandbox (spec #178, docs/adr/0002-waits-snapshot-the-sandbox.md): the wait snapshots the step's sandbox and
 * deletes it, and the resumed step restores a sandbox from the snapshot and continues the Worker's session with
 * `claude --continue`. The sandboxes are LocalSandboxes (a snapshot copies the filesystem), Claude Code is the canned agent,
 * and the run row is Postgres (usePostgres).
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import { AgentSandbox } from "../src/steps.js";
import { OAUTH, stepFor, TRIAGE_OK, usePostgres, world } from "./step-harness.js";
import { FACTORY, makeTicket } from "./waits-harness.js";

const { dbTest, freshDb } = usePostgres("sandbox-snapshot.test.ts");

/** The session id a transcript's first line (the agent's init event) names. */
function sessionIdOf(transcript: string): string {
  return JSON.parse(readFileSync(transcript, "utf8").split("\n")[0]!).session_id;
}

describe("a paused step's sandbox (ADR 0002)", () => {
  test("files and the Claude session survive snapshot, delete and restore; the snapshot goes when the resumed step finishes", async () => {
    // result verification
    const w = await world("triage");
    const paused = stepFor(w);
    const pausedSandbox = new AgentSandbox(w.ctx, w.run, paused);
    await pausedSandbox.enter();
    await pausedSandbox.sh("echo kept > /workspace/notes.txt");
    await pausedSandbox.claude("Look at the issue.");
    const snapshot = await pausedSandbox.pause();
    expect(w.sb.snapshots).toEqual([{ sandbox: "sb-1", snapshot }]);
    expect(w.sb.deleted).toEqual(["sb-1"]);
    expect(w.sb.snapshotsDeleted).toEqual([]);
    expect(w.mem.runs.get(w.run.id)!.wait_snapshot_id).toBe(snapshot);

    const resumed = stepFor(w, { id: "run-1-s2-t2", try: 2 });
    const out = await AgentSandbox.resume(w.ctx, w.run, resumed, snapshot, async (sb) => {
      const notes = await sb.sh("cat /workspace/notes.txt");
      const result = await sb.claude("The reviewer answered: use option B.");
      return { notes: notes.stdout, result, sandbox: sb.sid! };
    });

    expect(out.notes).toBe("kept\n");
    expect(out.result).toEqual(TRIAGE_OK);
    expect(w.sb.restores).toEqual([{ snapshot, sandbox: out.sandbox }]);
    expect(w.sb.restoreOpts).toHaveLength(1);
    expect(w.sb.restoreOpts[0]!.env).toEqual({});
    expect(JSON.stringify([w.sb.created, w.sb.restoreOpts])).not.toContain(OAUTH);
    const resumedCall = w.agentCalls.at(-1)!;
    expect(resumedCall.sandbox).toBe(out.sandbox);
    expect(resumedCall.command).toContain("claude -p --continue ");
    expect(resumedCall.envs.CLAUDE_CODE_OAUTH_TOKEN).toBe(OAUTH);
    expect(sessionIdOf(w.mem.steps.get(resumed.id)!.transcripts![0]!)).toBe(sessionIdOf(w.mem.steps.get(paused.id)!.transcripts![0]!));
    expect(w.sb.snapshotsDeleted).toEqual([snapshot]);
    expect(w.sb.deleted).toContain(out.sandbox);
    expect(w.mem.runs.get(w.run.id)!.wait_snapshot_id).toBeNull();
  });

  test("a resumed step that fails keeps its snapshot for a retry", async () => {
    // state verification
    const w = await world("triage");
    const pausedSandbox = new AgentSandbox(w.ctx, w.run, stepFor(w));
    await pausedSandbox.enter();
    await pausedSandbox.claude("Look at the issue.");
    const snapshot = await pausedSandbox.pause();

    await expect(
      AgentSandbox.resume(w.ctx, w.run, stepFor(w, { id: "run-1-s2-t2", try: 2 }), snapshot, async () => {
        throw new Error("the answer could not be used");
      }),
    ).rejects.toThrow("the answer could not be used");

    expect(w.sb.snapshotsDeleted).toEqual([]);
    expect(w.mem.runs.get(w.run.id)!.wait_snapshot_id).toBe(snapshot);
    expect(w.sb.deleted).toContain("sb-2");
  });
});

describe("the wait record (runs.wait_snapshot_id)", () => {
  dbTest("a run keeps its wait's snapshot reference until it is cleared", async () => {
    // state verification
    const { db } = await freshDb();
    const run = await db.createRun("run-1", FACTORY, makeTicket(), "v", "issue-assigned");
    if (!run) throw new Error("the run was not created");
    await db.updateRun(run.id, { wait_snapshot_id: "snap-1" });
    expect((await db.getRun(run.id))!.wait_snapshot_id).toBe("snap-1");
    await db.updateRun(run.id, { wait_snapshot_id: null });
    expect((await db.getRun(run.id))!.wait_snapshot_id).toBeNull();
  });
});
