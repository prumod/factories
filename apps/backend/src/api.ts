/** HTTP API: health for compose, the step endpoints SuperPlane's factory apps call (orchestrator/api.py), and the dashboard (dashboard.ts). */
import { timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";

import { serve as honoServe } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { mountDashboard, type DashboardSettings } from "./dashboard.js";
import type { Db } from "./db.js";
import { getLogger } from "./log.js";

const log = getLogger("factory.api");

type Dict = Record<string, any>;

/** The engine calls the API makes (Engine.startFromSuperplane, Engine.stepStatus) and its store. */
export interface StepApi {
  ctx: { db: Pick<Db, "one"> };
  startFromSuperplane(workOrderId: string, state: string): Promise<[number, Dict]>;
  stepStatus(workOrderId: string, state: string): Promise<[number, Dict]>;
}

/** threading.Event: set once recovery has finished. */
export class Ready {
  #set = false;
  isSet(): boolean {
    return this.#set;
  }
  set(): void {
    this.#set = true;
  }
}

/** json.dumps(body, default=str). */
function dumps(body: unknown): string {
  return JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? String(v) : v));
}

function send(c: Context, code: number, body: unknown): Response {
  return c.body(dumps(body), code as ContentfulStatusCode, { "Content-Type": "application/json" });
}

/** hmac.compare_digest: constant time for equal lengths; different lengths are unequal. */
function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

/** The routes and their guards; serve() mounts them on a port. */
function createApp(engine: StepApi, stepToken: string, ready: Ready, dashboard: DashboardSettings | null): Hono {
  const authorized = (c: Context): boolean => sameToken(c.req.header("x-factory-step-token") ?? "", stepToken);
  const app = new Hono({ strict: true });

  app.use("*", async (c, next) => {
    await next();
    log.debug(`api: ${c.req.method} ${c.req.path} ${c.res.status}`);
  });
  app.use("*", async (c, next) => {
    const { method } = c.req;
    if (method !== "GET" && method !== "POST") return send(c, 501, { error: "unsupported method" });
    // Until recovery has finished, a start could claim a step that recover() then
    // marks interrupted; SuperPlane's app retries the call.
    if (!ready.isSet() && (method === "POST" || c.req.path.startsWith("/api/"))) return send(c, 503, { error: "factory is starting" });
    await next();
  });

  app.get("/healthz", async (c) => {
    try {
      await engine.ctx.db.one("SELECT 1 AS ok");
    } catch (e) {
      return send(c, 503, { ok: false, error: e instanceof Error ? e.name : "Error" });
    }
    return send(c, ready.isSet() ? 200 : 503, { ok: ready.isSet() });
  });

  app.get("/api/steps/status", async (c) => {
    if (!authorized(c)) return send(c, 401, { error: "unauthorized" });
    const [code, body] = await engine.stepStatus(c.req.query("work_order_id") ?? "", c.req.query("state") ?? "");
    return send(c, code, body);
  });

  app.post("/api/steps/start", async (c) => {
    if (!authorized(c)) return send(c, 401, { error: "unauthorized" });
    const raw = await c.req.text();
    let body: any;
    try {
      body = JSON.parse(raw.length > 0 ? raw : "{}");
    } catch {
      return send(c, 400, { error: "invalid JSON" });
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return send(c, 400, { error: "invalid JSON" });
    const [code, out] = await engine.startFromSuperplane(String(body.work_order_id ?? ""), String(body.state ?? ""));
    return send(c, code, out);
  });

  mountDashboard(app, dashboard);

  app.notFound((c) => send(c, 404, { error: "not found" }));
  app.onError((e, c) => {
    // A middleware's refusal (e.g. csrf() on the dashboard's sign-out) keeps its own status.
    if (e instanceof HTTPException) return send(c, e.status, { error: e.message || "refused" });
    log.exception(`api: ${c.req.method} ${c.req.path} failed`, e);
    return send(c, 500, { error: "internal error" });
  });
  return app;
}

/** The API server, listening on host:port (port 0 picks a free one). Without dashboard settings the dashboard is off. */
export function serve(
  engine: StepApi,
  stepTokenValue: string,
  ready: Ready,
  dashboard: DashboardSettings | null = null,
  port = 8080,
  host = "0.0.0.0",
): Promise<Server> {
  const app = createApp(engine, stepTokenValue, ready, dashboard);
  return new Promise((resolve, reject) => {
    const server = honoServe({ fetch: app.fetch, port, hostname: host }, () => {
      server.off("error", reject);
      resolve(server as Server);
    });
    server.once("error", reject);
  });
}
