/**
 * The run lifecycle controls on a nested blueprint (issue #154), as an operator sees them: the real Engine, real Postgres and a real
 * git remote that is a bare repository on disk. Only the outside world is fake: GitHub (counted, so a test can show it was never
 * written to), OpenSandbox and the step handlers.
 *
 * Every push in this file goes to a throwaway bare repository in os.tmpdir() (makeRemote): a test asserts that before it acts.
 * Needs FACTORY_TEST_DATABASE_URL (test/with-postgres.sh); skipped without it.
 */
import { isAbsolute, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test, vi } from "vitest";

import type { Ticket } from "../src/adapters/intake.js";
import { load } from "../src/config.js";
import type { Config } from "../src/config.js";
import type { EngineCtx } from "../src/ctx.js";
import type { PgDb, RevertPending, Run } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { fnmatch } from "../src/guardrails.js";
import { runBranch, Workspace } from "../src/gitops.js";
import { eventId } from "../src/event-id.js";
import { createPushBroker } from "../src/push-broker.js";
import { AUTHOR, makeRemote, remoteSha, sh, tmp } from "./fakes.js";
import { nested, variant } from "./engine-definition.js";
import { usePostgres } from "./step-harness.js";

vi.setConfig({ testTimeout: 30_000 });

const { dbTest, freshDb } = usePostgres("run-controls.test.ts");

const FACTORY = "factory-test";
const IMPLEMENT = "work.implement";
const VERIFY = "work.verify";

let issueNo = 0;
function makeTicket(): Ticket {
  const n = ++issueNo + 400;
  return {
    source: "github",
    ref: `acme/api#${n}`,
    repo: "acme/api",
    number: n,
    title: `issue ${n}`,
    body: "please do it",
    url: `https://example.test/acme/api/issues/${n}`,
    author: "alice",
    labels: ["factory"],
    state: "open",
    created_at: new Date(Date.now() - 60_000 + n).toISOString(),
    comments: [],
  };
}

