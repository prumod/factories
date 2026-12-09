/** The OpenSandbox client (src/opensandbox.ts) against a local fake of the lifecycle and execd APIs. */
import type { ServerResponse } from "node:http";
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
    // Bun's AbortSignal.timeout says "The operation timed out."; Node's says "The operation was aborted due to timeout".
    await expect(short.list()).rejects.toThrow(/timed? ?out|timeout|abort/i);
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
    // The metadata part's media type as it goes on the wire. Bun appends ";charset=utf-8" (Node does not), and Bun's
    // formData() drops the type, so the check reads the raw part header.
    let metaType: string | null = null;
    fake.on("POST", new RegExp(`^${PROXY}/files/upload$`), async (r, res) => {
      const headers = { "content-type": String(r.headers["content-type"]) };
      const bytes = Buffer.from(await new Response(r.body, { headers }).arrayBuffer());
      metaType =
        /name="metadata"[\s\S]*?Content-Type: ([^\r\n]+)/.exec(bytes.toString("latin1"))?.[1]?.split(";")[0]?.trim() ??
        null;
      form = await new Response(bytes, { headers }).formData();
      res.writeHead(200).end();
    });
    const data = Buffer.from([0, 1, 2, 255]);
    await client.upload("sb-1", "/workspace/in.tgz", data);
    const meta = form!.get("metadata") as File;
    expect(meta.name).toBe("metadata");
    expect(metaType).toBe("application/json");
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

