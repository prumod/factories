/** The host setup commands (src/setup.ts), with fakes for the shell, GitHub and the terminal. */
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import * as config from "../src/config.js";
import {
  main,
  github,
  missingPermissions,
  parseArgs,
  parseEnvFile,
  requiredImages,
  upsertEnv,
  UsageError,
} from "../src/setup.js";
import type { ExecResult, Host } from "../src/setup.js";
import { tmp } from "./fakes.js";
import { HttpFake, json } from "./httpfake.js";
import { ENGINE_DEF } from "./engine-definition.js";

const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();
const GRANTED = {
  actions: "read",
  checks: "read",
  contents: "write",
  issues: "write",
  pull_requests: "write",
  metadata: "read",
};

test("GitHub setup requests fail fast when the dependency hangs", async () => {
  const host = {
    fetch: (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")), {
          once: true,
        });
      }),
  } as unknown as Host;
  await expect(github(host, "token", "/user", "GET", 10)).rejects.toThrow();
});

interface World {
  host: Host;
  out: Array<string>;
  err: Array<string>;
  root: string;
  calls: Array<string>;
  /** command line ("docker version ...") -> result; unlisted commands succeed with no output. */
  exec: Map<string, ExecResult>;
  secretAnswer: { value: string };
  github: { permissions: Record<string, string>; repos: Array<string>; appKeys: Map<string, string> };
}

function world(): World {
  const root = tmp("setup-");
  mkdirSync(join(root, "deploy"), { recursive: true });
  writeFileSync(join(root, "deploy", "opensandbox.toml"), 'execd_image = "exec:1"\n[egress]\nimage = "egress:1"\n');
  const w = {
    out: [] as Array<string>,
    err: [] as Array<string>,
    root,
    calls: [] as Array<string>,
    exec: new Map<string, ExecResult>(),
    secretAnswer: { value: "" },
    github: { permissions: { ...GRANTED }, repos: [] as Array<string>, appKeys: new Map<string, string>() },
  } as unknown as World;
  const cfg = config.load(ENGINE_DEF);
  w.github.repos = [cfg.targetRepo];
  w.host = {
    root,
    cfgs: () => [cfg],
    exec: async (cmd, args) => {
      const line = [cmd, ...args].join(" ");
      w.calls.push(line);
      for (const [prefix, r] of w.exec) if (line.startsWith(prefix)) return r;
      return {
        code: 0,
        stdout:
          cmd === "docker" && args[0] === "compose"
            ? "2.30.0\n"
            : cmd === "docker" && args[0] === "version"
              ? "27.0.0\n"
              : cmd === "gh" && args[0] === "label"
                ? "[]"
                : "",
        stderr: "",
      };
    },
    // A GitHub that accepts a JWT only when its App's key signed it (the signature is not checked: the
    // JWT's `iss` is matched to the App id the key was registered for).
    fetch: (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const auth = String((init.headers as Record<string, string>).Authorization);
      const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      if (path === "/app") {
        const iss = JSON.parse(Buffer.from(auth.split(".")[1]!, "base64url").toString()).iss as string;
        return w.github.appKeys.has(iss) ? reply(200, {}) : reply(401, { message: "bad credentials" });
      }
      if (path.endsWith("/access_tokens"))
        return reply(201, { token: "ghs_installation", permissions: w.github.permissions });
      if (path === "/installation/repositories")
        return reply(200, { repositories: w.github.repos.map((full_name) => ({ full_name })) });
      return reply(404, { message: "not found" });
    }) as unknown as typeof fetch,
    out: (t) => w.out.push(t),
    err: (t) => w.err.push(t),
    secret: async () => w.secretAnswer.value,
    stdin: async () => "from-stdin\n",
    env: {},
  };
  return w;
}

let w: World;
beforeEach(() => {
  w = world();
});
const text = (a: Array<string>) => a.join("");

describe("argument parsing", () => {
  test("accepts each command", () => {
    expect(parseArgs(["doctor"])).toEqual({ cmd: "doctor" });
    expect(parseArgs(["env", "--claude-token-file", "t"])).toEqual({ cmd: "env", tokenFile: "t", tokenStdin: false });
    expect(parseArgs(["github-app", "--key=k", "--app-id", "1", "--installation-id", "2", "--move"])).toEqual({
      cmd: "github-app",
      key: "k",
      appId: "1",
      installationId: 2,
      move: true,
    });
  });
  test("rejects a missing key, one id without the other, and unknown arguments", () => {
    expect(() => parseArgs(["github-app"])).toThrow(UsageError);
    expect(() => parseArgs(["github-app", "--key", "k", "--app-id", "1"])).toThrow(/together/);
    expect(() => parseArgs(["doctor", "--now"])).toThrow(/unrecognized/);
    expect(() => parseArgs(["env", "--claude-token-file", "a", "--claude-token-stdin"])).toThrow(/not both/);
    expect(() => parseArgs(["nope"])).toThrow(/invalid choice/);
  });
});

