/**
 * The health check for compose (GET /healthz). It listens on the compose network only; the
 * dashboard has its own listener (dashboard.ts).
 */
import type { Server } from "node:http";

import { serve as honoServe } from "@hono/node-server";
import { Hono } from "hono";
import type { Context, Env } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import type { Db } from "./db.js";
import { getLogger } from "./log.js";

const log = getLogger("factory.api");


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

/** The routes; serve() mounts them on a port. */
function createApp(db: Pick<Db, "one">, ready: Ready): Hono {
  const app = new Hono({ strict: true });

  app.use("*", async (c, next) => {
    await next();
    log.debug(`api: ${c.req.method} ${c.req.path} ${c.res.status}`);
  });

  // Healthy once every engine has recovered and the database answers.
  app.get("/healthz", async (c) => {
    try {
      await db.one("SELECT 1 AS ok");
    } catch (error) {
      return send(c, 503, { ok: false, error: error instanceof Error ? error.name : "Error" });
    }
    return send(c, ready.isSet() ? 200 : 503, { ok: ready.isSet() });
  });

  app.notFound((c) => send(c, 404, { error: "not found" }));
  app.onError((e, c) => {
    log.exception(`api: ${c.req.method} ${c.req.path} failed`, e);
    return send(c, 500, { error: "internal error" });
  });
  return app;
}

/** The health server, listening on host:port (port 0 picks a free one). */
export function serve(db: Pick<Db, "one">, ready: Ready, port = 8080, host = "0.0.0.0"): Promise<Server> {
  return listen(createApp(db, ready), port, host);
}

/** Serve a Hono app (or anything with its `fetch`) on host:port; resolves once it listens. */
export function listen<E extends Env>(app: Pick<Hono<E>, "fetch">, port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = honoServe({ fetch: app.fetch, port, hostname: host }, () => {
      server.off("error", reject);
      resolve(server as Server);
    });
    server.once("error", reject);
  });
}