describe("background commands", () => {
  const COMMAND = new RegExp(`^${PROXY}/command$`);
  const STATUS = new RegExp(`^${PROXY}/command/status/([^/]+)$`);

  /** The status execd keeps for a command id, as the spike against release-1.2.0 saw it. */
  function serveStatus(byId: Record<string, Record<string, unknown>>): void {
    fake.on("GET", STATUS, (r, res) => {
      const id = decodeURIComponent(STATUS.exec(r.path)![1]!);
      const status = byId[id];
      if (status) json(res, 200, { id, content: "x", started_at: "t", ...status });
      else json(res, 404, { code: "INVALID_REQUEST_BODY", message: `command not found: ${id}` });
    });
  }

  test("start sends the command in the background and returns its id at once, while the command still runs", async () => {
    let body: unknown = null;
    fake.on("POST", COMMAND, (r, res) => {
      body = { ...JSON.parse(r.body.toString()), execd: r.headers["x-execd"] };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sse([
          { type: "init", text: "cmd-1" },
          { type: "ping", text: "pong" },
        ]),
      ); // the stream stays open
    });

    const id = await client.startCommand("sb-1", "claude -p hi", {
      uid: 1000,
      gid: 1000,
      envs: { K: "v" },
      cwd: "/workspace/repo",
      timeoutS: 867.959,
    });

    expect(id).toBe("cmd-1");
    expect(body).toEqual({
      command: "claude -p hi",
      cwd: "/workspace/repo",
      background: true,
      timeout: 867_959,
      uid: 1000,
      gid: 1000,
      envs: { K: "v" },
      execd: "e",
    });
  });

  test("start finds the id after ping and comment lines, in an event split across chunks, and in a last line with no newline", async () => {
    const pause = () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 30);
      });
    const answers = [
      async (res: ServerResponse) => {
        res.write(": keep-alive\n\n");
        res.write(sse([{ type: "ping", text: "pong" }]));
        res.write(
          sse([
            { type: "ping", text: "pong" },
            { type: "init", text: "cmd-1" },
          ]),
        );
      },
      async (res: ServerResponse) => {
        res.write('data: {"type":"in');
        await pause();
        res.write('it","text":"cmd-2"}\r');
        await pause();
        res.write("\n\n");
      },
      async (res: ServerResponse) => {
        res.end('data: {"type":"init","text":"cmd-3"}');
      },
    ];
    const ids: Array<string> = [];
    for (const answer of answers) {
      fake.on("POST", COMMAND, (_r, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        void answer(res);
      });
      ids.push(await client.startCommand("sb-1", "x", { uid: 1, gid: 1 }));
    }

    expect(ids).toEqual(["cmd-1", "cmd-2", "cmd-3"]);
  });

  test("start keeps the id it read when the connection resets right after it", async () => {
    fake.on("POST", COMMAND, (_r, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(sse([{ type: "init", text: "cmd-1" }]));
      setTimeout(() => void res.socket?.destroy(), 1);
    });

    const id = await client.startCommand("sb-1", "x", { uid: 1, gid: 1 });

    expect(id).toBe("cmd-1");
  });

  test("a start whose stream ends or resets before the id is a dropped call; HTTP errors keep their kind", async () => {
    const outcomes: Array<unknown> = [];
    const start = async (): Promise<void> => {
      outcomes.push(await client.startCommand("sb-1", "x", { uid: 1, gid: 1 }).catch((error: unknown) => error));
    };
    fake.on("POST", COMMAND, (_r, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(sse([{ type: "ping", text: "pong" }]));
    });
    await start();
    fake.on("POST", COMMAND, (_r, res) => void res.socket?.destroy());
    await start();
    fake.on("POST", COMMAND, (_r, res) => void res.writeHead(503).end("down"));
    await start();
    fake.on("POST", COMMAND, (_r, res) => void res.writeHead(400).end("working directory does not exist"));
    await start();

    expect(outcomes.map((outcome) => (outcome as Error).name)).toEqual([
      "SandboxTransportError",
      "SandboxTransportError",
      "SandboxUnreachableError",
      "SandboxError",
    ]);
    expect(String(outcomes[3])).toContain("start command: HTTP 400: working directory does not exist");
  });

  test("status reads running, an exit code, a signal's death, and null for a command the server does not know", async () => {
    serveStatus({
      running: { running: true },
      ended: { running: false, exit_code: 0, finished_at: "t" },
      failed: { running: false, exit_code: 3, error: "exit status 3", finished_at: "t" },
      killed: { running: false, exit_code: -1, error: "signal: killed", finished_at: "t" },
    });

    const statuses = await Promise.all(
      ["running", "ended", "failed", "killed", "unknown"].map((id) => client.commandStatus("sb-1", id)),
    );

    expect(statuses).toEqual([
      { running: true, exitCode: null },
      { running: false, exitCode: 0 },
      { running: false, exitCode: 3, error: "exit status 3" },
      { running: false, exitCode: -1, error: "signal: killed" },
      null,
    ]);
  });

  test("a status read the server cannot take is unreachable, one that resets is dropped, and a gone sandbox is an error", async () => {
    const read = () => client.commandStatus("sb-1", "cmd-1").catch((error: unknown) => error);
    fake.on("GET", STATUS, (_r, res) => void res.writeHead(504).end("down"));
    const unavailable = await read();
    fake.on("GET", STATUS, (_r, res) => void res.socket?.destroy());
    const reset = await read();
    fake.on("GET", /^\/v1\/sandboxes\/sb-1\/endpoints\/44772$/, (_r, res) => void res.writeHead(404).end("gone"));
    const gone = await read();

    expect(unavailable).toBeInstanceOf(SandboxUnreachableError);
    expect(reset).toBeInstanceOf(SandboxTransportError);
    expect(gone).toBeInstanceOf(SandboxError);
    expect(gone).not.toBeInstanceOf(SandboxUnreachableError);
    expect(gone).not.toBeInstanceOf(SandboxTransportError);
  });

  test("a status answer of an unknown shape is an error at once, not a dropped call that is read again", async () => {
    fake.on("GET", STATUS, (_r, res) => void json(res, 200, { message: "all is well" }));

    const outcome = await client.commandStatus("sb-1", "cmd-1").catch((error: unknown) => error);

    expect(outcome).toBeInstanceOf(SandboxError);
    expect(outcome).not.toBeInstanceOf(SandboxTransportError);
  });

  test("a status read stops at the caller's bound", async () => {
    fake.on("GET", STATUS, () => undefined); // the server never answers
    const startedMs = Date.now();
    const outcome = await client.commandStatus("sb-1", "cmd-1", 0.2).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(SandboxTransportError);
    expect(Date.now() - startedMs).toBeLessThan(5000);
  });

  test("interrupt sends DELETE for the id; a command that already ended or is unknown is fine, one still running is not", async () => {
    const statuses: Record<string, Record<string, unknown>> = {
      ended: { running: false, exit_code: 0 },
      stuck: { running: true },
    };
    serveStatus(statuses);
    const interrupted: Array<string | null> = [];
    fake.on("DELETE", COMMAND, (r, res) => {
      const id = r.query.get("id");
      interrupted.push(id);
      if (id === "running") {
        statuses.running = { running: false, exit_code: -1, error: "signal: terminated" };
        res.writeHead(200).end();
      } else json(res, 500, { code: "RUNTIME_ERROR", message: "error interruptting code context. no such session" });
    });
    statuses.running = { running: true };

    await client.interruptCommand("sb-1", "running");
    await client.interruptCommand("sb-1", "ended");
    await client.interruptCommand("sb-1", "unknown");
    const stuck = await client.interruptCommand("sb-1", "stuck").catch((error: unknown) => error);

    expect(interrupted).toEqual(["running", "ended", "unknown", "stuck"]);
    expect(String(stuck)).toContain("command stuck still runs after its interrupt (HTTP 500:");
  });

  test("an interrupt the server accepts (HTTP 200) is done, though the process has not yet exited", async () => {
    let statusReads = 0;
    fake.on("GET", STATUS, (_r, res) => {
      statusReads += 1;
      json(res, 200, { id: "cmd-1", running: true });
    });
    fake.on("DELETE", COMMAND, (_r, res) => void res.writeHead(200).end());

    await client.interruptCommand("sb-1", "cmd-1");

    expect(statusReads).toBe(0);
  });

  test("an interrupt the server cannot take is unreachable (502, 503, 504) or dropped, and is not read as ended", async () => {
    const outcomes: Array<unknown> = [];
    const interrupt = async (): Promise<void> => {
      outcomes.push(await client.interruptCommand("sb-1", "cmd-1").catch((error: unknown) => error));
    };
    serveStatus({ "cmd-1": { running: false, exit_code: 0 } });
    for (const status of [502, 503, 504]) {
      fake.on("DELETE", COMMAND, (_r, res) => void res.writeHead(status).end("down"));
      await interrupt();
    }
    fake.on("DELETE", COMMAND, (_r, res) => void res.socket?.destroy());
    await interrupt();

    expect(outcomes.map((outcome) => (outcome as Error).name)).toEqual([
      "SandboxUnreachableError",
      "SandboxUnreachableError",
      "SandboxUnreachableError",
      "SandboxTransportError",
    ]);
  });
});
