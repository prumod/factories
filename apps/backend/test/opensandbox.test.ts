/** The OpenSandbox client (src/opensandbox.ts) against a local fake of the lifecycle and execd APIs. */
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { load } from "../src/config.js";
import type { CreateSandbox } from "../src/ctx.js";
import {
  OpenSandbox,
  SANDBOX_HOME,
  SANDBOX_PATH,
  SandboxError,
  SandboxTransportError,
  SandboxUnreachableError,
  sandboxSpec,
  TOOLS_DIR,
} from "../src/opensandbox.js";
import { HttpFake, json } from "./httpfake.js";
import { ENGINE_DEF } from "./engine-definition.js";

const KEY = "os-key-1";
const PROXY = "/proxy/sb-1/44772";

function opts(over: Partial<CreateSandbox> = {}): CreateSandbox {
  return {
    image: "img:1",
    env: { A: "1" },
    metadata: { factory: "1", "factory-run": "r" },
    egressAllow: ["github.com", "registry.example"],
    cpu: "2",
    memory: "4Gi",
    timeoutS: 30.7,
    uid: 1000,
    gid: 1001,
    home: SANDBOX_HOME,
    ...over,
  };
}

let fake: HttpFake;
let client: OpenSandbox;
const slept: Array<number> = [];

function sse(events: Array<Record<string, unknown> | string>): string {
  return events.map((e) => (typeof e === "string" ? e : `data: ${JSON.stringify(e)}`)).join("\n\n") + "\n";
}

beforeEach(async () => {
  slept.length = 0;
  fake = await new HttpFake().start();
  // The endpoint names a host only the server knows; the client must keep its own base URL.
  fake.on("GET", /^\/v1\/sandboxes\/sb-1\/endpoints\/44772$/, (_r, res) =>
    json(res, 200, { endpoint: `opensandbox-internal:8090${PROXY}`, headers: { "X-Execd": "e" } }),
  );
  client = new OpenSandbox(fake.url + "/", KEY, { sleep: async (ms) => void slept.push(ms), readyTimeoutS: 5 });
});

afterEach(async () => {
  await fake.stop();
});