/** A remote the factory may push to in a test: an absolute path to a bare repository under os.tmpdir(), never a URL. */
function assertLocalRemote(remote: string): void {
  expect(remote).not.toMatch(/^[a-z][a-z0-9+.-]*:\/\//i);
  expect(remote).not.toMatch(/^[^/\s]+@[^/\s]+:/);
  expect(isAbsolute(remote)).toBe(true);
  expect(resolve(remote).startsWith(resolve(tmpdir()) + sep)).toBe(true);
  expect(sh(remote, "git rev-parse --is-bare-repository")).toBe("true");
}

/** The outside world of a factory whose blueprint nests implement and verify in `work`. */
class World {
  readonly cfg: Config = load(variant(nested));
  /** Everything the factory would have written to the Code host or a notifier. */
  readonly writes: Array<string> = [];
  sandboxes: Array<{ id: string }> = [];
  deletedSandboxes: Array<string> = [];
  /** The ticket intake returns for a restart. */
  readonly tickets = new Map<string, Ticket>();

  ctx(db: PgDb, remote: string, dataDir: string): EngineCtx {
    assertLocalRemote(remote);
    const gitRemote = (repo: string) => {
      // The factory builds its workspace from this URL: it must be the local remote or nothing.
      expect(repo).toBeTruthy();
      return remote;
    };
    return {
      cfg: this.cfg,
      db,
      execute: async () => undefined,
      redactor: { text: (s: string) => s },
      intake: {
        poll: async () => [],
        get: async (ref: string) => structuredClone(this.tickets.get(ref)!),
        comment: async (ref: string, key: string) => {
          this.writes.push(`comment ${key}`);
          return `https://example.test/${ref}#${key}`;
        },
      },
      notifier: { notify: async (event: string, runId: string) => void this.writes.push(`notify ${event} ${runId}`) },
      sandboxes: {
        list: async () => this.sandboxes,
        delete: async (id: string) => {
          this.deletedSandboxes.push(id);
        },
        // No run of this world waits on a Worker's request: none takes or restores a snapshot.
        snapshot: async (id: string) => {
          throw new Error(`unexpected snapshot of ${id}`);
        },
        restore: async (id: string) => {
          throw new Error(`unexpected restore of ${id}`);
        },
        deleteSnapshot: async () => undefined,
      },
      gitRemote,
      dataDir,
      pushBroker: createPushBroker({ db, cfg: this.cfg, gitRemote, dataDir }),
    };
  }
}

/** Commit `file` on `branch` in `seed` and push it to its (local) origin; the new commit's sha. */
function pushCommit(seed: string, branch: string, file: string, text: string): string {
  sh(
    seed,
    `git checkout --quiet -B ${branch} && mkdir -p "$(dirname ${file})" && printf '%s' '${text}' > ${file} && git add ${file} && git commit --quiet -m '${text}' && git push --quiet --force origin ${branch}`,
    AUTHOR,
  );
  return sh(seed, "git rev-parse HEAD");
}

interface Seeded {
  run: Run;
  remote: string;
  seed: string;
  base: string;
  branch: string;
  /** The change pushed during the first work.implement. */
  commit1: string;
  /** The change pushed during the second work.implement: the head the run was verified at. */
  commit2: string;
}

/**
 * A run that went triage -> plan -> work.implement (pushed commit1) -> work.verify -> work.implement (pushed commit2) -> work.verify
 * (a passing verdict for commit2) -> `final`. `bad` makes the first change touch a protected path.
 */
async function seedRun(
  db: PgDb,
  id: string,
  opts: { bad?: boolean; final?: string; open?: boolean } = {},
): Promise<Seeded> {
  const { remote, seed, base } = makeRemote();
  assertLocalRemote(remote);
  const ticket = makeTicket();
  const branch = runBranch(ticket.number, ticket.title, id);
  const created = (await db.createRun(id, FACTORY, ticket, "v", "issue-assigned"))!;
  await db.transition(created.id, "triage", "picked");
  await db.transition(created.id, "plan", "triage accepted");
  await db.transition(created.id, IMPLEMENT, "plan ready", 1);
  const commit1 = pushCommit(seed, branch, opts.bad ? ".github/workflows/ci.yml" : "a.txt", "first");
  await db.updateRun(created.id, { branch, base_sha: base, head_sha: commit1 });
  await db.transition(created.id, VERIFY, "candidate 1");
  await db.transition(created.id, IMPLEMENT, "fix attempt 1", 2);
  const commit2 = pushCommit(seed, branch, "b.txt", "second");
  await db.updateRun(created.id, {
    head_sha: commit2,
    verdict: { verdict: "pass", commit_sha: commit2, tamper_check: "clean" },
  });
  await db.transition(created.id, VERIFY, "candidate 2");
  if (opts.final)
    await db.transition(
      created.id,
      opts.final,
      "seeded",
      null,
      opts.open ? { pr: { done: false, url: "https://example.test/pull/1", number: 1 } } : {},
    );
  return { run: (await db.getRun(created.id))!, remote, seed, base, branch, commit1, commit2 };
}

function engineFor(db: PgDb, w: World, s: Pick<Seeded, "remote">): Engine {
  return new Engine(w.ctx(db, s.remote, tmp("factory-controls-")));
}

describe("Rewind and Rerun reach nested leaf Stages", () => {
  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s accepts a nested leaf Stage the run reached and, with Revert, resets the factory/ branch to its recorded baseline",
    async (action) => {
      const { db } = await freshDb();
      const w = new World();
      const s = await seedRun(db, `run-${action}-nested`, { final: "OPEN_PR", open: true });
      const eng = engineFor(db, w, s);
      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);

      // The latest work.implement entry began from commit1: that is its baseline.
      const { run: atImplement } = await eng[action](s.run.id, IMPLEMENT, s.run.state_seq, true);
      expect(atImplement.state).toBe(action === "rewindRun" ? "STOPPED" : IMPLEMENT);
      expect(atImplement.resume_state).toBe(action === "rewindRun" ? IMPLEMENT : null);
      expect(atImplement.head_sha).toBe(s.commit1);
      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit1);

      // plan ran before any commit: its baseline is the run's base_sha.
      const { run: atPlan } = await eng[action](atImplement.id, "plan", atImplement.state_seq, true);
      expect(atPlan.head_sha).toBe(s.base);
      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.base);
      expect(atPlan.pr).toMatchObject({ number: 1 });
      expect(w.writes).toEqual([]);
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s without Revert leaves the remote branch where it is",
    async (action) => {
      const { db } = await freshDb();
      const w = new World();
      const s = await seedRun(db, `run-${action}-nested-plain`, { final: "OPEN_PR", open: true });
      const eng = engineFor(db, w, s);

      const { run } = await eng[action](s.run.id, VERIFY, s.run.state_seq);

      expect(run.head_sha).toBe(s.commit2);
      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);
      expect(w.writes).toEqual([]);
    },
  );

  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s refuses a Stage the run never reached, an unknown one and a parent group, and changes nothing",
    async (action) => {
      const { db } = await freshDb();
      const w = new World();
      const { remote } = makeRemote();
      const created = (await db.createRun(`run-${action}-unreached`, FACTORY, makeTicket(), "v", "issue-assigned"))!;
      await db.transition(created.id, "triage", "picked");
      await db.transition(created.id, "plan", "triage accepted");
      await db.transition(created.id, IMPLEMENT, "plan ready", 1);
      const run = (await db.getRun(created.id))!;
      const eng = engineFor(db, w, { remote });

      for (const step of [VERIFY, "work.nope", "nope", "work", "implement", "RECEIVED"]) {
        await expect(eng[action](run.id, step, run.state_seq, true)).rejects.toMatchObject({
          name: "RunActionError",
          kind: "invalid",
        });
      }

      const after = (await db.getRun(run.id))!;
      expect(after.state).toBe(IMPLEMENT);
      expect(after.state_seq).toBe(run.state_seq);
      expect(w.deletedSandboxes).toEqual([]);
      expect(w.writes).toEqual([]);
    },
  );
});

