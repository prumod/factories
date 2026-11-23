/** The definitions fetcher against GitHub's real response shapes (the HTTP fake), and the deployment settings. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { GitHub } from "../src/adapters/github.js";
import { currentFetched, definitionFolder, definitionSourcesFromEnv, DefinitionsError, fetchDefinitions, recordCurrent, type DefinitionSource } from "../src/definition-source.js";
import { tmp } from "./fakes.js";
import { HttpFake, json } from "./httpfake.js";

const COMMIT = "6dcb09b5b57875f334f61aebed695e2e4193db5e";
const TREE = "9fb037999f264ba9a7fc6274d15fa3ae2ab98312";
const BLOB_FACTORY = "3d21ec53a331a6f037a91c368710b99387d012c1";
const BLOB_PROMPT = "4a1b6cd6d2f3b8f1a2f1d6a8a0d8c3f6e1e9b0aa";
const BLOB_DEEP = "5c2c7de7e3a4c9a2b3a2e7b9b1e9d4a7f2fa1cbb";

/** The body GitHub sends for GET /git/blobs/{sha}: base64 wrapped at 60 characters, with newlines. */
function blob(sha: string, text: string) {
  const content = Buffer.from(text).toString("base64").replace(/(.{60})/g, "$1\n") + "\n";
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
  const redirect = ((url: URL, init: RequestInit) => fetch(String(url).replace("https://api.github.com", github.url), init)) as unknown as typeof fetch;
  return new GitHub(async () => "ghs_token", { fetch: redirect, sleep: async () => undefined });
}

/** The routes of one commit, in the shapes GitHub documents for git/ref, git/trees (recursive) and git/blobs. */
function serveCommit(): void {
  github.on("GET", /^\/repos\/acme\/definitions\/git\/ref\/heads\/main$/, (_req, res) =>
    json(res, 200, {
      ref: "refs/heads/main",
      node_id: "MDM6UmVmcmVmcy9oZWFkcy9tYWlu",
      url: "https://api.github.com/repos/acme/definitions/git/refs/heads/main",
      object: { sha: COMMIT, type: "commit", url: `https://api.github.com/repos/acme/definitions/git/commits/${COMMIT}` },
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
        { path: "config/acme/factory.yaml", mode: "100644", type: "blob", sha: BLOB_FACTORY, size: 11, url: "https://api.github.com/x" },
        { path: "config/acme/agents", mode: "040000", type: "tree", sha: TREE, url: "https://api.github.com/x" },
        { path: "config/acme/agents/foreman.md", mode: "100644", type: "blob", sha: BLOB_PROMPT, size: LONG_PROMPT.length, url: "https://api.github.com/x" },
        { path: "config/vendored", mode: "160000", type: "commit", sha: COMMIT, url: "https://api.github.com/x" },
      ],
      ...(req.query.get("recursive") === "1" ? {} : { tree: [] }),
    }),
  );
  github.on("GET", new RegExp(`^/repos/acme/definitions/git/blobs/${BLOB_FACTORY}$`), (_req, res) => json(res, 200, blob(BLOB_FACTORY, "name: acme\n")));
  github.on("GET", new RegExp(`^/repos/acme/definitions/git/blobs/${BLOB_PROMPT}$`), (_req, res) => json(res, 200, blob(BLOB_PROMPT, LONG_PROMPT)));
  github.on("GET", new RegExp(`^/repos/acme/definitions/git/blobs/${BLOB_DEEP}$`), (_req, res) => json(res, 200, blob(BLOB_DEEP, "root")));
}