describe("pure helpers", () => {
  test("missingPermissions names what is absent or too low", () => {
    expect(missingPermissions(GRANTED)).toEqual([]);
    expect(missingPermissions({ checks: "read", contents: "write", issues: "write", pull_requests: "write" })).toEqual([
      "actions: read",
    ]);
    expect(missingPermissions({ ...GRANTED, issues: "read" })).toEqual(["issues: write"]);
  });
  test("upsertEnv replaces one key, keeps the other lines and ends with a newline", () => {
    expect(upsertEnv("# c\nA=1\nB=2\n", "A", "9")).toBe("# c\nA=9\nB=2\n");
    expect(upsertEnv("A=1", "B", "2")).toBe("A=1\nB=2\n");
    expect(upsertEnv("", "A", "1")).toBe("A=1\n");
    expect(parseEnvFile("# c\nA=1\nB = 2\nC=3\n")).toEqual(
      new Map([
        ["A", "1"],
        ["C", "3"],
      ]),
    );
  });
  test("requiredImages: the runner image and the ones the sandbox config names", () => {
    const images = requiredImages(w.host);
    expect(images).toContain(w.host.cfgs()[0]!.runner(w.host.cfgs()[0]!.defaultRunner).image);
    expect(images).toEqual(expect.arrayContaining(["exec:1", "egress:1"]));
  });
});

describe("env", () => {
  test("writes the token with mode 600 and keeps other keys", async () => {
    writeFileSync(join(w.root, "deploy", ".env"), "FACTORY_SUBNET=10.1.0.0/24\n");
    w.secretAnswer.value = "sk-secret";
    expect(await main(["env"], w.host)).toBe(0);
    const file = join(w.root, "deploy", ".env");
    expect(readFileSync(file, "utf8")).toBe("FACTORY_SUBNET=10.1.0.0/24\nCLAUDE_CODE_OAUTH_TOKEN=sk-secret\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(text(w.out)).not.toContain("sk-secret");
  });
  test("reads the token from a file or stdin; refuses an empty one", async () => {
    const f = join(w.root, "token");
    writeFileSync(f, "tok-file\n");
    expect(await main(["env", "--claude-token-file", f], w.host)).toBe(0);
    expect(readFileSync(join(w.root, "deploy", ".env"), "utf8")).toContain("CLAUDE_CODE_OAUTH_TOKEN=tok-file\n");
    expect(await main(["env", "--claude-token-stdin"], w.host)).toBe(0);
    expect(readFileSync(join(w.root, "deploy", ".env"), "utf8")).toContain("CLAUDE_CODE_OAUTH_TOKEN=from-stdin\n");
    w.secretAnswer.value = "";
    writeFileSync(join(w.root, "deploy", ".env"), "");
    expect(await main(["env"], w.host)).toBe(1);
  });
  test("keeps an existing token unless told to replace it", async () => {
    writeFileSync(join(w.root, "deploy", ".env"), "CLAUDE_CODE_OAUTH_TOKEN=old\n");
    w.secretAnswer.value = "new";
    expect(await main(["env"], w.host)).toBe(0);
    expect(readFileSync(join(w.root, "deploy", ".env"), "utf8")).toBe("CLAUDE_CODE_OAUTH_TOKEN=old\n");
  });
});

describe("github-app", () => {
  const keyFile = () => {
    const f = join(w.root, "downloaded.pem");
    writeFileSync(f, KEY);
    return f;
  };

  test("stores explicit ids and the key, sets FACTORY_GITHUB_APP_DIR and verifies the App", async () => {
    w.github.appKeys.set("42", KEY);
    expect(await main(["github-app", "--key", keyFile(), "--app-id", "42", "--installation-id", "7"], w.host)).toBe(0);
    const dir = join(w.root, "deploy", "github-app");
    expect(readFileSync(join(dir, "app-id"), "utf8")).toBe("42\n");
    expect(readFileSync(join(dir, "installation-id"), "utf8")).toBe("7\n");
    expect(readFileSync(join(dir, "private-key.pem"), "utf8")).toBe(KEY);
    expect(statSync(join(dir, "private-key.pem")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(parseEnvFile(readFileSync(join(w.root, "deploy", ".env"), "utf8")).get("FACTORY_GITHUB_APP_DIR")).toBe(dir);
    expect(text(w.out)).toContain("✓ GitHub App permissions");
    expect(text(w.out)).not.toContain("BEGIN");
    expect(existsSync(join(w.root, "downloaded.pem"))).toBe(true);
  });

  test("--move removes the downloaded key", async () => {
    expect(
      await main(["github-app", "--key", keyFile(), "--app-id", "42", "--installation-id", "7", "--move"], w.host),
    ).toBe(0);
    expect(existsSync(join(w.root, "downloaded.pem"))).toBe(false);
    expect(existsSync(join(w.root, "deploy", "github-app", "private-key.pem"))).toBe(true);
  });

  test("finds the App and installation from the key", async () => {
    w.github.appKeys.set("200", KEY);
    w.exec.set("gh api /orgs/", { code: 0, stdout: '{"id":11,"app_id":100}\n{"id":22,"app_id":200}\n', stderr: "" });
    expect(await main(["github-app", "--key", keyFile()], w.host)).toBe(0);
    const dir = join(w.root, "deploy", "github-app");
    expect(readFileSync(join(dir, "app-id"), "utf8")).toBe("200\n");
    expect(readFileSync(join(dir, "installation-id"), "utf8")).toBe("22\n");
  });

  test("reports a key that matches no installed App and writes nothing", async () => {
    w.exec.set("gh api /orgs/", { code: 0, stdout: '{"id":22,"app_id":200}\n', stderr: "" });
    expect(await main(["github-app", "--key", keyFile()], w.host)).toBe(1);
    expect(text(w.err)).toContain("matches none");
    expect(existsSync(join(w.root, "deploy", "github-app"))).toBe(false);
  });

  test("reports a network failure instead of claiming the key matches no App", async () => {
    w.exec.set("gh api /orgs/", { code: 0, stdout: '{"id":22,"app_id":200}\n', stderr: "" });
    w.host.fetch = async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "EAI_AGAIN" } });
    };
    expect(await main(["github-app", "--key", keyFile()], w.host)).toBe(1);
    expect(text(w.err)).toContain("cannot check the key against GitHub");
    expect(text(w.err)).toContain("EAI_AGAIN");
  });

  test("refuses a file that is not a private key", async () => {
    const f = join(w.root, "junk.pem");
    writeFileSync(f, "not a key");
    expect(await main(["github-app", "--key", f, "--app-id", "1", "--installation-id", "2"], w.host)).toBe(1);
    expect(text(w.err)).toContain("not an RSA private key");
  });

  test("fails when the App lacks a permission", async () => {
    w.github.appKeys.set("42", KEY);
    delete w.github.permissions.actions;
    expect(await main(["github-app", "--key", keyFile(), "--app-id", "42", "--installation-id", "7"], w.host)).toBe(1);
    expect(text(w.out)).toContain("missing actions: read");
  });
});