describe("Revert respects the protected-path check", () => {
  dbTest.each(["rewindRun", "rerunRun"] as const)(
    "%s with Revert refuses a baseline that touches a protected path: no push, the run does not move",
    async (action) => {
      const { db } = await freshDb();
      const w = new World();
      // The first change touched .github/workflows/ci.yml, so the work.implement entry that began from commit1 has a protected baseline.
      const s = await seedRun(db, `run-${action}-protected`, { bad: true, final: "OPEN_PR", open: true });
      expect(w.cfg.protectedPaths.some((p) => fnmatch(".github/workflows/ci.yml", p))).toBe(true);
      const eng = engineFor(db, w, s);

      await expect(eng[action](s.run.id, IMPLEMENT, s.run.state_seq, true)).rejects.toMatchObject({
        name: "RunActionError",
        kind: "invalid",
        message: expect.stringContaining("protected paths"),
      });

      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);
      const after = (await db.getRun(s.run.id))!;
      expect(after.state).toBe("OPEN_PR");
      expect(after.state_seq).toBe(s.run.state_seq);
      expect(after.head_sha).toBe(s.commit2);
      expect(after.revert_pending).toBeNull();
      expect(
        (await db.eventsForRun(s.run.id, "pushed")).filter(
          (e) => e.id !== eventId(s.run.id, "pushed", String(e.payload.sha)),
        ),
      ).toEqual([]);
      expect(w.writes).toEqual([]);
    },
  );

  dbTest("a refused Revert leaves the sandbox of the active Stage running", async () => {
    const { db } = await freshDb();
    const w = new World();
    const s = await seedRun(db, "run-protected-sandbox", { bad: true });
    const active = (await db.createStep(s.run, "verifier", "m", 1, "claude"))!;
    await db.claimStep(active.id);
    await db.updateStep(active.id, { sandbox_id: "sb-verify" });
    const eng = engineFor(db, w, s);

    await expect(eng.rerunRun(s.run.id, IMPLEMENT, s.run.state_seq, true)).rejects.toMatchObject({ kind: "invalid" });

    expect(w.deletedSandboxes).toEqual([]);
    expect((await db.getStep(active.id))!.status).toBe("running");
  });

  dbTest("Rewind or Rerun to the same Stage without a protected baseline still pushes", async () => {
    const { db } = await freshDb();
    const w = new World();
    const s = await seedRun(db, "run-protected-control", { final: "OPEN_PR" });
    const eng = engineFor(db, w, s);

    await eng.rerunRun(s.run.id, IMPLEMENT, s.run.state_seq, true);

    expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit1);
  });
});

