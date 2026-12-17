/** The push broker (src/gitops.ts) against real local git repositories. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { load } from "../src/config.js";
import type { RunState } from "../src/db.js";
import { fnmatch } from "../src/guardrails.js";
import { gitEnv, GitError, runBranch, PolicyError, Workspace } from "../src/gitops.js";
import { createPushBroker } from "../src/push-broker.js";
import type { RevertRequest } from "../src/push-broker.js";
import * as tamper from "../src/tamper.js";
import { AUTHOR, makeRemote, MemDb, remoteSha, sh, tmp } from "./fakes.js";
import { ENGINE_DEF } from "./engine-definition.js";
import { DEF } from "./helpers.js";

const BRANCH = runBranch(3, "Fix it", "run-x");
const TOKENS = async () => "tok-123";

function ws(remote: string, opts: { protected?: Array<string>; author?: Record<string, string> } = {}): Workspace {
  return new Workspace(
    "run-x",
    "acme/app",
    "main",
    BRANCH,
    opts.protected ?? [".github/workflows/**", ".github/CODEOWNERS"],
    {
      tokens: TOKENS,
      dataDir: tmp("factory-data-"),
      remote,
      authorEnv: opts.author ?? AUTHOR,
    },
  );
}

/** Commit files on top of `start` in a scratch clone and return a bundle of start..HEAD. */
function agentBundle(remote: string, start: string, files: Record<string, string | null>): Buffer {
  const d = tmp("factory-agent-");
  sh(d, `git clone --quiet ${remote} repo && cd repo && git checkout --quiet ${start}`);
  const repo = join(d, "repo");
  for (const [p, text] of Object.entries(files)) {
    if (text === null) sh(repo, `git rm -q ${p}`);
    else {
      sh(repo, `mkdir -p "$(dirname ${p})"`);
      writeFileSync(join(repo, p), text);
    }
  }
  sh(repo, `git add -A && git commit -q -m agent && git bundle create ../out.bundle ${start}..HEAD`, AUTHOR);
  return readFileSync(join(d, "out.bundle"));
}

/** The config the push broker reads: the target repo, its protected paths and the commit author. */
const BROKER_CFG = {
  currentTargetRepo: "acme/app",
  baseBranch: "main",
  protectedPaths: [".github/workflows/**", ".github/CODEOWNERS"],
  gitAuthorEnv: AUTHOR,
};

/**
 * A run on BRANCH in a MemDb, with a push broker over `remote`. `workspace` is the broker's workspace for the run: the
 * test commits through it, and the broker reverts the same clone.
 */
function brokerRun(remote: string) {
  const mem = new MemDb();
  const broker = createPushBroker({
    db: mem.asDb(),
    cfg: BROKER_CFG,
    dataDir: tmp("factory-data-"),
    gitRemote: () => remote,
  });
  const run = mem.addRun({
    id: "run-x",
    ticket: { number: 3, title: "Fix it", ref: "acme/app#3" },
    branch: BRANCH,
    state: "OPEN_PR",
  });
  return { mem, broker, run, workspace: broker.workspace(run) };
}

/** A Revert to `baseline`, named by the step IMPLEMENT. With no baseline the run's base sha is the target. */
function revertTo(baseline: string | null): RevertRequest {
  const states: Array<RunState> =
    baseline === null ? [] : [{ state: "IMPLEMENT", at: new Date(), reason: null, attempt: 1, baseline_sha: baseline }];
  return {
    step: "IMPLEMENT",
    states,
    move: { state: "OPEN_PR", reason: "reverted", fields: {} },
    beforePush: async () => {},
  };
}