describe("the sandbox spec", () => {
  test("deny by default; egress is the runner's allowlist (core policy + runner hosts); the sandbox user owns its dirs", () => {
    const cfg = load(ENGINE_DEF);
    const spec = cfg.runner(cfg.defaultRunner);
    const body = sandboxSpec(opts({ egressAllow: spec.egress, image: spec.image, cpu: spec.cpu, memory: spec.memory }));
    expect(body.networkPolicy).toEqual({
      defaultAction: "deny",
      egress: spec.egress.map((h) => ({ action: "allow", target: h })),
    });
    for (const h of cfg.egressAllow) expect(spec.egress).toContain(h);
    for (const h of cfg.runners.get(cfg.defaultRunner)!.egress ?? []) expect(spec.egress).toContain(h);
    expect(new Set(spec.egress).size).toBe(spec.egress.length);
    expect(body.entrypoint).toEqual([
      "sh",
      "-c",
      `mkdir -p /workspace ${SANDBOX_HOME} && chown 1000:1001 /workspace ${SANDBOX_HOME} || true; exec tail -f /dev/null`,
    ]);
    expect(body.timeout).toBe(60); // at least a minute
    expect(body.env).toEqual({ PATH: SANDBOX_PATH, HOME: SANDBOX_HOME, A: "1" });
    expect(body).not.toHaveProperty("volumes");
    expect(JSON.stringify(body)).not.toMatch(/GITHUB|ANTHROPIC/);
  });

  test("the tools volume is mounted read-only", () => {
    expect(sandboxSpec(opts({ timeoutS: 900 }), "tools-pvc")).toMatchObject({
      timeout: 900,
      volumes: [
        {
          name: "factory-tools",
          mountPath: TOOLS_DIR,
          readOnly: true,
          pvc: { claimName: "tools-pvc", createIfNotExists: false },
        },
      ],
    });
  });

  test("restoreFrom emits snapshotId without image while keeping tools volume, egress, and create-time env", () => {
    // result verification
    const body = sandboxSpec(opts({ restoreFrom: "snap-42", timeoutS: 900 }), "tools-pvc");
    expect(body).not.toHaveProperty("image");
    expect(body.snapshotId).toBe("snap-42");
    expect(body.env).toEqual({ PATH: SANDBOX_PATH, HOME: SANDBOX_HOME, A: "1" });
    expect(body.networkPolicy).toEqual({
      defaultAction: "deny",
      egress: [
        { action: "allow", target: "github.com" },
        { action: "allow", target: "registry.example" },
      ],
    });
    expect(body.volumes).toEqual([
      {
        name: "factory-tools",
        mountPath: TOOLS_DIR,
        readOnly: true,
        pvc: { claimName: "tools-pvc", createIfNotExists: false },
      },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/CLAUDE_CODE_OAUTH_TOKEN|GITHUB|ANTHROPIC/);
  });
});

describe("lifecycle", () => {
  test("create posts the spec with the API key, waits for Running and for execd", async () => {
    let polls = 0;
    let pings = 0;
    fake.on("POST", /^\/v1\/sandboxes$/, (_r, res) => json(res, 202, { id: "sb-1" }));
    fake.on("GET", /^\/v1\/sandboxes\/sb-1$/, (_r, res) =>
      json(res, 200, { status: { state: ++polls < 3 ? "Pending" : "Running" } }),
    );
    fake.on("GET", new RegExp(`^${PROXY}/ping$`), (_r, res) => void res.writeHead(++pings < 2 ? 503 : 200).end());
    expect(await client.create(opts())).toBe("sb-1");
    const post = fake.seen.find((s) => s.method === "POST")!;
    expect(post.headers["open-sandbox-api-key"]).toBe(KEY);
    expect(JSON.parse(post.body.toString())).toEqual(sandboxSpec(opts()));
    expect(polls).toBe(3);
    expect(pings).toBe(2);
    expect(slept).toEqual([2000, 2000, 2000]);
    const ep = fake.seen.find((s) => s.path.includes("/endpoints/"))!;
    expect(ep.query.get("use_server_proxy")).toBe("true");
    expect(fake.seen.find((s) => s.path.endsWith("/ping"))!.headers["x-execd"]).toBe("e");
  });

  test("create fails on an HTTP error or a failed sandbox", async () => {
    fake.on("POST", /^\/v1\/sandboxes$/, (_r, res) => void res.writeHead(500).end("x".repeat(600)));
    await expect(client.create(opts())).rejects.toThrow(`create sandbox: HTTP 500: ${"x".repeat(500)}`);
    fake.on("POST", /^\/v1\/sandboxes$/, (_r, res) => json(res, 201, { id: "sb-1" }));
    fake.on("GET", /^\/v1\/sandboxes\/sb-1$/, (_r, res) =>
      json(res, 200, { status: { state: "Failed", reason: "ImagePull", message: "no such image" } }),
    );
    await expect(client.create(opts())).rejects.toThrow("sandbox sb-1 Failed: ImagePull no such image");
  });

  test("create waits past the request timeout while the server pulls the image; other requests do not", async () => {
    const slow = (ms: number) =>
      new Promise((r) => {
        setTimeout(r, ms);
      });
    fake.on("POST", /^\/v1\/sandboxes$/, async (_r, res) => (await slow(300), json(res, 202, { id: "sb-1" })));
    fake.on("GET", /^\/v1\/sandboxes\/sb-1$/, (_r, res) => json(res, 200, { status: { state: "Running" } }));
    fake.on("GET", new RegExp(`^${PROXY}/ping$`), (_r, res) => void res.writeHead(200).end());
    fake.on("GET", /^\/v1\/sandboxes$/, async (_r, res) => (await slow(300), json(res, 200, { items: [] })));
    const short = new OpenSandbox(fake.url, KEY, { sleep: async () => {}, readyTimeoutS: 5, requestTimeoutS: 0.1 });
    expect(await short.create(opts())).toBe("sb-1");
    await expect(short.list()).rejects.toThrow(/timeout|abort/i);
  });

  test("a sandbox that never runs times out", async () => {
    fake.on("GET", /^\/v1\/sandboxes\/sb-1$/, (_r, res) => json(res, 200, { status: { state: "Pending" } }));
    const quick = new OpenSandbox(fake.url, KEY, {
      sleep: () =>
        new Promise((r) => {
          setTimeout(r, 5);
        }),
      readyTimeoutS: 0.05,
    });
    await expect(quick.waitRunning("sb-1")).rejects.toThrow(/^sandbox sb-1 not running after 0.05s \(state Pending\)$/);
  });

  test("list follows pagination; delete tolerates 404 and errors", async () => {
    fake.on("GET", /^\/v1\/sandboxes$/, (r, res) =>
      json(
        res,
        200,
        r.query.get("page") === "1"
          ? { items: [{ id: "a" }], pagination: { hasNextPage: true } }
          : { items: [{ id: "b", metadata: { factory: "1" } }] },
      ),
    );
    expect(await client.list()).toEqual([{ id: "a" }, { id: "b", metadata: { factory: "1" } }]);
    expect(fake.seen.map((s) => s.query.get("pageSize"))).toEqual(["100", "100"]);
    fake.on(
      "DELETE",
      /^\/v1\/sandboxes\/.+$/,
      (r, res) => void res.writeHead(r.path.endsWith("gone") ? 404 : 500).end(),
    );
    await client.delete("gone");
    await client.delete("boom"); // logged, not thrown
    await new OpenSandbox("http://127.0.0.1:1", KEY).delete("x"); // connection refused: logged, not thrown
    fake.on("GET", /^\/v1\/sandboxes$/, (_r, res) => void res.writeHead(503).end());
    await expect(client.list()).rejects.toThrow("list sandboxes: HTTP 503");
  });

  test("snapshot posts to /sandboxes/:id/snapshots and waits until Ready; deleteSnapshot tolerates 404 and errors", async () => {
    // communication verification
    let polls = 0;
    fake.on("POST", /^\/v1\/sandboxes\/sb-1\/snapshots$/, (_r, res) => json(res, 202, { id: "snap-1" }));
    fake.on("GET", /^\/v1\/snapshots\/snap-1$/, (_r, res) =>
      json(res, 200, { status: { state: ++polls < 2 ? "Creating" : "Ready" } }),
    );
    expect(await client.snapshot("sb-1")).toBe("snap-1");
    expect(polls).toBe(2);
    expect(slept).toEqual([2000]);

    fake.on("POST", /^\/v1\/sandboxes\/sb-bad\/snapshots$/, (_r, res) => void res.writeHead(500).end("disk full"));
    await expect(client.snapshot("sb-bad")).rejects.toThrow("snapshot sandbox sb-bad: HTTP 500: disk full");

    fake.on("POST", /^\/v1\/sandboxes\/sb-fail\/snapshots$/, (_r, res) => json(res, 202, { id: "snap-fail" }));
    fake.on("GET", /^\/v1\/snapshots\/snap-fail$/, (_r, res) =>
      json(res, 200, { status: { state: "Failed", reason: "CommitError", message: "out of space" } }),
    );
    await expect(client.snapshot("sb-fail")).rejects.toThrow("snapshot snap-fail Failed: CommitError out of space");

    fake.on(
      "DELETE",
      /^\/v1\/snapshots\/.+$/,
      (r, res) => void res.writeHead(r.path.endsWith("gone") ? 404 : 500).end(),
    );
    await client.deleteSnapshot("gone");
    await client.deleteSnapshot("boom");
    await new OpenSandbox("http://127.0.0.1:1", KEY).deleteSnapshot("x");
  });
});

describe("snapshots", () => {
  const SNAP = "snap-1";

  test("snapshot posts to the sandbox and returns the id once the snapshot is Ready", async () => {
    // result verification
    let polls = 0;
    fake.on("POST", /^\/v1\/sandboxes\/sb-1\/snapshots$/, (_r, res) =>
      json(res, 202, { id: SNAP, sandboxId: "sb-1", status: { state: "Creating" } }),
    );
    fake.on("GET", /^\/v1\/snapshots\/snap-1$/, (_r, res) =>
      json(res, 200, { id: SNAP, status: { state: ++polls < 3 ? "Creating" : "Ready" } }),
    );
    expect(await client.snapshot("sb-1")).toBe(SNAP);
    const post = fake.seen.find((s) => s.method === "POST")!;
    expect(post.headers["open-sandbox-api-key"]).toBe(KEY);
    expect(JSON.parse(post.body.toString())).toEqual({});
    expect(polls).toBe(3);
    expect(slept).toEqual([2000, 2000]);
  });

  test("snapshot fails with the reason and message when the snapshot ends Failed", async () => {
    // result verification
    fake.on("POST", /^\/v1\/sandboxes\/sb-1\/snapshots$/, (_r, res) =>
      json(res, 202, { id: SNAP, sandboxId: "sb-1", status: { state: "Creating" } }),
    );
    fake.on("GET", /^\/v1\/snapshots\/snap-1$/, (_r, res) =>
      json(res, 200, {
        id: SNAP,
        status: { state: "Failed", reason: "snapshot_capture_failed", message: "disk full" },
      }),
    );
    await expect(client.snapshot("sb-1")).rejects.toThrow("snapshot snap-1 Failed: snapshot_capture_failed disk full");
  });

  test("snapshot names the sandbox in its HTTP error", async () => {
    // result verification
    fake.on("POST", /^\/v1\/sandboxes\/sb-1\/snapshots$/, (_r, res) => void res.writeHead(409).end("not running"));
    await expect(client.snapshot("sb-1")).rejects.toThrow("snapshot sandbox sb-1: HTTP 409: not running");
  });

  test("restore creates a sandbox from snapshotId with no image, keeping the volume, egress and create-time env", async () => {
    // result verification
    const restoring = new OpenSandbox(fake.url, KEY, {
      toolsVolume: "tools-pvc",
      sleep: async () => {},
      readyTimeoutS: 5,
    });
    fake.on("POST", /^\/v1\/sandboxes$/, (_r, res) => json(res, 202, { id: "sb-2" }));
    fake.on("GET", /^\/v1\/sandboxes\/sb-2$/, (_r, res) => json(res, 200, { status: { state: "Running" } }));
    fake.on("GET", /^\/v1\/sandboxes\/sb-2\/endpoints\/44772$/, (_r, res) =>
      json(res, 200, { endpoint: `opensandbox-internal:8090${PROXY}`, headers: {} }),
    );
    fake.on("GET", new RegExp(`^${PROXY}/ping$`), (_r, res) => void res.writeHead(200).end());
    expect(await restoring.restore(SNAP, opts())).toBe("sb-2");
    const post = fake.seen.find((s) => s.method === "POST" && s.path === "/v1/sandboxes")!;
    const body = JSON.parse(post.body.toString());
    expect(post.headers["open-sandbox-api-key"]).toBe(KEY);
    expect(body).not.toHaveProperty("image");
    expect(body.snapshotId).toBe(SNAP);
    expect(body.env).toEqual({ PATH: SANDBOX_PATH, HOME: SANDBOX_HOME, A: "1" });
    expect(body.networkPolicy).toEqual({
      defaultAction: "deny",
      egress: [
        { action: "allow", target: "github.com" },
        { action: "allow", target: "registry.example" },
      ],
    });
    expect(body.volumes).toEqual([
      {
        name: "factory-tools",
        mountPath: TOOLS_DIR,
        readOnly: true,
        pvc: { claimName: "tools-pvc", createIfNotExists: false },
      },
    ]);
  });

  test("restore fails with the HTTP status when the snapshot is gone", async () => {
    // result verification
    fake.on("POST", /^\/v1\/sandboxes$/, (_r, res) => void res.writeHead(404).end("snapshot not found"));
    await expect(client.restore(SNAP, opts())).rejects.toThrow("restore sandbox: HTTP 404: snapshot not found");
  });

  test("deleteSnapshot sends DELETE for the snapshot; 404 is fine and other failures are logged, not thrown", async () => {
    // communication verification
    fake.on(
      "DELETE",
      /^\/v1\/snapshots\/.+$/,
      (r, res) => void res.writeHead(r.path.endsWith("gone") ? 404 : r.path.endsWith("boom") ? 500 : 204).end(),
    );
    await client.deleteSnapshot(SNAP);
    const del = fake.seen.find((s) => s.method === "DELETE")!;
    expect(del.path).toBe("/v1/snapshots/snap-1");
    expect(del.headers["open-sandbox-api-key"]).toBe(KEY);
    await client.deleteSnapshot("gone");
    await client.deleteSnapshot("boom"); // logged, not thrown
    await new OpenSandbox("http://127.0.0.1:1", KEY).deleteSnapshot("x"); // connection refused: logged, not thrown
  });
});

describe("execd", () => {
  test("run streams stdout and stderr and takes the exit code from the error or completion event", async () => {
    const bodies: Array<any> = [];
    let n = 0;
    const streams = [
      sse([
        { type: "init" },
        { type: "stdout", text: "hel" },
        { type: "stdout", text: "lo\n" },
        "data: ping",
        "",
        { type: "stderr", text: "warn\n" },
        { type: "error", error: { ename: "CommandExecError", evalue: "3" } },
        { type: "execution_complete", exit_code: 0 },
      ]),
      sse([{ type: "stdout", text: "ok" }, { type: "execution_complete" }]),
      sse([{ type: "error", error: { exit_code: 7 } }]),
      sse([{ type: "error", error: { ename: "Timeout", evalue: "took too long" } }]),
      sse([{ type: "stdout", text: "x" }]),
    ];
    fake.on("POST", new RegExp(`^${PROXY}/command$`), (r, res) => {
      bodies.push({ ...JSON.parse(r.body.toString()), execd: r.headers["x-execd"] });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      // Split the stream at awkward places: a line arrives in pieces.
      const s = streams[n++]!;
      res.write(s.slice(0, 7));
      setTimeout(() => res.end(s.slice(7)), 5);
    });
    expect(await client.run("sb-1", "echo hi", { uid: 1000, gid: 1000, envs: { K: "v" }, timeoutS: 9 })).toEqual({
      exitCode: 3,
      stdout: "hello\n",
      stderr: "warn\n",
    });
    expect(bodies[0]).toEqual({
      command: "echo hi",
      cwd: "/workspace",
      background: false,
      timeout: 9000,
      uid: 1000,
      gid: 1000,
      envs: { K: "v" },
      execd: "e",
    });
    expect(await client.run("sb-1", "x", { uid: 1, gid: 1 })).toEqual({ exitCode: 0, stdout: "ok", stderr: "" });
    expect(bodies[1]).toMatchObject({ timeout: 600_000, envs: {} });
    expect((await client.run("sb-1", "x", { uid: 1, gid: 1 })).exitCode).toBe(7);
    expect(await client.run("sb-1", "x", { uid: 1, gid: 1 })).toEqual({
      exitCode: 127,
      stdout: "",
      stderr: "Timeout: took too long\n",
    });
    await expect(client.run("sb-1", "x", { uid: 1, gid: 1 })).rejects.toThrow(
      "command stream ended without completion event",
    );
  });

  test("run and the execd endpoint report HTTP errors", async () => {
    fake.on("POST", new RegExp(`^${PROXY}/command$`), (_r, res) => void res.writeHead(400).end("bad"));
    await expect(client.run("sb-1", "x", { uid: 1, gid: 1 })).rejects.toThrow("run command: HTTP 400: bad");
    fake.on("GET", /^\/v1\/sandboxes\/sb-1\/endpoints\/44772$/, (_r, res) => void res.writeHead(404).end("no sandbox"));
    await expect(client.run("sb-1", "x", { uid: 1, gid: 1 })).rejects.toThrow(
      "execd endpoint for sb-1: HTTP 404: no sandbox",
    );
  });

  test("a call that drops is a transport error: the stream ends without completion, or the connection resets", async () => {
    const command = new RegExp(`^${PROXY}/command$`);
    const outcomes: Array<unknown> = [];
    const call = async (): Promise<void> => {
      outcomes.push(await client.run("sb-1", "x", { uid: 1, gid: 1 }).catch((error: unknown) => error));
    };
    fake.on("POST", command, (_r, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(sse([{ type: "stdout", text: "x" }]));
    });
    await call();
    fake.on("POST", command, (_r, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(sse([{ type: "stdout", text: "x" }]));
      setTimeout(() => res.destroy(), 5);
    });
    await call();
    fake.on("POST", command, (_r, res) => void res.socket?.destroy());
    await call();

    expect(outcomes.map((outcome) => outcome instanceof SandboxTransportError)).toEqual([true, true, true]);
  });

  test("a command that was never sent is not a dropped call: an unreachable server fails the endpoint lookup", async () => {
    const outcome = await new OpenSandbox("http://127.0.0.1:1", KEY)
      .run("sb-1", "x", { uid: 1, gid: 1 })
      .catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).not.toBeInstanceOf(SandboxTransportError);
  });

  test("an HTTP error or a non-zero exit code is not a transport error", async () => {
    fake.on("POST", new RegExp(`^${PROXY}/command$`), (_r, res) => void res.writeHead(500).end("boom"));
    const outcome = await client.run("sb-1", "x", { uid: 1, gid: 1 }).catch((error: unknown) => error);
    fake.on("POST", new RegExp(`^${PROXY}/command$`), (_r, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(sse([{ type: "error", error: { exit_code: 3 } }]));
    });
    const exited = await client.run("sb-1", "x", { uid: 1, gid: 1 });

    expect(outcome).toBeInstanceOf(SandboxError);
    expect(outcome).not.toBeInstanceOf(SandboxTransportError);
    expect(exited.exitCode).toBe(3);
  });

  test("an endpoint lookup the server cannot answer is unreachable: the command was not sent", async () => {
    const outcomes: Array<unknown> = [];
    for (const status of [502, 503, 504]) {
      fake.on("GET", /^\/v1\/sandboxes\/sb-1\/endpoints\/44772$/, (_r, res) => void res.writeHead(status).end("down"));
      outcomes.push(await client.run("sb-1", "x", { uid: 1, gid: 1 }).catch((error: unknown) => error));
    }
    const timedOut = new OpenSandbox(fake.url, KEY, {
      fetch: async (input, init) => {
        if (String(input).includes("/endpoints/")) throw new DOMException("the lookup timed out", "TimeoutError");
        return fetch(input, init);
      },
    });
    const timedOutOutcome = await timedOut.run("sb-1", "x", { uid: 1, gid: 1 }).catch((error: unknown) => error);
    const refusedOutcome = await new OpenSandbox("http://127.0.0.1:1", KEY)
      .run("sb-1", "x", { uid: 1, gid: 1 })
      .catch((error: unknown) => error);
    outcomes.push(timedOutOutcome, refusedOutcome);

    expect(outcomes.map((outcome) => outcome instanceof SandboxUnreachableError)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  test("a command the server answers 502, 503 or 504 is unreachable: the command was not sent", async () => {
    const outcomes: Array<unknown> = [];
    for (const status of [502, 503, 504]) {
      fake.on("POST", new RegExp(`^${PROXY}/command$`), (_r, res) => void res.writeHead(status).end("down"));
      outcomes.push(await client.run("sb-1", "x", { uid: 1, gid: 1 }).catch((error: unknown) => error));
    }

    expect(outcomes.map((outcome) => outcome instanceof SandboxUnreachableError)).toEqual([true, true, true]);
  });

  test("an endpoint lookup that finds no sandbox is an HTTP error, not unreachable", async () => {
    fake.on("GET", /^\/v1\/sandboxes\/sb-1\/endpoints\/44772$/, (_r, res) => void res.writeHead(404).end("gone"));
    const outcome = await client.run("sb-1", "x", { uid: 1, gid: 1 }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(SandboxError);
    expect(outcome).not.toBeInstanceOf(SandboxUnreachableError);
    expect(outcome).not.toBeInstanceOf(SandboxTransportError);
  });

  test("a command call that times out is a dropped call: the command was sent", async () => {
    const timedOut = new OpenSandbox(fake.url, KEY, {
      fetch: async (input, init) => {
        if (String(input).endsWith("/command")) throw new DOMException("the call timed out", "TimeoutError");
        return fetch(input, init);
      },
    });
    const outcome = await timedOut.run("sb-1", "x", { uid: 1, gid: 1 }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(SandboxTransportError);
  });

  test("a command call that the caller's bound stops is a dropped call, and it stops at that bound", async () => {
    fake.on("POST", new RegExp(`^${PROXY}/command$`), () => undefined); // the server never answers
    const startedMs = Date.now();
    const outcome = await client
      .run("sb-1", "x", { uid: 1, gid: 1, timeoutS: 600, abortS: 0.2 })
      .catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(SandboxTransportError);
    expect(Date.now() - startedMs).toBeLessThan(5000);
  });

  test("an HTTP error whose body is cut off is still an HTTP error, not a dropped call", async () => {
    fake.on("POST", new RegExp(`^${PROXY}/command$`), (_r, res) => {
      res.writeHead(500, { "Content-Length": "100" });
      res.write("boom");
      setTimeout(() => res.destroy(), 5);
    });
    const outcome = await client.run("sb-1", "x", { uid: 1, gid: 1 }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(SandboxError);
    expect(outcome).not.toBeInstanceOf(SandboxTransportError);
  });

  test("upload sends metadata and file as multipart; download returns bytes or null", async () => {
    let form: FormData | null = null;
    fake.on("POST", new RegExp(`^${PROXY}/files/upload$`), async (r, res) => {
      form = await new Response(r.body, { headers: { "content-type": String(r.headers["content-type"]) } }).formData();
      res.writeHead(200).end();
    });
    const data = Buffer.from([0, 1, 2, 255]);
    await client.upload("sb-1", "/workspace/in.tgz", data);
    const meta = form!.get("metadata") as File;
    expect(meta.name).toBe("metadata");
    expect(meta.type).toBe("application/json");
    expect(JSON.parse(await meta.text())).toEqual({ path: "/workspace/in.tgz", mode: 644 });
    const file = form!.get("file") as File;
    expect(Buffer.from(await file.arrayBuffer())).toEqual(data);
    fake.on("POST", new RegExp(`^${PROXY}/files/upload$`), (_r, res) => void res.writeHead(500).end("disk full"));
    await expect(client.upload("sb-1", "/p", data)).rejects.toThrow("upload /p: HTTP 500: disk full");

    fake.on("GET", new RegExp(`^${PROXY}/files/download$`), (r, res) => {
      const p = r.query.get("path");
      if (p === "/there") res.writeHead(200).end(data);
      else if (p === "/missing") res.writeHead(404).end();
      else res.writeHead(500).end("oops");
    });
    expect(await client.download("sb-1", "/there")).toEqual(data);
    expect(await client.download("sb-1", "/missing")).toBeNull();
    await expect(client.download("sb-1", "/err")).rejects.toThrow("download /err: HTTP 500: oops");
  });
});