describe("Cancel stays off the branch", () => {
  dbTest(
    "Cancel stops the active sandbox, ends the run and pushes nothing, even over a protected baseline",
    async () => {
      const { db } = await freshDb();
      const w = new World();
      const s = await seedRun(db, "run-cancel-git", { bad: true });
      const active = (await db.createStep(s.run, "verifier", "m", 1, "claude"))!;
      await db.claimStep(active.id);
      await db.updateStep(active.id, { sandbox_id: "sb-verify" });
      const eng = engineFor(db, w, s);

      const { run } = await eng.cancelRun(s.run.id, s.run.state_seq);

      expect(run.state).toBe("CANCELLED");
      expect(run.head_sha).toBe(s.commit2);
      expect(w.deletedSandboxes).toEqual(["sb-verify"]);
      expect((await db.getStep(active.id))!.status).toBe("interrupted");
      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);
      expect(await db.eventsForRun(s.run.id, "pushed")).toEqual([]);
      expect(w.writes).toEqual([]);
    },
  );

  dbTest("Cancel is refused while a Revert is pending at that state_seq, and nothing is pushed", async () => {
    const { db } = await freshDb();
    const w = new World();
    const s = await seedRun(db, "run-cancel-pending");
    const eng = engineFor(db, w, s);
    await db.claimRevert(s.run.id, s.run.state_seq, {
      token: "t1",
      sha: s.commit1,
      expected_head: s.commit2,
      branch: s.branch,
      state_seq: s.run.state_seq,
      move: { state: "STOPPED", reason: "rewound", attempt: null, fields: {} },
    });

    await expect(eng.cancelRun(s.run.id, s.run.state_seq)).rejects.toMatchObject({
      name: "RunActionError",
      kind: "wrong_state",
    });

    expect((await db.getRun(s.run.id))!.state).toBe(VERIFY);
    expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);
  });
});

