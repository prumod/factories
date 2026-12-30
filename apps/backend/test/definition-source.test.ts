/** The definitions fetcher against GitHub's real response shapes (the HTTP fake), and the watch on a registered repository. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { GitHub } from "../src/adapters/github.js";
import {
  createDefinitionWake,
  currentFetched,
  definitionFolder,
  DefinitionsError,
  fetchDefinitions,
  recordCurrent,
  watchDefinitions,
} from "../src/definition-source.js";
import type { DefinitionSource } from "../src/definition-source.js";
import { tmp, walkFiles } from "./fakes.js";
import { DEF } from "./helpers.js";
import { HttpFake, json } from "./httpfake.js";

const COMMIT = "6dcb09b5b57875f334f61aebed695e2e4193db5e";
const TREE = "9fb037999f264ba9a7fc6274d15fa3ae2ab98312";
const BLOB_FACTORY = "3d21ec53a331a6f037a91c368710b99387d012c1";
const BLOB_PROMPT = "4a1b6cd6d2f3b8f1a2f1d6a8a0d8c3f6e1e9b0aa";
const BLOB_DEEP = "5c2c7de7e3a4c9a2b3a2e7b9b1e9d4a7f2fa1cbb";

describe("definition wake", () => {
  test("wakes a waiting poll and coalesces notifications during a poll", async () => {
    const wake = createDefinitionWake();
    const abort = new AbortController();
    const waiting = wake.wait(60_000, abort.signal);
    wake.notify();
    expect(await waiting).toBe("notified");
    wake.notify();
    expect(await wake.wait(60_000, abort.signal)).toBe("notified");
    abort.abort();
  });
});

/** The body GitHub sends for GET /git/blobs/{sha}: base64 wrapped at 60 characters, with newlines. */
function blob(sha: string, text: string) {
  const content =
    Buffer.from(text)
      .toString("base64")
      .replaceAll(/(.{60})/g, "$1\n") + "\n";
  return {
    sha,
    node_id: "MDQ6QmxvYjE=",
    size: Buffer.byteLength(text),
    url: `https://api.github.com/repos/acme/definitions/git/blobs/${sha}`,
    content,
    encoding: "base64",
  };
}

const LONG_PROMPT = `# Foreman\n${"A long line that makes base64 wrap. ".repeat(10)}\n`;

let github: HttpFake;
let dataDir: string;
beforeEach(async () => {
  github = await new HttpFake().start();
  dataDir = tmp("factory-data-");
});
afterEach(async () => {
  await github.stop();
});

function source(over: Partial<DefinitionSource> = {}): DefinitionSource {
  return { repo: "acme/definitions", branch: "main", path: "", pollSeconds: 60, dataDir, ...over };
}

/** The real client, sent to the HTTP fake instead of api.github.com. */
function client(): GitHub {
  const redirect = ((url: URL, init: RequestInit) =>
    fetch(String(url).replace("https://api.github.com", github.url), init)) as unknown as typeof fetch;
  return new GitHub(async () => "ghs_token", { fetch: redirect, sleep: async () => undefined });
}

/** The routes of one commit, in the shapes GitHub documents for git/ref, git/trees (recursive) and git/blobs. */
function serveCommit(): void {
  github.on("GET", /^\/repos\/acme\/definitions\/git\/ref\/heads\/main$/, (_req, res) =>
    json(res, 200, {
      ref: "refs/heads/main",
      node_id: "MDM6UmVmcmVmcy9oZWFkcy9tYWlu",
      url: "https://api.github.com/repos/acme/definitions/git/refs/heads/main",
      object: {
        sha: COMMIT,
        type: "commit",
        url: `https://api.github.com/repos/acme/definitions/git/commits/${COMMIT}`,
      },
    }),
  );
  github.on("GET", new RegExp(`^/repos/acme/definitions/git/trees/${COMMIT}$`), (req, res) =>
    json(res, 200, {
      sha: TREE,
      url: `https://api.github.com/repos/acme/definitions/git/trees/${TREE}`,
      truncated: false,
      tree: [
        { path: "README.md", mode: "100644", type: "blob", sha: BLOB_DEEP, size: 4, url: "https://api.github.com/x" },
        { path: "config", mode: "040000", type: "tree", sha: TREE, url: "https://api.github.com/x" },
        { path: "config/acme", mode: "040000", type: "tree", sha: TREE, url: "https://api.github.com/x" },
        {
          path: "config/acme/factory.yaml",
          mode: "100644",
          type: "blob",
          sha: BLOB_FACTORY,
          size: 11,
          url: "https://api.github.com/x",
        },
        { path: "config/acme/workers", mode: "040000", type: "tree", sha: TREE, url: "https://api.github.com/x" },
        {
          path: "config/acme/workers/foreman/worker.md",
          mode: "100644",
          type: "blob",
          sha: BLOB_PROMPT,
          size: LONG_PROMPT.length,
          url: "https://api.github.com/x",
        },
        { path: "config/vendored", mode: "160000", type: "commit", sha: COMMIT, url: "https://api.github.com/x" },
      ],
      ...(req.query.get("recursive") === "1" ? {} : { tree: [] }),
    }),
  );
  github.on("GET", new RegExp(`^/repos/acme/definitions/git/blobs/${BLOB_FACTORY}$`), (_req, res) =>
    json(res, 200, blob(BLOB_FACTORY, "name: acme\n")),
  );
  github.on("GET", new RegExp(`^/repos/acme/definitions/git/blobs/${BLOB_PROMPT}$`), (_req, res) =>
    json(res, 200, blob(BLOB_PROMPT, LONG_PROMPT)),
  );
  github.on("GET", new RegExp(`^/repos/acme/definitions/git/blobs/${BLOB_DEEP}$`), (_req, res) =>
    json(res, 200, blob(BLOB_DEEP, "root")),
  );
}