describe("github-app create", () => {
  const PUBLIC = "https://factory.example.test";
  const CONVERSION = {
    id: 314,
    slug: "my-factory",
    html_url: "https://github.example/apps/my-factory",
    client_id: "Iv1.clientid",
    client_secret: "cs_very_secret",
    webhook_secret: null,
    pem: KEY,
  };
  let gh: HttpFake;
  /** The manifests GitHub received, and the owner each was posted for. */
  let posted: Array<{ owner: string | null; manifest: Json }>;
  type Json = Record<string, any>;

  beforeEach(async () => {
    posted = [];
    // GitHub's side of the manifest flow: the "new App" form and the code conversion.
    gh = await new HttpFake()
      .on("GET", /^\/users\/[^/]+$/, (_r, res) => json(res, 200, { type: "Organization" }))
      .on("POST", /\/settings\/apps\/new$/, (r, res) => {
        const manifest = JSON.parse(new URLSearchParams(r.body.toString()).get("manifest")!) as Json;
        posted.push({ owner: /^\/organizations\/([^/]+)\//.exec(r.path)?.[1] ?? null, manifest });
        res.writeHead(302, { Location: `${manifest.redirect_url}?code=c0de&state=${r.query.get("state")}` }).end();
      })
      .on("POST", /^\/app-manifests\/c0de\/conversions$/, (_r, res) => json(res, 201, CONVERSION))
      .start();
    w.host.fetch = globalThis.fetch;
    w.host.env = { FACTORY_GITHUB_WEB_URL: gh.url, FACTORY_GITHUB_API_URL: gh.url };
    writeFileSync(join(w.root, "deploy", ".env"), `FACTORY_PUBLIC_URL=${PUBLIC}\n`);
  });
  afterEach(() => gh.stop());

  /** Start the command; resolve with its exit promise and the local page's address once it listens. */
  async function start(...args: Array<string>): Promise<{ exit: Promise<number>; page: string }> {
    const exit = main(["github-app", "create", ...args], w.host);
    for (let i = 0; i < 200; i++) {
      const m = /http:\/\/127\.0\.0\.1:\d+\//.exec(text(w.out));
      if (m) return { exit, page: m[0] };
      if (
        await Promise.race([
          exit.then(() => true),
          new Promise((r) => {
            setTimeout(() => r(false), 10);
          }),
        ])
      )
        break;
    }
    throw new Error(`the command did not serve its page: ${text(w.out)}${text(w.err)}`);
  }

  /** What a browser does: open the page, then submit its one form to GitHub, following redirects. */
  async function clickCreate(page: string): Promise<Response> {
    const html = await (await fetch(page)).text();
    const action = /<form[^>]*action="([^"]+)"/.exec(html)![1]!.replaceAll("&amp;", "&");
    const manifest = /name="manifest" value="([^"]*)"/
      .exec(html)![1]!
      .replaceAll("&quot;", '"')
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
    return fetch(action, { method: "POST", body: new URLSearchParams({ manifest }) });
  }

  test("writes the App id, private key, client id and client secret into the App settings directory", async () => {
    const { exit, page } = await start();
    expect((await clickCreate(page)).status).toBe(200);
    expect(await exit).toBe(0);
    const dir = join(w.root, "deploy", "github-app");
    expect(readFileSync(join(dir, "app-id"), "utf8")).toBe("314\n");
    expect(readFileSync(join(dir, "private-key.pem"), "utf8")).toBe(KEY);
    expect(readFileSync(join(dir, "client-id"), "utf8")).toBe("Iv1.clientid\n");
    expect(readFileSync(join(dir, "client-secret"), "utf8")).toBe("cs_very_secret\n");
    expect(parseEnvFile(readFileSync(join(w.root, "deploy", ".env"), "utf8")).get("FACTORY_GITHUB_APP_DIR")).toBe(dir);
  });

  test("uses the App directory deploy/.env names, and refuses to replace an App there", async () => {
    const custom = join(w.root, "elsewhere", "app");
    writeFileSync(join(w.root, "deploy", ".env"), `FACTORY_PUBLIC_URL=${PUBLIC}\nFACTORY_GITHUB_APP_DIR=${custom}\n`);
    const { exit, page } = await start();
    await clickCreate(page);
    expect(await exit).toBe(0);
    expect(readFileSync(join(custom, "client-id"), "utf8")).toBe("Iv1.clientid\n");
    expect(existsSync(join(w.root, "deploy", "github-app"))).toBe(false);
    expect(parseEnvFile(readFileSync(join(w.root, "deploy", ".env"), "utf8")).get("FACTORY_GITHUB_APP_DIR")).toBe(
      custom,
    );
    expect(await main(["github-app", "create"], w.host)).toBe(1);
    expect(text(w.err)).toContain("--force");
  });

  test.each([
    ["id", { id: "314" }],
    ["pem", { pem: "" }],
    ["client_id", { client_id: "" }],
    ["client_secret", { client_secret: undefined }],
    ["slug", { slug: "" }],
    ["html_url", { html_url: 7 }],
  ])("when GitHub's answer has no valid %s, writes nothing and exits 1", async (field, change) => {
    gh.on("POST", /^\/app-manifests\/c0de\/conversions$/, (_r, res) => json(res, 201, { ...CONVERSION, ...change }));
    const { exit, page } = await start();
    expect((await clickCreate(page)).status).toBe(502);
    expect(await exit).toBe(1);
    expect(text(w.err)).toContain(field);
    expect(existsSync(join(w.root, "deploy", "github-app"))).toBe(false);
  });

  test("refuses a redirect without a code before asking GitHub, and keeps waiting", async () => {
    const { exit, page } = await start();
    const state = /state=([0-9a-f]+)/.exec(await (await fetch(page)).text())![1]!;
    expect((await fetch(`${page}created?code=&state=${state}`)).status).toBe(400);
    expect(gh.seen.some((r) => r.path.startsWith("/app-manifests/"))).toBe(false);
    expect((await clickCreate(page)).status).toBe(200);
    expect(await exit).toBe(0);
  });

  test("asks GitHub, on the target repo's organization, for an App with the factory's permissions, the dashboard callback and no webhook", async () => {
    const { exit, page } = await start("--name", "Acme factory");
    await clickCreate(page);
    expect(await exit).toBe(0);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.owner).toBe(w.host.cfgs()[0]!.targetRepo.split("/")[0]);
    const m = posted[0]!.manifest;
    expect(m.name).toBe("Acme factory");
    expect(m.default_permissions).toEqual({
      actions: "read",
      contents: "write",
      issues: "write",
      pull_requests: "write",
    });
    expect(m.callback_urls).toEqual([`${PUBLIC}/auth/callback`]);
    expect(m.hook_attributes).toEqual({ url: PUBLIC, active: false });
    expect(m.default_events).toEqual([]);
    expect(m.public).toBe(false);
  });

  test("creates the App on the personal account when the target repo's owner is a user", async () => {
    gh.on("GET", /^\/users\/[^/]+$/, (_r, res) => json(res, 200, { type: "User" }));
    const { exit, page } = await start();
    await clickCreate(page);
    expect(await exit).toBe(0);
    expect(gh.seen.filter((r) => r.method === "POST" && r.path.endsWith("/apps/new")).map((r) => r.path)).toEqual([
      "/settings/apps/new",
    ]);
  });

  test("refuses a redirect whose state is not the one it sent, and keeps waiting for the real one", async () => {
    const { exit, page } = await start();
    const forged = await fetch(`${page}created?code=c0de&state=${"0".repeat(64)}`);
    expect(forged.status).toBe(400);
    expect(gh.seen.some((r) => r.path.startsWith("/app-manifests/"))).toBe(false);
    expect(existsSync(join(w.root, "deploy", "github-app"))).toBe(false);
    expect((await clickCreate(page)).status).toBe(200);
    expect(await exit).toBe(0);
  });

  test("keeps an existing App's files unless --force is given; --force replaces them and drops the old installation id", async () => {
    const dir = join(w.root, "deploy", "github-app");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "app-id"), "1\n");
    writeFileSync(join(dir, "installation-id"), "9\n");
    expect(await main(["github-app", "create"], w.host)).toBe(1);
    expect(text(w.err)).toContain("--force");
    expect(text(w.out)).not.toMatch(/http:\/\/127\.0\.0\.1/);
    expect(readFileSync(join(dir, "app-id"), "utf8")).toBe("1\n");

    const { exit, page } = await start("--force");
    await clickCreate(page);
    expect(await exit).toBe(0);
    expect(readFileSync(join(dir, "app-id"), "utf8")).toBe("314\n");
    expect(existsSync(join(dir, "installation-id"))).toBe(false);
  });

  test("with --force, a failed write leaves the old App's files as they were", async () => {
    const dir = join(w.root, "deploy", "github-app");
    mkdirSync(dir, { recursive: true });
    for (const [f, v] of [
      ["app-id", "1\n"],
      ["installation-id", "9\n"],
      ["private-key.pem", "old key"],
      ["client-id", "old id\n"],
      ["client-secret", "old secret\n"],
    ])
      writeFileSync(join(dir, f!), v!);
    // The new client secret is staged at .client-secret.new before anything is replaced; a directory there makes that write fail.
    mkdirSync(join(dir, ".client-secret.new"));
    const { exit, page } = await start("--force");
    expect((await clickCreate(page)).status).toBe(502);
    expect(await exit).toBe(1);
    expect(readFileSync(join(dir, "app-id"), "utf8")).toBe("1\n");
    expect(readFileSync(join(dir, "installation-id"), "utf8")).toBe("9\n");
    expect(readFileSync(join(dir, "private-key.pem"), "utf8")).toBe("old key");
    expect(readFileSync(join(dir, "client-id"), "utf8")).toBe("old id\n");
    expect(readFileSync(join(dir, "client-secret"), "utf8")).toBe("old secret\n");
    expect(existsSync(join(dir, ".app-id.new"))).toBe(false);
    expect(existsSync(join(dir, ".private-key.pem.new"))).toBe(false);
  });

  test("refuses an App directory that is a symbolic link, even with --force", async () => {
    const target = join(w.root, "real-app-dir");
    mkdirSync(target);
    symlinkSync(target, join(w.root, "deploy", "github-app"));
    expect(await main(["github-app", "create", "--force"], w.host)).toBe(1);
    expect(text(w.err)).toContain("symbolic link");
    expect(text(w.out)).not.toMatch(/127\.0\.0\.1/);
  });

  test("refuses to replace App files that appeared while the page was open", async () => {
    const { exit, page } = await start();
    const dir = join(w.root, "deploy", "github-app");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "app-id"), "1\n");
    expect((await clickCreate(page)).status).toBe(502);
    expect(await exit).toBe(1);
    expect(text(w.err)).toContain("--force");
    expect(readFileSync(join(dir, "app-id"), "utf8")).toBe("1\n");
    expect(existsSync(join(dir, "client-secret"))).toBe(false);
  });

  test("listens on 127.0.0.1 only", async () => {
    const { exit, page } = await start();
    // Linux routes all of 127.0.0.0/8 to the loopback device: a server bound to every address answers on
    // 127.0.0.2 too, one bound to 127.0.0.1 does not.
    const elsewhere = page.replace("127.0.0.1", "127.0.0.2");
    await expect(fetch(elsewhere)).rejects.toMatchObject({ cause: { code: "ECONNREFUSED" } });
    await clickCreate(page);
    expect(await exit).toBe(0);
  });

  test("answers only requests addressed to 127.0.0.1, so a rebound DNS name cannot read the page's state or finish the flow", async () => {
    const { exit, page } = await start();
    const port = Number(new URL(page).port);
    const state = /state=([0-9a-f]+)/.exec(await (await fetch(page)).text())![1]!;
    for (const path of ["/", `/created?state=${state}&code=c0de`, "/elsewhere"]) {
      const body = await new Promise<{ status: number; text: string }>((done, fail) => {
        const req = httpRequest({ host: "127.0.0.1", port, path, headers: { Host: `evil.example:${port}` } }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => done({ status: res.statusCode!, text }));
        });
        req.on("error", fail);
        req.end();
      });
      expect(body.status, path).toBe(421);
      expect(body.text, path).toBe(`open ${page}\n`);
      expect(body.text, path).not.toContain("state=");
    }
    expect(gh.seen.some((r) => r.path.startsWith("/app-manifests/"))).toBe(false);
    await clickCreate(page);
    expect(await exit).toBe(0);
  });

  test("answers any other path with 404 and keeps waiting", async () => {
    const { exit, page } = await start();
    expect((await fetch(`${page}elsewhere`)).status).toBe(404);
    await clickCreate(page);
    expect(await exit).toBe(0);
  });

  test("a second redirect while the code is being exchanged gets 409, and the code is exchanged once", async () => {
    gh.on("POST", /^\/app-manifests\/c0de\/conversions$/, async (_r, res) => {
      await new Promise((r) => {
        setTimeout(r, 300);
      });
      json(res, 201, CONVERSION);
    });
    const { exit, page } = await start();
    const state = /state=([0-9a-f]+)/.exec(await (await fetch(page)).text())![1]!;
    const first = fetch(`${page}created?code=c0de&state=${state}`);
    await new Promise((r) => {
      setTimeout(r, 100);
    });
    const second = await fetch(`${page}created?code=c0de&state=${state}`);
    expect(second.status).toBe(409);
    expect((await first).status).toBe(200);
    expect(await exit).toBe(0);
    expect(gh.seen.filter((r) => r.path.startsWith("/app-manifests/"))).toHaveLength(1);
  });

  test("serves the form page as UTF-8 HTML", async () => {
    const { exit, page } = await start();
    expect((await fetch(page)).headers.get("content-type")).toBe("text/html; charset=utf-8");
    await clickCreate(page);
    expect(await exit).toBe(0);
  });

  test("stops serving after one success", async () => {
    const { exit, page } = await start();
    await clickCreate(page);
    expect(await exit).toBe(0);
    await expect(fetch(page)).rejects.toThrow();
    await expect(fetch(`${page}created?code=c0de&state=x`)).rejects.toThrow();
  });

  test("only the owner can read the App's files", async () => {
    const dir = join(w.root, "deploy", "github-app");
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const { exit, page } = await start();
    await clickCreate(page);
    expect(await exit).toBe(0);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const f of ["app-id", "private-key.pem", "client-id", "client-secret"])
      expect([f, statSync(join(dir, f)).mode & 0o777]).toEqual([f, 0o600]);
  });

  test("links the App's installation page and prints no secret", async () => {
    const { exit, page } = await start();
    const state = /state=([0-9a-f]+)/.exec(await (await fetch(page)).text())![1]!;
    const done = await (await clickCreate(page)).text();
    expect(await exit).toBe(0);
    const install = `${CONVERSION.html_url}/installations/new`;
    expect(done).toContain(`href="${install}"`);
    const printed = text(w.out) + text(w.err);
    expect(printed).toContain(install);
    for (const secret of [CONVERSION.client_secret, "PRIVATE KEY", "c0de", state])
      expect(printed).not.toContain(secret);
  });

  test("when GitHub refuses the code, writes nothing, says why and exits 1", async () => {
    gh.on("POST", /^\/app-manifests\/c0de\/conversions$/, (_r, res) => json(res, 404, { message: "Not Found" }));
    const { exit, page } = await start();
    expect((await clickCreate(page)).status).toBe(502);
    expect(await exit).toBe(1);
    expect(text(w.err)).toContain("404 Not Found");
    expect(existsSync(join(w.root, "deploy", "github-app"))).toBe(false);
    await expect(fetch(page)).rejects.toThrow();
  });

  test.each(["localhost:8780", "ftp://factory.example.test", "http://factory.example.test"])(
    "refuses the public URL %s: the session cookie needs https (or http on loopback)",
    async (bad) => {
      expect(await main(["github-app", "create", "--public-url", bad], w.host)).toBe(1);
      expect(text(w.err)).toContain("https");
      expect(text(w.out)).not.toMatch(/127\.0\.0\.1/);
    },
  );

  test("accepts http on loopback as the public URL, for local use", async () => {
    const { exit, page } = await start("--public-url", "http://localhost:8780");
    await clickCreate(page);
    expect(await exit).toBe(0);
    expect(posted[0]!.manifest.callback_urls).toEqual(["http://localhost:8780/auth/callback"]);
  });

  test("without a public URL, says how to give one and serves nothing", async () => {
    writeFileSync(join(w.root, "deploy", ".env"), "");
    expect(await main(["github-app", "create"], w.host)).toBe(1);
    expect(text(w.err)).toContain("--public-url");
    expect(text(w.out)).not.toMatch(/127\.0\.0\.1/);
  });
});