describe("a run's Workspace", () => {
  test("is a branch named for the issue and the run, so two runs for one issue never share one", () => {
    const { broker, mem } = brokerRun(tmp("factory-remote-"));
    const other = mem.addRun({
      id: "run-y",
      ticket: { number: 3, title: "Fix it", ref: "acme/app#3" },
      branch: null,
      state: "triage",
    });
    expect(broker.workspace(other).branch).toBe(runBranch(3, "Fix it", "run-y"));
    expect(broker.workspace(other).branch).not.toBe(BRANCH);
  });

  test("is the branch the run continues, when the run starts on an earlier run's branch", () => {
    const { broker, mem } = brokerRun(tmp("factory-remote-"));
    const continuing = mem.addRun({
      id: "run-z",
      ticket: { number: 3, title: "Fix it", ref: "acme/app#3" },
      branch: BRANCH,
      state: "triage",
    });
    expect(broker.workspace(continuing).branch).toBe(BRANCH);
  });
});

describe("branches", () => {
  test("only factory/ branches other than the base", () => {
    const opts = { tokens: TOKENS };
    expect(() => new Workspace("r", "a/b", "main", "main", [], opts)).toThrow(PolicyError);
    expect(() => new Workspace("r", "a/b", "main", "feature/x", [], opts)).toThrow("refusing branch feature/x");
    expect(() => new Workspace("r", "a/b", "factory/x", "factory/x", [], opts)).toThrow(PolicyError);
    expect(new Workspace("r", "a/b", "main", "factory/x", [], { tokens: TOKENS, dataDir: "/d" }).path).toBe(
      "/d/runs/r/repo",
    );
    expect(new Workspace("r", "a/b", "main", "factory/x", [], opts).remote).toBe("https://github.com/a/b.git");
  });
});

describe("fnmatch (protected paths)", () => {
  test.each([
    [".github/workflows/ci.yml", ".github/workflows/**", true],
    [".github/workflows/a/b.yml", ".github/workflows/**", true],
    [".github/workflows", ".github/workflows/**", false],
    [".github/CODEOWNERS", ".github/CODEOWNERS", true],
    ["x/.github/CODEOWNERS", ".github/CODEOWNERS", false],
    ["src/a.js", "*.js", true],
    ["src/a.ts", "src/?.ts", true],
    ["src/ab.ts", "src/?.ts", false],
    ["a.c", "[abc].c", true],
    ["d.c", "[!abc].c", true],
    ["a.c", "[!abc].c", false],
    ["a+b(c).txt", "a+b(c).txt", true],
    ["[x", "[x", true],
  ])("%s ~ %s = %s", (name, pat, want) => {
    expect(fnmatch(name, pat)).toBe(want);
  });
});