describe("fetching definitions through the real GitHub client", () => {
  test("downloads a recursive tree's blobs into a folder named by the commit, under the subfolder", async () => {
    serveCommit();
    const got = await fetchDefinitions(client(), source({ path: "config" }), null);
    expect(got).toEqual({
      dir: definitionFolder(source({ path: "config" }), COMMIT),
      repo: "acme/definitions",
      path: "config",
      sha: COMMIT,
    });
    // Base64 with line wraps decodes to the exact text; directories and submodules are not files; the subfolder is the root.
    expect(readFileSync(join(got!.dir, "acme/factory.yaml"), "utf8")).toBe("name: acme\n");
    expect(readFileSync(join(got!.dir, "acme/workers/foreman/worker.md"), "utf8")).toBe(LONG_PROMPT);
    expect(existsSync(join(got!.dir, "README.md"))).toBe(false);
    expect(existsSync(join(got!.dir, "vendored"))).toBe(false);
    // The App's token authorizes every call, and the tree is asked for recursively.
    expect(github.seen.every((r) => r.headers.authorization === "Bearer ghs_token")).toBe(true);
    expect(github.seen.find((r) => r.path.includes("/git/trees/"))!.query.get("recursive")).toBe("1");
  });

  test("the whole repo is the definitions when no subfolder is set", async () => {
    serveCommit();
    const got = await fetchDefinitions(client(), source(), null);
    expect(readFileSync(join(got!.dir, "README.md"), "utf8")).toBe("root");
    expect(readFileSync(join(got!.dir, "config/acme/factory.yaml"), "utf8")).toBe("name: acme\n");
  });

  test("the commit already loaded costs one call: no tree, no blobs", async () => {
    serveCommit();
    expect(await fetchDefinitions(client(), source(), COMMIT)).toBeNull();
    expect(github.seen.map((r) => r.path)).toEqual(["/repos/acme/definitions/git/ref/heads/main"]);
  });

  test("a 404 on the branch says the repo, the branch and the App installation", async () => {
    github.on("GET", /.*/, (_req, res) =>
      json(res, 404, { message: "Not Found", documentation_url: "https://docs.github.com/rest" }),
    );
    const err = (await fetchDefinitions(client(), source(), null).catch((error: unknown) => error)) as Error;
    expect(err).toBeInstanceOf(DefinitionsError);
    expect(err.message).toContain("acme/definitions");
    expect(err.message).toContain("not installed");
  });

  test("a tree GitHub cut short is refused, not half downloaded", async () => {
    serveCommit();
    github.on("GET", new RegExp(`^/repos/acme/definitions/git/trees/${COMMIT}$`), (_req, res) =>
      json(res, 200, { sha: TREE, truncated: true, tree: [] }),
    );
    await expect(fetchDefinitions(client(), source(), null)).rejects.toThrow(/too large/);
    expect(existsSync(definitionFolder(source(), COMMIT))).toBe(false);
  });

  test("a failed download leaves no folder behind", async () => {
    serveCommit();
    github.on("GET", new RegExp(`^/repos/acme/definitions/git/blobs/${BLOB_PROMPT}$`), (_req, res) =>
      json(res, 404, { message: "Not Found" }),
    );
    await expect(fetchDefinitions(client(), source({ path: "config" }), null)).rejects.toThrow(/HTTP 404/);
    expect(existsSync(definitionFolder(source({ path: "config" }), COMMIT))).toBe(false);
    expect(currentFetched(source({ path: "config" }))).toBeNull();
  });
});