describe("doctor", () => {
  function ready(): void {
    w.github.appKeys.set("42", KEY);
    const dir = join(w.root, "deploy", "github-app");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "app-id"), "42\n");
    writeFileSync(join(dir, "installation-id"), "7\n");
    writeFileSync(join(dir, "private-key.pem"), KEY);
    writeFileSync(join(w.root, "deploy", ".env"), `CLAUDE_CODE_OAUTH_TOKEN=t\nFACTORY_GITHUB_APP_DIR=${dir}\n`);
    const labels = JSON.stringify(
      w.host
        .cfgs()[0]!
        .issueTriggers()
        .flatMap((t) => t.filter.labels as Array<string>)
        .map((name: string) => ({ name })),
    );
    w.exec.set("gh label list", { code: 0, stdout: labels, stderr: "" });
  }

  /** Every dashboard setting present (the session secret check runs in Docker; the fake exec succeeds). */
  function dashboardReady(): void {
    const dir = join(w.root, "deploy", "github-app");
    writeFileSync(join(dir, "client-id"), "Iv1.x\n");
    writeFileSync(join(dir, "client-secret"), "cs\n");
    writeFileSync(
      join(w.root, "deploy", ".env"),
      `FACTORY_PUBLIC_URL=https://factory.example.test\nFACTORY_DASHBOARD_LOGIN=octocat\n`,
      { flag: "a" },
    );
  }

  test("passes on a prepared machine and prints the start command", async () => {
    ready();
    dashboardReady();
    expect(await main(["doctor"], w.host)).toBe(0);
    expect(text(w.out)).toContain("docker compose -f deploy/docker-compose.yml up -d --build --wait");
    expect(text(w.out)).not.toContain("✗");
  });

  test("on a bare machine, fails and names the first thing to do", async () => {
    expect(await main(["doctor"], w.host)).toBe(1);
    const out = text(w.out);
    expect(out).toContain("✗ Claude token in deploy/.env");
    expect(out).toContain("✗ GitHub App files");
    expect(out).toMatch(/to fix\. Next: Claude token in deploy\/\.env → /);
  });

  test("flags a missing Actions permission, an unreachable repo and missing images", async () => {
    ready();
    delete w.github.permissions.actions;
    w.github.repos = ["elsewhere/other"];
    w.exec.set("docker image inspect", { code: 1, stdout: "", stderr: "no such image" });
    expect(await main(["doctor"], w.host)).toBe(1);
    const out = text(w.out);
    expect(out).toContain("missing actions: read");
    expect(out).toContain(`✗ GitHub App reaches ${w.host.cfgs()[0]!.targetRepo}`);
    expect(out).toContain("not pulled");
  });

  test("reports each missing dashboard setting with its next step, without failing the factory's checks", async () => {
    ready();
    w.exec.set("docker volume inspect factory_secrets", { code: 1, stdout: "", stderr: "no such volume" });
    expect(await main(["doctor"], w.host)).toBe(0);
    const lines = text(w.out).split("\n");
    const line = (name: string) => lines.find((l) => l.startsWith(`✗ ${name}`)) ?? `no ✗ line for ${name}`;
    expect(line("Dashboard client id")).toContain("scripts/setup.sh github-app create");
    expect(line("Dashboard client secret")).toContain("client-secret");
    expect(line("Dashboard public URL")).toContain("FACTORY_PUBLIC_URL=");
    expect(line("Dashboard session secret")).toContain(
      "docker compose -f deploy/docker-compose.yml up -d --build --wait",
    );
    expect(line("Dashboard allowed login")).toContain("FACTORY_DASHBOARD_LOGIN=");
  });

  test("after github-app create, the App files' next step is to install the App and record the installation", async () => {
    ready();
    const dir = join(w.root, "deploy", "github-app");
    unlinkSync(join(dir, "installation-id"));
    expect(await main(["doctor"], w.host)).toBe(1);
    expect(text(w.out)).toContain(
      `Next: GitHub App files → install the App on ${w.host.cfgs()[0]!.targetRepo}, then scripts/setup.sh github-app --key ${join(dir, "private-key.pem")}`,
    );
  });

  test.each(["localhost:8780", "http://factory.example.test"])(
    "flags the public URL %s, which is not https",
    async (bad) => {
      ready();
      writeFileSync(join(w.root, "deploy", ".env"), `FACTORY_PUBLIC_URL=${bad}\n`, { flag: "a" });
      await main(["doctor"], w.host);
      expect(text(w.out)).toMatch(/✗ Dashboard public URL — .*https/);
    },
  );

  test("without FACTORY_GITHUB_APP_DIR, the next step offers github-app create", async () => {
    writeFileSync(join(w.root, "deploy", ".env"), "CLAUDE_CODE_OAUTH_TOKEN=t\n");
    expect(await main(["doctor"], w.host)).toBe(1);
    expect(text(w.out)).toMatch(
      /Next: FACTORY_GITHUB_APP_DIR in deploy\/\.env → .*scripts\/setup\.sh github-app create/,
    );
  });

  test("reports an unreadable client file with its path instead of failing", async () => {
    ready();
    const path = join(w.root, "deploy", "github-app", "client-id");
    mkdirSync(path);
    await main(["doctor"], w.host);
    expect(text(w.out)).toContain(`✗ Dashboard client id — unreadable: ${path}`);
  });

  test("tells a missing session secret from a Docker failure", async () => {
    ready();
    w.exec.set("docker run --rm --network none -v factory_secrets", { code: 1, stdout: "", stderr: "" });
    await main(["doctor"], w.host);
    expect(text(w.out)).toContain("✗ Dashboard session secret — missing or shorter than 32 characters");
    w.out.length = 0;
    w.exec.set("docker run --rm --network none -v factory_secrets", {
      code: 125,
      stdout: "",
      stderr: "Unable to find image 'factory:local' locally\n",
    });
    await main(["doctor"], w.host);
    expect(text(w.out)).toContain(
      "✗ Dashboard session secret — cannot tell: Unable to find image 'factory:local' locally",
    );
  });

  test("flags ANTHROPIC_API_KEY", async () => {
    ready();
    w.host.env = { ANTHROPIC_API_KEY: "x" };
    expect(await main(["doctor"], w.host)).toBe(1);
    expect(text(w.out)).toContain("✗ ANTHROPIC_API_KEY not set");
  });
});

