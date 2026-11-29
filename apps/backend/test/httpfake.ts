/** A local HTTP server whose routes a test defines; records every request. */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

export interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

export type Route = (req: Seen, res: ServerResponse) => void | Promise<void>;

export class HttpFake {
  seen: Array<Seen> = [];
  routes: Array<[string, RegExp, Route]> = [];
  server!: Server;
  url = "";

  on(method: string, path: RegExp, route: Route): this {
    this.routes.unshift([method, path, route]);
    return this;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const u = new URL(req.url ?? "/", "http://x");
        const seen: Seen = {
          method: req.method!,
          path: u.pathname,
          query: u.searchParams,
          headers: req.headers,
          body: Buffer.concat(chunks),
        };
        this.seen.push(seen);
        const r = this.routes.find(([m, p]) => m === req.method && p.test(u.pathname));
        if (!r) {
          res.writeHead(599).end(`no route for ${req.method} ${u.pathname}`);
          return;
        }
        Promise.resolve(r[2](seen, res)).catch((error: unknown) => res.writeHead(598).end(String(error)));
      });
    });
    await new Promise<void>((r) => {
      this.server.listen(0, "127.0.0.1", r);
    });
    const a = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${a.port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((r) => {
      this.server.close(r);
    });
  }
}

export function json(res: ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(code, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}