describe("the recorded folder", () => {
  test("is the one to load only for the source that fetched it", async () => {
    serveCommit();
    const src = source({ path: "config" });
    const got = (await fetchDefinitions(client(), src, null))!;
    expect(currentFetched(src)).toBeNull(); // fetched is not accepted until recorded
    recordCurrent(src, got.sha);
    expect(currentFetched(src)).toEqual(got);
    expect(currentFetched({ ...src, branch: "other" })).toBeNull();
    expect(currentFetched({ ...src, repo: "acme/else" })).toBeNull();
    expect(currentFetched({ ...src, path: "" })).toBeNull();
  });

  test("a fetch of another subfolder at the same commit cannot replace the folder recorded for this one", async () => {
    serveCommit();
    const subfolder = source({ path: "config" });
    const accepted = (await fetchDefinitions(client(), subfolder, null))!;
    recordCurrent(subfolder, accepted.sha);
    await fetchDefinitions(client(), source(), null); // the same commit, the whole repo
    expect(currentFetched(subfolder)).toEqual(accepted);
    expect(readFileSync(join(accepted.dir, "acme/factory.yaml"), "utf8")).toBe("name: acme\n");
    expect(existsSync(join(accepted.dir, "README.md"))).toBe(false);
  });
});

/** A branch whose head the test moves. Each commit serves its files the way GitHub does for git/ref, git/trees and git/blobs. */
function serveBranch(commits: Record<string, Record<string, string>>): { head: string } {
  const branch = { head: "" };
  github.on("GET", /^\/repos\/acme\/definitions\/git\/ref\/heads\/main$/, (_req, res) =>
    json(res, 200, { ref: "refs/heads/main", object: { sha: branch.head, type: "commit" } }),
  );
  for (const [sha, files] of Object.entries(commits)) {
    const entries = Object.entries(files).map(([path, text]) => ({
      path,
      text,
      sha: createHash("sha1").update(text).digest("hex"),
    }));
    github.on("GET", new RegExp(`^/repos/acme/definitions/git/trees/${sha}$`), (_req, res) =>
      json(res, 200, {
        sha,
        truncated: false,
        tree: entries.map((e) => ({
          path: e.path,
          mode: "100644",
          type: "blob",
          sha: e.sha,
          size: Buffer.byteLength(e.text),
        })),
      }),
    );
    for (const e of entries)
      github.on("GET", new RegExp(`^/repos/acme/definitions/git/blobs/${e.sha}$`), (_req, res) =>
        json(res, 200, blob(e.sha, e.text)),
      );
  }
  return branch;
}

/** The factory-test definition as one commit's files: a folder the validator accepts. */
const FACTORY_TEST: Record<string, string> = Object.fromEntries(
  walkFiles(DEF).map((p) => [relative(DEF, p), readFileSync(p, "utf8")]),
);
const RUNNING = "a".repeat(40);
const BROKEN = "b".repeat(40);
const NEW = "c".repeat(40);