describe("Revert is a lease on the run's head", () => {
  /** A Revert a crash left pending: the run at its head (commit2) claimed a reset to commit1, and nothing was pushed yet. */
  async function claimCrashed(db: PgDb, s: Seeded, token: string, sha = s.commit1): Promise<void> {
    const run = (await db.getRun(s.run.id))!;
    const pending: RevertPending = {
      token,
      sha,
      expected_head: s.commit2,
      branch: s.branch,
      state_seq: run.state_seq,
      move: {
        state: "STOPPED",
        reason: "rewound by operator",
        attempt: null,
        fields: { resume_state: IMPLEMENT, fix_attempts: 0 },
      },
    };
    expect(await db.claimRevert(run.id, run.state_seq, pending)).toBe(true);
  }

  dbTest("a normal Revert pushes under a lease on the run's head", async () => {
    const { db } = await freshDb();
    const w = new World();
    const s = await seedRun(db, "run-lease-normal", { final: "OPEN_PR", open: true });
    const pushRevert = vi.spyOn(Workspace.prototype, "pushRevert");
    try {
      await engineFor(db, w, s).rewindRun(s.run.id, IMPLEMENT, s.run.state_seq, true);
      expect(pushRevert).toHaveBeenCalledWith(s.commit1, s.commit2);
    } finally {
      pushRevert.mockRestore();
    }
    expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit1);
  });

  dbTest(
    "a branch moved past the run's head refuses the Revert before any claim: the person's commit stays and the run does not move",
    async () => {
      const { db } = await freshDb();
      const w = new World();
      const s = await seedRun(db, "run-lease-moved", { final: "OPEN_PR", open: true });
      const person = pushCommit(s.seed, s.branch, "person.txt", "person");

      await expect(engineFor(db, w, s).rewindRun(s.run.id, IMPLEMENT, s.run.state_seq, true)).rejects.toMatchObject({
        name: "RunActionError",
        kind: "revert_failed",
      });

      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(person);
      expect(await db.getRun(s.run.id)).toMatchObject({
        state: "OPEN_PR",
        state_seq: s.run.state_seq,
        head_sha: s.commit2,
        revert_pending: null,
      });
      expect(w.deletedSandboxes).toEqual([]);
      expect(w.writes).toEqual([]);
    },
  );

  dbTest(
    "a branch moved between the claim and the push is refused by the lease: the claim is released and the person's commit stays",
    async () => {
      const { db } = await freshDb();
      const w = new World();
      const s = await seedRun(db, "run-lease-race", { final: "OPEN_PR", open: true });
      const broker = w.ctx(db, s.remote, tmp("factory-controls-")).pushBroker;
      let person = "";

      await expect(
        broker.revert(s.run, {
          step: IMPLEMENT,
          states: await db.states(s.run.id),
          move: {
            state: "STOPPED",
            reason: "rewound by operator",
            fields: { resume_state: IMPLEMENT, fix_attempts: 0 },
          },
          // After the claim, before the push: a person pushes a commit to the branch.
          beforePush: async () => {
            person = pushCommit(s.seed, s.branch, "person.txt", "person");
          },
        }),
      ).rejects.toMatchObject({ name: "GitError" });

      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(person);
      expect(await db.getRun(s.run.id)).toMatchObject({
        state: "OPEN_PR",
        state_seq: s.run.state_seq,
        head_sha: s.commit2,
        revert_pending: null,
      });
      expect(
        (await db.eventsForRun(s.run.id, "pushed")).filter(
          (e) => e.id !== eventId(s.run.id, "pushed", String(e.payload.sha)),
        ),
      ).toEqual([]);
    },
  );

  dbTest("a Revert of a run with no recorded head is refused before any claim", async () => {
    const { db } = await freshDb();
    const w = new World();
    const s = await seedRun(db, "run-lease-no-head", { final: "OPEN_PR", open: true });
    await db.updateRun(s.run.id, { head_sha: null });

    await expect(engineFor(db, w, s).rewindRun(s.run.id, IMPLEMENT, s.run.state_seq, true)).rejects.toMatchObject({
      name: "RunActionError",
      kind: "invalid",
      message: expect.stringContaining("no recorded head"),
    });

    expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);
    expect(await db.getRun(s.run.id)).toMatchObject({
      state: "OPEN_PR",
      state_seq: s.run.state_seq,
      revert_pending: null,
    });
  });

  dbTest(
    "recovery after a crash before the push pushes the pinned sha under a lease on the expected head",
    async () => {
      const { db } = await freshDb();
      const w = new World();
      const s = await seedRun(db, "run-lease-before-push", { final: "OPEN_PR", open: true });
      await claimCrashed(db, s, "before-push");
      const broker = w.ctx(db, s.remote, tmp("factory-controls-")).pushBroker;
      const pushRevert = vi.spyOn(Workspace.prototype, "pushRevert");
      try {
        expect(await broker.recover((await db.getRun(s.run.id))!, async () => {})).toBe(true);
        expect(pushRevert).toHaveBeenCalledWith(s.commit1, s.commit2);
      } finally {
        pushRevert.mockRestore();
      }

      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit1);
      expect(await db.getRun(s.run.id)).toMatchObject({ state: "STOPPED", head_sha: s.commit1, revert_pending: null });
      expect(await db.eventsForRun(s.run.id, "pushed")).toMatchObject([
        { id: eventId(s.run.id, "pushed", "revert:before-push"), payload: { branch: s.branch, sha: s.commit1 } },
      ]);
    },
  );

  dbTest("recovery after a push that landed before the crash finishes the Revert with no second push", async () => {
    const { db } = await freshDb();
    const w = new World();
    const s = await seedRun(db, "run-lease-landed", { final: "OPEN_PR", open: true });
    await claimCrashed(db, s, "landed");
    // The push went through before the crash: the branch is already at the pinned sha.
    sh(s.seed, `git push --quiet --force origin ${s.commit1}:refs/heads/${s.branch}`, AUTHOR);
    const broker = w.ctx(db, s.remote, tmp("factory-controls-")).pushBroker;
    const pushRevert = vi.spyOn(Workspace.prototype, "pushRevert");
    try {
      expect(await broker.recover((await db.getRun(s.run.id))!, async () => {})).toBe(true);
      expect(pushRevert).not.toHaveBeenCalled();
    } finally {
      pushRevert.mockRestore();
    }

    expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit1);
    expect(await db.getRun(s.run.id)).toMatchObject({ state: "STOPPED", head_sha: s.commit1, revert_pending: null });
    expect(await db.eventsForRun(s.run.id, "pushed")).toMatchObject([
      { id: eventId(s.run.id, "pushed", "revert:landed"), payload: { branch: s.branch, sha: s.commit1 } },
    ]);
  });

  dbTest(
    "recovery drops a Revert when the branch moved on: the claim is released, nothing is stopped or pushed, and the person's commit stays",
    async () => {
      const { db } = await freshDb();
      const w = new World();
      const s = await seedRun(db, "run-lease-dropped", { final: "OPEN_PR", open: true });
      await claimCrashed(db, s, "dropped");
      const person = pushCommit(s.seed, s.branch, "person.txt", "person");
      const broker = w.ctx(db, s.remote, tmp("factory-controls-")).pushBroker;
      const beforePush = vi.fn(async () => {});
      const pushRevert = vi.spyOn(Workspace.prototype, "pushRevert");
      try {
        await expect(broker.recover((await db.getRun(s.run.id))!, beforePush)).rejects.toMatchObject({
          name: "GitError",
        });
        expect(pushRevert).not.toHaveBeenCalled();
      } finally {
        pushRevert.mockRestore();
      }

      expect(beforePush).not.toHaveBeenCalled();
      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(person);
      expect(await db.getRun(s.run.id)).toMatchObject({
        state: "OPEN_PR",
        state_seq: s.run.state_seq,
        head_sha: s.commit2,
        revert_pending: null,
      });
    },
  );

  dbTest(
    "recovery drops a Revert whose pinned sha is not in the repository: the claim is released, nothing is pushed, and Cancel still works",
    async () => {
      const { db } = await freshDb();
      const w = new World();
      const s = await seedRun(db, "run-lease-unreachable", { final: "OPEN_PR", open: true });
      await claimCrashed(db, s, "unreachable", "1".repeat(40));
      const broker = w.ctx(db, s.remote, tmp("factory-controls-")).pushBroker;
      const beforePush = vi.fn(async () => {});
      const pushRevert = vi.spyOn(Workspace.prototype, "pushRevert");
      try {
        await expect(broker.recover((await db.getRun(s.run.id))!, beforePush)).rejects.toMatchObject({
          name: "GitError",
        });
        expect(pushRevert).not.toHaveBeenCalled();
      } finally {
        pushRevert.mockRestore();
      }

      expect(beforePush).not.toHaveBeenCalled();
      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);
      const run = (await db.getRun(s.run.id))!;
      expect(run).toMatchObject({
        state: "OPEN_PR",
        state_seq: s.run.state_seq,
        head_sha: s.commit2,
        revert_pending: null,
      });
      const { run: cancelled } = await engineFor(db, w, s).cancelRun(s.run.id, run.state_seq);
      expect(cancelled.state).toBe("CANCELLED");
    },
  );

  dbTest(
    "recovery drops a Revert whose pinned sha the factory refuses: the claim is released, nothing is pushed, and Cancel still works",
    async () => {
      const { db } = await freshDb();
      const w = new World();
      // commit1 touches .github/workflows/ci.yml, a protected path.
      const s = await seedRun(db, "run-lease-refused", { bad: true, final: "OPEN_PR", open: true });
      await claimCrashed(db, s, "refused");
      const broker = w.ctx(db, s.remote, tmp("factory-controls-")).pushBroker;
      const beforePush = vi.fn(async () => {});
      const pushRevert = vi.spyOn(Workspace.prototype, "pushRevert");
      try {
        await expect(broker.recover((await db.getRun(s.run.id))!, beforePush)).rejects.toMatchObject({
          name: "PolicyError",
        });
        expect(pushRevert).not.toHaveBeenCalled();
      } finally {
        pushRevert.mockRestore();
      }

      expect(beforePush).not.toHaveBeenCalled();
      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);
      const run = (await db.getRun(s.run.id))!;
      expect(run).toMatchObject({
        state: "OPEN_PR",
        state_seq: s.run.state_seq,
        head_sha: s.commit2,
        revert_pending: null,
      });
      const { run: cancelled } = await engineFor(db, w, s).cancelRun(s.run.id, run.state_seq);
      expect(cancelled.state).toBe("CANCELLED");
    },
  );

  dbTest(
    "recovery after a transient fetch failure keeps the claim, pushes nothing, and the next tick finishes the Revert",
    async () => {
      const { db } = await freshDb();
      const w = new World();
      const s = await seedRun(db, "run-lease-transient", { final: "OPEN_PR", open: true });
      await claimCrashed(db, s, "transient");
      const broker = w.ctx(db, s.remote, tmp("factory-controls-")).pushBroker;
      const beforePush = vi.fn(async () => {});
      const pushRevert = vi.spyOn(Workspace.prototype, "pushRevert");
      // The network is down for the first fetch only.
      const sync = vi
        .spyOn(Workspace.prototype, "sync")
        .mockRejectedValueOnce(new Error("fetch failed: network is down"));
      try {
        await expect(broker.recover((await db.getRun(s.run.id))!, beforePush)).rejects.toThrow(
          "fetch failed: network is down",
        );

        // A failed fetch is transient: the claim stays, and nothing is pushed or stopped.
        expect(await db.getRun(s.run.id)).toMatchObject({
          state: "OPEN_PR",
          revert_pending: { token: "transient", sha: s.commit1, expected_head: s.commit2 },
        });
        expect(beforePush).not.toHaveBeenCalled();
        expect(pushRevert).not.toHaveBeenCalled();
        expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);

        // The next tick retries, and the fetch works: the Revert finishes.
        expect(await broker.recover((await db.getRun(s.run.id))!, beforePush)).toBe(true);
        expect(pushRevert).toHaveBeenCalledWith(s.commit1, s.commit2);
      } finally {
        sync.mockRestore();
        pushRevert.mockRestore();
      }

      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit1);
      expect(await db.getRun(s.run.id)).toMatchObject({ state: "STOPPED", head_sha: s.commit1, revert_pending: null });
    },
  );
});

