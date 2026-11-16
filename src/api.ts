/** HTTP API: health for compose, and the step endpoints SuperPlane's factory apps call (orchestrator/api.py). */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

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

function send(res: ServerResponse, code: number, body: unknown): void {
  const data = Buffer.from(dumps(body));
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": String(data.length) });
  res.end(data);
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

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** The request handler, separate from the server so tests can mount it on any port. */
export function handler(engine: StepApi, stepToken: string, ready: Ready) {
  const authorized = (req: IncomingMessage): boolean => {
    const h = req.headers["x-factory-step-token"];
    return sameToken(Array.isArray(h) ? (h[0] ?? "") : (h ?? ""), stepToken);
  };

  const get = async (req: IncomingMessage, res: ServerResponse, u: URL): Promise<void> => {
    if (u.pathname.startsWith("/api/") && !ready.isSet()) return send(res, 503, { error: "factory is starting" });
    if (u.pathname === "/healthz") {
      try {
        await engine.ctx.db.one("SELECT 1 AS ok");
      } catch (e) {
        return send(res, 503, { ok: false, error: e instanceof Error ? e.name : "Error" });
      }
      return send(res, ready.isSet() ? 200 : 503, { ok: ready.isSet() });
    }
    if (u.pathname === "/api/steps/status") {
      if (!authorized(req)) return send(res, 401, { error: "unauthorized" });
      const [code, body] = await engine.stepStatus(u.searchParams.get("work_order_id") ?? "", u.searchParams.get("state") ?? "");
      return send(res, code, body);
    }
    send(res, 404, { error: "not found" });
  };

  const post = async (req: IncomingMessage, res: ServerResponse, u: URL): Promise<void> => {
    // Until recovery has finished, a start could claim a step that recover() then
    // marks interrupted; SuperPlane's app retries the call.
    if (!ready.isSet()) return send(res, 503, { error: "factory is starting" });
    if (u.pathname === "/api/steps/start") {
      if (!authorized(req)) return send(res, 401, { error: "unauthorized" });
      const raw = await readBody(req);
      let body: any;
      try {
        body = JSON.parse(raw.length > 0 ? raw.toString("utf-8") : "{}");
      } catch {
        return send(res, 400, { error: "invalid JSON" });
      }
      if (body === null || typeof body !== "object" || Array.isArray(body)) return send(res, 400, { error: "invalid JSON" });
      const [code, out] = await engine.startFromSuperplane(String(body.work_order_id ?? ""), String(body.state ?? ""));
      return send(res, code, out);
    }
    send(res, 404, { error: "not found" });
  };

  return (req: IncomingMessage, res: ServerResponse): void => {
    const u = new URL(req.url ?? "/", "http://factory");
    const work = req.method === "GET" ? get(req, res, u) : req.method === "POST" ? post(req, res, u) : Promise.resolve(send(res, 501, { error: "unsupported method" }));
    work
      .catch((e) => {
        log.exception(`api: ${req.method} ${u.pathname} failed`, e);
        if (!res.headersSent) send(res, 500, { error: "internal error" });
      })
      .finally(() => log.debug(`api: ${req.method} ${u.pathname} ${res.statusCode}`));
  };
}

/** The API server, listening on host:port (port 0 picks a free one). */
export function serve(engine: StepApi, stepTokenValue: string, ready: Ready, port = 8080, host = "0.0.0.0"): Promise<Server> {
  const server = createServer(handler(engine, stepTokenValue, ready));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