describe("watching a registered repository for a new commit", () => {
  /** Polls every 10 ms, so a test sees several polls in well under a second. */
  const fast = () => source({ pollSeconds: 0.01 });
  const refs = () => github.seen.filter((r) => r.path === "/repos/acme/definitions/git/ref/heads/main").length;
  const downloads = (sha: string) =>
    github.seen.filter((r) => r.path === `/repos/acme/definitions/git/trees/${sha}`).length;

  /** Resolves once `cond` holds; fails after about five seconds. */
  async function until(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 500 && !cond(); i++)
      await new Promise((r) => {
        setTimeout(r, 10);
      });
    if (!cond()) throw new Error("the condition never held");
  }

  test("a branch still at the running commit is polled, and nothing is downloaded", async () => {
    const branch = serveBranch({});
    branch.head = RUNNING;
    const abort = new AbortController();
    const watch = watchDefinitions(client(), fast(), RUNNING, () => {}, abort.signal);
    await until(() => refs() >= 3);
    abort.abort();
    expect(await watch).toBe(false);
    expect(github.seen.filter((r) => r.path.includes("/git/trees/") || r.path.includes("/git/blobs/"))).toEqual([]);
  });

  test("a new commit that fails validation is not recorded or downloaded again, and the next valid commit is applied", async () => {
    const branch = serveBranch({ [BROKEN]: { "factory.yaml": "name: broken\n" }, [NEW]: FACTORY_TEST });
    branch.head = BROKEN;
    const build = vi.fn();
    const watch = watchDefinitions(client(), fast(), RUNNING, build, new AbortController().signal);
    await until(() => refs() >= 3);
    expect(downloads(BROKEN)).toBe(1);
    expect(currentFetched(fast())).toBeNull();
    expect(existsSync(definitionFolder(fast(), BROKEN))).toBe(false);
    expect(build).not.toHaveBeenCalled();

    branch.head = NEW;
    expect(await watch).toBe(true);
    expect(build).toHaveBeenCalledTimes(1);
    expect(currentFetched(fast())?.sha).toBe(NEW);
  });

  test("a commit that validates but fails to start is rejected the same way", async () => {
    const branch = serveBranch({ [NEW]: FACTORY_TEST });
    branch.head = NEW;
    const abort = new AbortController();
    const watch = watchDefinitions(
      client(),
      fast(),
      RUNNING,
      () => {
        throw new Error("no engine for this factory");
      },
      abort.signal,
    );
    await until(() => refs() >= 3);
    abort.abort();
    expect(await watch).toBe(false);
    expect(downloads(NEW)).toBe(1);
    expect(currentFetched(fast())).toBeNull();
    expect(existsSync(definitionFolder(fast(), NEW))).toBe(false);
  });

  test("with onReload, valid commits are applied in place and watching continues until aborted", async () => {
    const SECOND = "d".repeat(40);
    const branch = serveBranch({
      [BROKEN]: { "factory.yaml": "name: broken\n" },
      [NEW]: FACTORY_TEST,
      [SECOND]: FACTORY_TEST,
    });
    const reloaded: Array<string> = [];
    const build = vi.fn();
    const abort = new AbortController();
    branch.head = BROKEN;
    const watch = watchDefinitions(client(), fast(), RUNNING, build, abort.signal, (from) => {
      reloaded.push(from.sha);
    });
    await until(() => refs() >= 2);
    expect(reloaded).toEqual([]);
    expect(build).not.toHaveBeenCalled();

    branch.head = NEW;
    await until(() => reloaded.length === 1);
    expect(reloaded).toEqual([NEW]);
    expect(currentFetched(fast())?.sha).toBe(NEW);

    branch.head = SECOND;
    await until(() => reloaded.length === 2);
    expect(reloaded).toEqual([NEW, SECOND]);
    expect(currentFetched(fast())?.sha).toBe(SECOND);

    abort.abort();
    expect(await watch).toBe(false);
    expect(build).toHaveBeenCalledTimes(2);
  });

  test("pruning keeps definition folders referenced by active runs", async () => {
    const FIRST = "1".repeat(40);
    const SECOND = "2".repeat(40);
    const THIRD = "3".repeat(40);
    const branch = serveBranch({
      [FIRST]: FACTORY_TEST,
      [SECOND]: FACTORY_TEST,
      [THIRD]: FACTORY_TEST,
    });
    const pinned = new Set<string>([FIRST]);
    const reloaded: Array<string> = [];
    const abort = new AbortController();
    branch.head = FIRST;
    const watch = watchDefinitions(
      client(),
      fast(),
      RUNNING,
      () => {},
      abort.signal,
      (from) => {
        reloaded.push(from.sha);
      },
      async () => [...pinned],
    );
    await until(() => reloaded.length === 1);
    expect(existsSync(definitionFolder(fast(), FIRST))).toBe(true);

    branch.head = SECOND;
    await until(() => reloaded.length === 2);
    // FIRST is pinned by an active run, so it stays on disk.
    expect(existsSync(definitionFolder(fast(), FIRST))).toBe(true);
    expect(existsSync(definitionFolder(fast(), SECOND))).toBe(true);

    // Once FIRST is no longer pinned and THIRD replaces SECOND, FIRST is pruned.
    pinned.delete(FIRST);
    branch.head = THIRD;
    await until(() => reloaded.length === 3);
    expect(existsSync(definitionFolder(fast(), FIRST))).toBe(false);
    expect(existsSync(definitionFolder(fast(), SECOND))).toBe(true);
    expect(existsSync(definitionFolder(fast(), THIRD))).toBe(true);

    abort.abort();
    expect(await watch).toBe(false);
  });
});