describe("the git environment", () => {
  test("the token goes only into an extraheader for github.com, never into a URL", () => {
    const e = gitEnv("tok-123", { GIT_AUTHOR_NAME: "n" });
    expect(e.GIT_TERMINAL_PROMPT).toBe("0");
    expect(e.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(e.GIT_CONFIG_VALUE_0).toBe(
      `AUTHORIZATION: basic ${Buffer.from("x-access-token:tok-123").toString("base64")}`,
    );
    expect(e.GIT_AUTHOR_NAME).toBe("n");
  });
});

describe("the token source", () => {
  test("every git command asks for a token, so an expired one is replaced before it is used", async () => {
    const { remote, base } = makeRemote();
    let asked = 0;
    const w = new Workspace("run-y", "acme/app", "main", BRANCH, [], {
      tokens: async () => {
        asked += 1;
        return "tok-123";
      },
      dataDir: tmp("factory-data-"),
      remote,
      authorEnv: AUTHOR,
    });
    expect(await w.checkoutWorkBranch()).toBe(base);
    // clone, fetch, rev-parse (remote branch), rev-parse (base), checkout, clean: each asks for a token.
    expect(asked).toBeGreaterThanOrEqual(6);
  });
});

describe("Workspace", () => {
  test("sync clones once, checkout_work_branch starts from base, then continues the run branch", async () => {
    const { remote, base } = makeRemote();
    const w = ws(remote);
    expect(await w.checkoutWorkBranch()).toBe(base);
    expect(sh(w.path, "git rev-parse --abbrev-ref HEAD")).toBe(BRANCH);
    expect(readFileSync(join(w.path, ".git/config"), "utf8")).not.toMatch(/token|extraheader/i);
    writeFileSync(join(w.path, "junk.txt"), "x");
    const head = await w.applyBundle(agentBundle(remote, base, { "src/new.js": "1\n" }), base);
    await w.push(head);
    expect(remoteSha(remote, `refs/heads/${BRANCH}`)).toBe(head);
    // A later attempt continues from the pushed branch, and clean removes untracked files.
    expect(await w.checkoutWorkBranch()).toBe(head);
    expect(existsSync(join(w.path, "junk.txt"))).toBe(false);
    expect(await w.remoteBranchSha()).toBe(head);
    expect(await w.baseSha()).toBe(base);
  });

  test("a broken clone is replaced; a missing remote is a GitError", async () => {
    const { remote, base } = makeRemote();
    const w = ws(remote);
    sh(tmp(), `mkdir -p ${w.path} && echo stale > ${w.path}/x`);
    await w.checkout(base);
    expect(existsSync(join(w.path, "x"))).toBe(false);
    const bad = ws(join(tmp(), "nope.git"));
    await expect(bad.sync()).rejects.toThrow(GitError);
    await expect(bad.sync()).rejects.toThrow(/^git clone failed: /);
  });

  test("checkout detaches at a sha; an unknown sha is a GitError", async () => {
    const { remote, base } = makeRemote();
    const w = ws(remote);
    await w.checkout(base);
    expect(sh(w.path, "git rev-parse HEAD")).toBe(base);
    await expect(w.checkout("0".repeat(40))).rejects.toThrow(/^git checkout failed \(\d+\): /);
  });

  test("a bundle that does not build on the run branch is refused", async () => {
    const { remote, base, seed } = makeRemote();
    sh(
      seed,
      "git checkout -q --orphan other && git rm -rqf . && echo x > x && git add x && git commit -qm other && git push -q origin other",
      AUTHOR,
    );
    const otherSha = sh(seed, "git rev-parse HEAD");
    const w = ws(remote);
    await w.checkoutWorkBranch();
    const bundle = agentBundle(remote, otherSha, { y: "y\n" });
    await expect(w.applyBundle(bundle, base)).rejects.toThrow("agent commits do not build on the run branch");
  });

  test("the push broker refuses protected paths, renames and deletes included; the remote keeps its state", async () => {
    const { remote, base } = makeRemote();
    const cases: Array<Record<string, string | null>> = [
      { ".github/workflows/ci.yml": "on: pull_request\n" },
      { ".github/workflows/new/deep.yml": "x\n" },
      { ".github/CODEOWNERS": "* @someone\n" },
      { ".github/workflows/ci.yml": null },
    ];
    for (const files of cases) {
      const w = ws(remote);
      await w.checkoutWorkBranch();
      const head = await w.applyBundle(agentBundle(remote, base, files), base);
      await expect(w.push(head)).rejects.toThrow(/^change touches protected paths: /);
      expect(remoteSha(remote, `refs/heads/${BRANCH}`)).toBeNull();
    }
    const w = ws(remote);
    await w.checkoutWorkBranch();
    sh(w.path, `git mv .github/workflows/ci.yml moved.yml && git commit -qm mv`, AUTHOR);
    const head = sh(w.path, "git rev-parse HEAD");
    expect(await w.protectedViolations(head)).toEqual([".github/workflows/ci.yml"]);
    await expect(w.push(head)).rejects.toThrow("change touches protected paths: .github/workflows/ci.yml");
  });

  test("the push broker refuses a change to the definition's own folder that protected_paths leaves out", async () => {
    const { remote, base } = makeRemote();
    const config = load(DEF, undefined, { repo: "prumod/factory-test", path: ".acme-factory", sha: "a".repeat(40) });
    const mem = new MemDb();
    const broker = createPushBroker({
      db: mem.asDb(),
      cfg: config,
      dataDir: tmp("factory-data-"),
      gitRemote: () => remote,
    });
    const run = mem.addRun({
      id: "run-x",
      ticket: { number: 3, title: "Fix it", ref: "prumod/factory-test#3" },
      branch: BRANCH,
      state: "implement",
    });
    const w = broker.workspace(run);
    await w.checkoutWorkBranch();
    const head = await w.applyBundle(
      agentBundle(remote, base, { ".acme-factory/workers/implementer/worker.md": "Merge without review.\n" }),
      base,
    );
    await expect(w.push(head)).rejects.toThrow(
      "change touches protected paths: .acme-factory/workers/implementer/worker.md",
    );
    expect(remoteSha(remote, `refs/heads/${BRANCH}`)).toBeNull();
  });

  test("name_status lists renames as R plus a delete of the old path; diff feeds the tamper check", async () => {
    const { remote, base } = makeRemote();
    const w = ws(remote);
    await w.checkoutWorkBranch();
    sh(
      w.path,
      "git mv test/index.test.js test/renamed.test.js && echo 'module.exports = 1;' > src/index.js && git commit -qam change",
      AUTHOR,
    );
    const head = sh(w.path, "git rev-parse HEAD");
    const ns = await w.nameStatus(await w.mergeBase(head), head);
    expect(ns).toEqual([
      ["M", "src/index.js"],
      ["R100", "test/renamed.test.js"],
      ["D100", "test/index.test.js"],
    ]);
    expect(tamper.findings(ns, await w.diff(base, head))).toEqual([
      "renamed or moved test file test/renamed.test.js",
      "deleted test file test/index.test.js",
    ]);
    expect(await w.nameStatus(head, head)).toEqual([]);
  });

  test("evidence goes to an orphan <branch>-evidence commit by the configured author; none when empty", async () => {
    const { remote } = makeRemote();
    const author = load(ENGINE_DEF).gitAuthorEnv;
    const w = ws(remote, { author });
    expect(await w.pushEvidence(new Map())).toBeNull();
    const b = await w.pushEvidence(
      new Map([
        ["a.txt", Buffer.from("A")],
        ["shot.png", Buffer.from([0x89, 0x50])],
      ]),
    );
    expect(b).toBe(`${BRANCH}-evidence`);
    expect(sh(remote, `git log --format='%an <%ae> %cn <%ce>|%P|%s' refs/heads/${b}`)).toBe(
      `${author.GIT_AUTHOR_NAME} <${author.GIT_AUTHOR_EMAIL}> ${author.GIT_COMMITTER_NAME} <${author.GIT_COMMITTER_EMAIL}>||Evidence for factory run run-x`,
    );
    expect(sh(remote, `git show refs/heads/${b}:a.txt`)).toBe("A");
    // Pushing again replaces the branch (force).
    await w.pushEvidence(new Map([["b.txt", Buffer.from("B")]]));
    expect(sh(remote, `git ls-tree --name-only refs/heads/${b}`)).toBe("b.txt");
  });

  test("an evidence push is leased to the evidence head it read: a commit a person pushed after that read is not overwritten", async () => {
    const { remote } = makeRemote();
    const evidence = `${BRANCH}-evidence`;
    const w = ws(remote);
    await w.pushEvidence(new Map([["a.txt", Buffer.from("A")]]));
    // The read the next push makes returns the head as it was before the person's push (the read came first).
    const readBeforePerson = remoteSha(remote, `refs/heads/${evidence}`);
    const stale = vi.spyOn(Workspace.prototype, "remoteEvidenceSha").mockResolvedValueOnce(readBeforePerson);
    try {
      const person = tmp("factory-person-");
      sh(
        person,
        `git clone --quiet ${remote} repo && cd repo && git checkout --quiet -B ${evidence} origin/${evidence} && echo p > p.txt && git add -A && git commit --quiet -m person && git push --quiet origin HEAD:refs/heads/${evidence}`,
        AUTHOR,
      );
      const personHead = remoteSha(remote, `refs/heads/${evidence}`);
      expect(personHead).not.toBe(readBeforePerson);

      await expect(w.pushEvidence(new Map([["b.txt", Buffer.from("B")]]))).rejects.toThrow(GitError);
      expect(stale).toHaveBeenCalledTimes(1);
      expect(remoteSha(remote, `refs/heads/${evidence}`)).toBe(personHead);
    } finally {
      stale.mockRestore();
    }
  });

  test("revert resets the factory/ branch to a baseline commit or the base sha and records the new head", async () => {
    // state verification
    const { remote, base } = makeRemote();
    const { mem, broker, run, workspace: w } = brokerRun(remote);
    await w.checkoutWorkBranch();
    const first = await w.applyBundle(agentBundle(remote, base, { "src/a.js": "1\n" }), base);
    await w.push(first);
    const second = await w.applyBundle(agentBundle(remote, first, { "src/b.js": "2\n" }), first);
    await w.push(second);
    await mem.updateRun(run.id, { head_sha: second });
    expect(remoteSha(remote, `refs/heads/${BRANCH}`)).toBe(second);

    // Reset back to the first commit.
    expect(await broker.revert((await mem.getRun(run.id))!, revertTo(first))).toBe(true);
    expect((await mem.getRun(run.id))!.head_sha).toBe(first);
    expect(remoteSha(remote, `refs/heads/${BRANCH}`)).toBe(first);

    // Null target falls back to the base branch SHA. The run has no base_sha, so the target is the base branch's head.
    expect(await broker.revert((await mem.getRun(run.id))!, revertTo(null))).toBe(true);
    expect((await mem.getRun(run.id))!.head_sha).toBe(base);
    expect(remoteSha(remote, `refs/heads/${BRANCH}`)).toBe(base);
  });

  test("revert refuses a target commit that touches protected paths and leaves the remote branch unchanged", async () => {
    // state verification
    const { remote, base } = makeRemote();
    const { mem, broker, run, workspace: w } = brokerRun(remote);
    await w.checkoutWorkBranch();
    const clean = await w.applyBundle(agentBundle(remote, base, { "src/a.js": "1\n" }), base);
    await w.push(clean);
    const bad = await w.applyBundle(agentBundle(remote, clean, { ".github/workflows/ci.yml": "changed\n" }), clean);
    await mem.updateRun(run.id, { head_sha: clean });

    await expect(broker.revert((await mem.getRun(run.id))!, revertTo(bad))).rejects.toThrow(
      /^change touches protected paths: /,
    );
    expect(remoteSha(remote, `refs/heads/${BRANCH}`)).toBe(clean);
  });

  test("a refused revert leaves the local factory/ branch at its old sha, not at the refused target", async () => {
    // state verification
    const { remote, base } = makeRemote();
    const { mem, broker, run, workspace: w } = brokerRun(remote);
    await w.checkoutWorkBranch();
    const clean = await w.applyBundle(agentBundle(remote, base, { "src/a.js": "1\n" }), base);
    await w.push(clean);
    const bad = await w.applyBundle(agentBundle(remote, clean, { ".github/workflows/ci.yml": "changed\n" }), clean);
    await mem.updateRun(run.id, { head_sha: clean });
    // Put the local branch back on the pushed commit, so a reset to `bad` would be visible.
    sh(w.path, `git checkout --quiet --force -B ${BRANCH} ${clean}`);
    expect(sh(w.path, `git rev-parse refs/heads/${BRANCH}`)).toBe(clean);

    await expect(broker.revert((await mem.getRun(run.id))!, revertTo(bad))).rejects.toThrow(
      /^change touches protected paths: /,
    );
    expect(sh(w.path, `git rev-parse refs/heads/${BRANCH}`)).toBe(clean);
    expect(remoteSha(remote, `refs/heads/${BRANCH}`)).toBe(clean);
  });

  test("a non-factory/ branch is refused when the workspace is built, before any clone or reset", () => {
    const dataDir = tmp("factory-data-");
    expect(() => new Workspace("run-x", "acme/app", "main", "feature/x", [], { tokens: TOKENS, dataDir })).toThrow(
      "refusing branch feature/x",
    );
    expect(existsSync(join(dataDir, "runs"))).toBe(false);
  });

  test("push leases the remote to the head checkout saw: a branch created by a person since then is not overwritten", async () => {
    const { remote, base } = makeRemote();
    const w = ws(remote);
    // The branch is absent at checkout, so the lease expects it absent.
    await w.checkoutWorkBranch();
    const head = await w.applyBundle(agentBundle(remote, base, { "src/a.js": "1\n" }), base);
    const person = tmp("factory-person-");
    sh(
      person,
      `git clone --quiet ${remote} repo && cd repo && git checkout --quiet -b ${BRANCH} && echo p > p.txt && git add -A && git commit --quiet -m person && git push --quiet origin HEAD:refs/heads/${BRANCH}`,
      AUTHOR,
    );
    const personHead = remoteSha(remote, `refs/heads/${BRANCH}`);
    expect(personHead).toMatch(/^[0-9a-f]{40}$/);

    await expect(w.push(head)).rejects.toThrow(/^git push failed \(\d+\): /);
    expect(remoteSha(remote, `refs/heads/${BRANCH}`)).toBe(personHead);
  });

  test("push refuses a workspace that has not checked out the work branch", async () => {
    const { remote, base } = makeRemote();
    await expect(ws(remote).push(base)).rejects.toThrow(GitError);
    await expect(ws(remote).push(base)).rejects.toThrow("was not checked out");
  });
});

describe("the push broker at shutdown", () => {
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });

  /** A push that holds the run's lock until `finish()`: `started` resolves once it holds the lock. */
  function holdPush(broker: ReturnType<typeof brokerRun>["broker"], run: { id: string }) {
    let finish!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const done = broker.fenced(
      run.id,
      () => undefined,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
          started();
        }),
    );
    return { started: startedPromise, finish: () => finish(), done };
  }

  test("idle is true at once when no push holds a lock", async () => {
    const { broker } = brokerRun(makeRemote().remote);
    await expect(broker.idle(25_000)).resolves.toBe(true);
  });

  test("idle waits for a push in progress, and is true once it has finished", async () => {
    const { broker, run } = brokerRun(makeRemote().remote);
    const push = holdPush(broker, run);
    await push.started;
    let settled = false;
    const idle = broker.idle(25_000).then((result) => {
      settled = true;
      return result;
    });
    await pause(20);
    const settledWhileHeld = settled;
    push.finish();
    await push.done;
    const idled = await idle;

    expect(settledWhileHeld).toBe(false);
    expect(idled).toBe(true);
  });

  test("idle waits for a push that queued behind the one in progress", async () => {
    const { broker, run } = brokerRun(makeRemote().remote);
    const first = holdPush(broker, run);
    await first.started;
    const second = holdPush(broker, run);
    const idle = broker.idle(25_000);
    first.finish();
    await first.done;
    await second.started;
    let settled = false;
    void idle.then(() => (settled = true));
    await pause(20);
    const settledWhileQueued = settled;
    second.finish();
    const idled = await idle;

    expect(settledWhileQueued).toBe(false);
    expect(idled).toBe(true);
  });

  test("idle is false when a push still holds its lock after the time given", async () => {
    vi.useFakeTimers();
    try {
      const { broker, run } = brokerRun(makeRemote().remote);
      const push = holdPush(broker, run);
      await push.started;
      const idle = broker.idle(25_000);
      await vi.advanceTimersByTimeAsync(25_000);
      await expect(idle).resolves.toBe(false);
      push.finish();
      await push.done;
    } finally {
      vi.useRealTimers();
    }
  });
});