describe("Revert keeps the PR head binding", () => {
  /** What a `work.implement` Worker leaves when it changes nothing and routes to done: the head stays what the run has. */
  async function implementSaysDone(db: PgDb, eng: Engine, w: World, id: string) {
    const run = (await db.getRun(id))!;
    // work.implement declares one route (to work.verify); this Worker's result names done, which the stage does not declare.
    await eng.onSuccess(run, {
      id: "s",
      outcome: { ok: true, head_sha: run.head_sha, implement: { route: "done" } },
    } as never);
    return (await db.getRun(id))!;
  }

  dbTest("after a Revert the passing verdict of the later commit is no evidence for the reverted head", async () => {
    const { db } = await freshDb();
    const w = new World();
    // Let work.implement route to done, so a stale verdict is all that stands between the run and delivery.
    w.cfg.blueprint!.stages.get(IMPLEMENT)!.routes.push({ to: "done", when: "nothing to change" });
    const s = await seedRun(db, "run-binding-revert", { final: "OPEN_PR", open: true });
    const eng = engineFor(db, w, s);

    const { run: reverted } = await eng.rerunRun(s.run.id, IMPLEMENT, s.run.state_seq, true);
    expect(reverted.head_sha).toBe(s.commit1);
    expect(reverted.verdict).toMatchObject({ verdict: "pass", commit_sha: s.commit2 });

    const after = await implementSaysDone(db, eng, w, reverted.id);

    expect(after.state).toBe("ESCALATED");
    const reason = (await db.states(after.id)).at(-1)!.reason!;
    expect(reason).toContain("the change cannot be delivered");
    expect(reason).toContain(`verdict names ${s.commit2}, head is ${s.commit1}`);
  });

  dbTest("without a Revert the same verdict still binds the head, and the run is delivered", async () => {
    const { db } = await freshDb();
    const w = new World();
    w.cfg.blueprint!.stages.get(IMPLEMENT)!.routes.push({ to: "done", when: "nothing to change" });
    const s = await seedRun(db, "run-binding-control", { final: "OPEN_PR", open: true });
    const eng = engineFor(db, w, s);

    const { run: rerun } = await eng.rerunRun(s.run.id, IMPLEMENT, s.run.state_seq, false);
    expect(rerun.head_sha).toBe(s.commit2);

    const after = await implementSaysDone(db, eng, w, rerun.id);

    expect(after.state).toBe("OPEN_PR");
  });

  dbTest("a Revert's pushed sha becomes the run's head, and the push is recorded under its claim", async () => {
    const { db } = await freshDb();
    const w = new World();
    const s = await seedRun(db, "run-binding-head", { final: "OPEN_PR", open: true });
    const eng = engineFor(db, w, s);

    const { run } = await eng.rewindRun(s.run.id, IMPLEMENT, s.run.state_seq, true);

    expect(run.head_sha).toBe(remoteSha(s.remote, `refs/heads/${s.branch}`));
    const pushes = (await db.eventsForRun(s.run.id, "pushed")).filter(
      (e) => e.id !== eventId(s.run.id, "pushed", String(e.payload.sha)),
    );
    expect(pushes.map((e) => e.payload)).toEqual([{ branch: s.branch, sha: s.commit1 }]);
  });
});