describe("prepare", () => {
  test("creates each routing label and pulls only the missing images", async () => {
    w.exec.set("docker image inspect exec:1", { code: 1, stdout: "", stderr: "" });
    w.exec.set("docker image inspect egress:1", { code: 1, stdout: "", stderr: "" });
    expect(await main(["prepare"], w.host)).toBe(0);
    const label = w.host.cfgs()[0]!.issueTriggers()[0]!.filter.labels[0];
    expect(w.calls).toContain(
      `gh label create ${label} -R ${w.host.cfgs()[0]!.targetRepo} --description Factory picks this up --force`,
    );
    expect(w.calls).toContain("docker pull exec:1");
    expect(w.calls).toContain("docker pull egress:1");
    expect(w.calls.filter((c) => c.startsWith("docker pull")).length).toBe(2);
  });
  test("exits 1 when a step fails", async () => {
    w.exec.set("gh label create", { code: 1, stdout: "", stderr: "HTTP 403" });
    expect(await main(["prepare"], w.host)).toBe(1);
    expect(text(w.out)).toContain("✗ label");
  });
});

describe("main", () => {
  test("a bad command line prints the usage and exits 2", async () => {
    expect(await main(["bogus"], w.host)).toBe(2);
    expect(text(w.err)).toContain("usage: setup");
  });
});
