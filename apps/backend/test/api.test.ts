/** The step API (src/api.ts) that SuperPlane's step apps call. */
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { Ready, serve, type StepApi } from "../src/api.js";

const TOKEN = "step-token-xyz";
let server: Server;
let base: string;
let ready: Ready;
let calls: string[];
let dbUp: boolean;

const engine: StepApi = {
  ctx: {
    db: {
      one: async () => {
        if (!dbUp) throw new TypeError("connection refused");
        return { ok: 1 } as any;
      },
    },
  },
  startFromSuperplane: async (wo, state) => {
    calls.push(`start ${wo} ${state}`);
    return [202, { step_id: "s-1", status: "running" }];
  },
  stepStatus: async (wo, state) => {
    calls.push(`status ${wo} ${state}`);
    return wo === "done" ? [200, { status: "succeeded" }] : [202, { status: "running" }];
  },
};

beforeEach(async () => {
  calls = [];
  dbUp = true;
  ready = new Ready();
  server = await serve(engine, TOKEN, ready, 0, "127.0.0.1");
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

async function call(method: string, path: string, opts: { token?: string; body?: string } = {}): Promise<[number, any]> {
  const headers: Record<string, string> = {};
  if (opts.token !== undefined) headers["X-Factory-Step-Token"] = opts.token;
  const r = await fetch(base + path, { method, headers, body: opts.body });
  expect(r.headers.get("content-type")).toBe("application/json");
  return [r.status, await r.json()];
}

describe("before recovery has finished", () => {
  test("health is 503 and every API call is 503", async () => {
    expect(await call("GET", "/healthz")).toEqual([503, { ok: false }]);
    expect(await call("GET", "/api/steps/status?state=TRIAGE&work_order_id=w", { token: TOKEN })).toEqual([503, { error: "factory is starting" }]);
    expect(await call("POST", "/api/steps/start", { token: TOKEN, body: "{}" })).toEqual([503, { error: "factory is starting" }]);
    expect(calls).toEqual([]);
  });

  test("unknown API paths are 503 for GET and POST; non-API paths are 404; the token is not checked first", async () => {
    expect(await call("GET", "/api/nope")).toEqual([503, { error: "factory is starting" }]);
    expect(await call("POST", "/nope")).toEqual([503, { error: "factory is starting" }]);
    expect(await call("POST", "/api/steps/start", { token: "wrong" })).toEqual([503, { error: "factory is starting" }]);
    expect(await call("GET", "/nope")).toEqual([404, { error: "not found" }]);
  });
});

describe("ready", () => {
  beforeEach(() => ready.set());

  test("health checks the database", async () => {
    expect(await call("GET", "/healthz")).toEqual([200, { ok: true }]);
    dbUp = false;
    expect(await call("GET", "/healthz")).toEqual([503, { ok: false, error: "TypeError" }]);
  });

  test("the step endpoints need the step token", async () => {
    for (const token of [undefined, "", "wrong", TOKEN + "x", TOKEN.slice(0, -1)]) {
      expect(await call("POST", "/api/steps/start", { token, body: '{"work_order_id":"w","state":"TRIAGE"}' })).toEqual([401, { error: "unauthorized" }]);
      expect(await call("GET", "/api/steps/status?state=TRIAGE&work_order_id=w", { token })).toEqual([401, { error: "unauthorized" }]);
    }
    expect(calls).toEqual([]);
  });

  test("start and status reach the engine with the work order and state", async () => {
    expect(await call("POST", "/api/steps/start", { token: TOKEN, body: '{"work_order_id":"wo-1","state":"PLAN"}' })).toEqual([202, { step_id: "s-1", status: "running" }]);
    expect(await call("GET", "/api/steps/status?state=PLAN&work_order_id=done", { token: TOKEN })).toEqual([200, { status: "succeeded" }]);
    expect(await call("GET", "/api/steps/status", { token: TOKEN })).toEqual([202, { status: "running" }]);
    expect(await call("POST", "/api/steps/start", { token: TOKEN })).toEqual([202, { step_id: "s-1", status: "running" }]);
    expect(calls).toEqual(["start wo-1 PLAN", "status done PLAN", "status  ", "start  "]);
  });

  test("invalid JSON is a 400; unknown paths are 404", async () => {
    expect(await call("POST", "/api/steps/start", { token: TOKEN, body: "{nope" })).toEqual([400, { error: "invalid JSON" }]);
    expect(await call("POST", "/api/steps/start", { token: TOKEN, body: "null" })).toEqual([400, { error: "invalid JSON" }]);
    expect(await call("GET", "/api/nope", { token: TOKEN })).toEqual([404, { error: "not found" }]);
    expect(await call("POST", "/nope", { token: TOKEN })).toEqual([404, { error: "not found" }]);
  });

  test("the step API's listener serves no dashboard route", async () => {
    for (const path of ["/auth/signin", "/api/dashboard/me", "/runs", "/assets/index.js"]) {
      expect((await call("GET", path))[0], path).toBe(404);
    }
  });

  test("unsupported methods are 501", async () => {
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      expect(await call(method, "/healthz", { token: TOKEN })).toEqual([501, { error: "unsupported method" }]);
      expect(await call(method, "/api/steps/start", { token: TOKEN })).toEqual([501, { error: "unsupported method" }]);
    }
    expect(calls).toEqual([]);
  });

  test("paths are exact: wrong method on a step path and trailing slashes are 404", async () => {
    expect(await call("GET", "/api/steps/start", { token: TOKEN })).toEqual([404, { error: "not found" }]);
    expect(await call("POST", "/api/steps/status", { token: TOKEN })).toEqual([404, { error: "not found" }]);
    expect(await call("POST", "/healthz")).toEqual([404, { error: "not found" }]);
    expect(await call("GET", "/healthz/")).toEqual([404, { error: "not found" }]);
    expect(calls).toEqual([]);
  });

  test("a non-object JSON body is 400 and the token is checked before the body", async () => {
    expect(await call("POST", "/api/steps/start", { token: TOKEN, body: "[1]" })).toEqual([400, { error: "invalid JSON" }]);
    expect(await call("POST", "/api/steps/start", { token: "wrong", body: "{nope" })).toEqual([401, { error: "unauthorized" }]);
  });

  test("an engine error is a 500, not a dropped connection", async () => {
    const bad: StepApi = { ...engine, stepStatus: async () => Promise.reject(new Error("db gone")) };
    const s = await serve(bad, TOKEN, ready, 0, "127.0.0.1");
    try {
      const r = await fetch(`http://127.0.0.1:${(s.address() as { port: number }).port}/api/steps/status`, { headers: { "X-Factory-Step-Token": TOKEN } });
      expect([r.status, await r.json()]).toEqual([500, { error: "internal error" }]);
    } finally {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
  });
});