describe("Stop, Continue, Cancel and Restart on a nested blueprint", () => {
  /** A run parked in `state`, as the engine leaves it. */
  async function parked(db: PgDb, w: World, id: string, state: string): Promise<Seeded> {
    const s = await seedRun(db, id);
    w.tickets.set(s.run.issue_ref, makeTicketFor(s.run));
    if (state === VERIFY || state === IMPLEMENT) {
      if (state === IMPLEMENT) await db.transition(id, IMPLEMENT, "fix attempt 2", 3);
    } else if (state === "NEEDS_INFO") await db.transition(id, state, "asked", null, { waiting_since: new Date() });
    else if (state === "AWAIT_PLAN_APPROVAL")
      await db.transition(id, state, "high risk", null, { waiting_since: new Date() });
    else if (state === "ESCALATED") await db.transition(id, state, "stuck", null, { resume_state: VERIFY });
    return { ...s, run: (await db.getRun(id))! };
  }
  const makeTicketFor = (run: Run): Ticket => run.ticket as Ticket;

  const STATES = [IMPLEMENT, VERIFY, "NEEDS_INFO", "AWAIT_PLAN_APPROVAL"] as const;

  dbTest.each(STATES)(
    "Stop then Continue from %s returns to the same Stage and mutates no Code host",
    async (state) => {
      const { db } = await freshDb();
      const w = new World();
      const s = await parked(db, w, `run-stop-${state}`, state);
      const eng = engineFor(db, w, s);

      const { run: stopped } = await eng.stopRun(s.run.id, s.run.state_seq);
      expect(stopped).toMatchObject({ state: "STOPPED", resume_state: state });
      const { run: resumed } = await eng.continueRun(stopped.id, stopped.state_seq);

      expect(resumed).toMatchObject({ state, resume_state: null });
      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);
      expect(w.writes).toEqual([]);
    },
  );

  dbTest.each(STATES)(
    "Cancel from %s ends the run, and Restart starts it again at the blueprint entry, with no Code host mutation",
    async (state) => {
      const { db } = await freshDb();
      const w = new World();
      const s = await parked(db, w, `run-cancel-${state}`, state);
      const eng = engineFor(db, w, s);

      const { run: cancelled } = await eng.cancelRun(s.run.id, s.run.state_seq);
      expect(cancelled.state).toBe("CANCELLED");
      const { run: fresh } = await eng.restartRun(cancelled.id, cancelled.state_seq);

      expect(fresh.id).not.toBe(cancelled.id);
      expect(fresh.state).toBe("triage");
      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);
      expect(w.writes).toEqual([]);
    },
  );

  dbTest(
    "Continue resumes an escalated run at the nested Stage that escalated, and Restart leaves its branch alone",
    async () => {
      const { db } = await freshDb();
      const w = new World();
      const s = await parked(db, w, "run-escalated", "ESCALATED");
      const eng = engineFor(db, w, s);

      const { run: resumed } = await eng.continueRun(s.run.id, s.run.state_seq);
      expect(resumed).toMatchObject({ state: VERIFY, resume_state: null });
      await db.transition(resumed.id, "ESCALATED", "stuck again", null, { resume_state: VERIFY });
      const stuck = (await db.getRun(resumed.id))!;
      const { run: fresh } = await eng.restartRun(stuck.id, stuck.state_seq);

      expect(fresh.state).toBe("triage");
      expect(remoteSha(s.remote, `refs/heads/${s.branch}`)).toBe(s.commit2);
      expect(w.writes).toEqual([]);
    },
  );
});

describe("the test remotes are local", () => {
  test("assertLocalRemote refuses a network remote", () => {
    for (const url of [
      "https://github.com/acme/api.git",
      "git@github.com:acme/api.git",
      "ssh://git@example.test/a.git",
      "origin",
    ]) {
      expect(() => assertLocalRemote(url)).toThrow();
    }
  });

  test("makeRemote returns a bare repository under os.tmpdir()", () => {
    assertLocalRemote(makeRemote().remote);
  });
});
