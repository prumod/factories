/** The health check (src/api.ts) that compose polls. */
import type { Server } from "node:http";
import { afterEach, beforeEach, expect, test } from "vitest";

import { Ready, serve } from "../src/api.js";

let server: Server;
let base: string;
let ready: Ready;
let dbUp: boolean;

const db = {
  one: async () => {
    if (!dbUp) throw new TypeError("connection refused");
    return { ok: 1 } as any;
  },
};

beforeEach(async () => {
  dbUp = true;
  ready = new Ready();
  server = await serve(db, ready, 0, "127.0.0.1");
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => {
    server.close(r);
  });
});

async function call(method: string, path: string): Promise<[number, any]> {
  const r = await fetch(base + path, { method });
  expect(r.headers.get("content-type")).toBe("application/json");
  return [r.status, await r.json()];
}

test("health is 503 until every engine has recovered", async () => {
  expect(await call("GET", "/healthz")).toEqual([503, { ok: false }]);
  ready.set();
  expect(await call("GET", "/healthz")).toEqual([200, { ok: true }]);
});

test("health checks the database", async () => {
  ready.set();
  dbUp = false;
  expect(await call("GET", "/healthz")).toEqual([503, { ok: false, error: "TypeError" }]);
});

test("the health listener serves nothing else: no step API and no dashboard route", async () => {
  ready.set();
  for (const path of [
    "/api/steps/start",
    "/api/steps/status",
    "/auth/signin",
    "/api/dashboard/me",
    "/runs",
    "/healthz/",
  ]) {
    expect((await call("GET", path))[0], path).toBe(404);
  }
  expect((await call("POST", "/api/steps/start"))[0]).toBe(404);
  expect((await call("POST", "/healthz"))[0]).toBe(404);
});