describe("fetching definitions through the real GitHub client", () => {
  test("downloads a recursive tree's blobs into a folder named by the commit, under the subfolder", async () => {
    serveCommit();
    const got = await fetchDefinitions(client(), source({ path: "config" }), null);
    expect(got).toEqual({ dir: definitionFolder(source({ path: "config" }), COMMIT), sha: COMMIT });
    // Base64 with line wraps decodes to the exact text; directories and submodules are not files; the subfolder is the root.
    expect(readFileSync(join(got!.dir, "acme/factory.yaml"), "utf-8")).toBe("name: acme\n");
    expect(readFileSync(join(got!.dir, "acme/agents/foreman.md"), "utf-8")).toBe(LONG_PROMPT);
    expect(existsSync(join(got!.dir, "README.md"))).toBe(false);
    expect(existsSync(join(got!.dir, "vendored"))).toBe(false);
    // The App's token authorizes every call, and the tree is asked for recursively.
    expect(github.seen.every((r) => r.headers.authorization === "Bearer ghs_token")).toBe(true);
    expect(github.seen.find((r) => r.path.includes("/git/trees/"))!.query.get("recursive")).toBe("1");
  });

  test("the whole repo is the definitions when no subfolder is set", async () => {
    serveCommit();
    const got = await fetchDefinitions(client(), source(), null);
    expect(readFileSync(join(got!.dir, "README.md"), "utf-8")).toBe("root");
    expect(readFileSync(join(got!.dir, "config/acme/factory.yaml"), "utf-8")).toBe("name: acme\n");
  });

  test("the commit already loaded costs one call: no tree, no blobs", async () => {
    serveCommit();
    expect(await fetchDefinitions(client(), source(), COMMIT)).toBeNull();
    expect(github.seen.map((r) => r.path)).toEqual(["/repos/acme/definitions/git/ref/heads/main"]);
  });

  test("a 404 on the branch says the repo, the branch and the App installation", async () => {
    github.on("GET", /.*/, (_req, res) => json(res, 404, { message: "Not Found", documentation_url: "https://docs.github.com/rest" }));
    const err = await fetchDefinitions(client(), source(), null).catch((e) => e);
    expect(err).toBeInstanceOf(DefinitionsError);
    expect(err.message).toContain("acme/definitions");
    expect(err.message).toContain("not installed");
  });

  test("a tree GitHub cut short is refused, not half downloaded", async () => {
    serveCommit();
    github.on("GET", new RegExp(`^/repos/acme/definitions/git/trees/${COMMIT}$`), (_req, res) => json(res, 200, { sha: TREE, truncated: true, tree: [] }));
    await expect(fetchDefinitions(client(), source(), null)).rejects.toThrow(/too large/);
    expect(existsSync(definitionFolder(source(), COMMIT))).toBe(false);
  });

  test("a failed download leaves no folder behind", async () => {
    serveCommit();
    github.on("GET", new RegExp(`^/repos/acme/definitions/git/blobs/${BLOB_PROMPT}$`), (_req, res) => json(res, 404, { message: "Not Found" }));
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
    expect(readFileSync(join(accepted.dir, "acme/factory.yaml"), "utf-8")).toBe("name: acme\n");
    expect(existsSync(join(accepted.dir, "README.md"))).toBe(false);
  });
});

describe("the deployment's settings", () => {
  test("no repo means the folder in the image", () => {
    expect(definitionSourcesFromEnv({}, "/data")).toEqual([]);
    expect(definitionSourcesFromEnv({ FACTORY_DEFINITIONS_REPO: "  " }, "/data")).toEqual([]);
  });

  test("the branch defaults to main and the poll interval to 60 seconds", () => {
    expect(definitionSourcesFromEnv({ FACTORY_DEFINITIONS_REPO: "acme/definitions" }, "/data")).toEqual([{ repo: "acme/definitions", branch: "main", path: "", pollSeconds: 60, dataDir: "/data" }]);
  });

  test("the branch, subfolder and interval are taken from the environment", () => {
    expect(
      definitionSourcesFromEnv({ FACTORY_DEFINITIONS_REPO: "acme/definitions", FACTORY_DEFINITIONS_BRANCH: "release", FACTORY_DEFINITIONS_PATH: "/factories/", FACTORY_DEFINITIONS_POLL_SECONDS: "15" }, "/data"),
    ).toEqual([{ repo: "acme/definitions", branch: "release", path: "factories", pollSeconds: 15, dataDir: "/data" }]);
  });

  test("a comma-separated list names several repos that share the branch, subfolder and interval", () => {
    expect(definitionSourcesFromEnv({ FACTORY_DEFINITIONS_REPO: "acme/one, acme/two ,", FACTORY_DEFINITIONS_PATH: ".f" }, "/data")).toEqual([
      { repo: "acme/one", branch: "main", path: ".f", pollSeconds: 60, dataDir: "/data" },
      { repo: "acme/two", branch: "main", path: ".f", pollSeconds: 60, dataDir: "/data" },
    ]);
  });

  test.each([
    [{ FACTORY_DEFINITIONS_REPO: "definitions" }, /owner\/name/],
    [{ FACTORY_DEFINITIONS_REPO: "acme/definitions", FACTORY_DEFINITIONS_PATH: "../up" }, /inside the repo/],
    [{ FACTORY_DEFINITIONS_REPO: "acme/definitions", FACTORY_DEFINITIONS_POLL_SECONDS: "soon" }, /POLL_SECONDS/],
    [{ FACTORY_DEFINITIONS_REPO: "acme/definitions", FACTORY_DEFINITIONS_POLL_SECONDS: "0" }, /POLL_SECONDS/],
    [{ FACTORY_DEFINITIONS_REPO: "../.." }, /owner\/name/],
    [{ FACTORY_DEFINITIONS_REPO: "acme/one,acme/one" }, /twice/],
    [{ FACTORY_DEFINITIONS_REPO: "acme/one,two" }, /owner\/name/],
    [{ FACTORY_DEFINITIONS_REPO: "acme/definitions", FACTORY_DEFINITIONS_BRANCH: "a#b" }, /branch name/],
  ])("%j is refused", (env, message) => {
    expect(() => definitionSourcesFromEnv(env, "/data")).toThrow(message);
  });
});
