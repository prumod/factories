import type { Server } from "node:http";

import { serve as honoServe } from "@hono/node-server";
import { Hono } from "hono";
import type { Context, Env } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import type { Db } from "./db.js";
import { getLogger } from "./log.js";

const log = getLogger("factory.api");

export class Ready {
  #set = false;
  isSet(): boolean {
    return this.#set;
  }
  set(): void {
    this.#set = true;
  }
}

function dumps(body: unknown): string {
  return JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? String(v) : v));
}

function send(c: Context, code: number, body: unknown): Response {
  return c.body(dumps(body), code as ContentfulStatusCode, { "Content-Type": "application/json" });
}

function createApp(db: Pick<Db, "one">, ready: Ready): Hono {
  const app = new Hono({ strict: true });

  app.use("*", async (c, next) => {
    await next();
    log.debug(`api: ${c.req.method} ${c.req.path} ${c.res.status}`);
  });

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

export function serve(db: Pick<Db, "one">, ready: Ready, port = 8080, host = "0.0.0.0"): Promise<Server> {
  return listen(createApp(db, ready), port, host);
}

export function listen<E extends Env>(app: Pick<Hono<E>, "fetch">, port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = honoServe({ fetch: app.fetch, port, hostname: host }, () => {
      server.off("error", reject);
      resolve(server as Server);
    });
    server.once("error", reject);
  });
}
