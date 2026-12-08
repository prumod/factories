/**
 * The E2E backend (apps/backend/test/e2e/server.ts) with the real chat agent (FACTORY_E2E_LIVE_CHAT=1),
 * started and stopped by the live spec, so a test can restart it on the same database and
 * FACTORY_DATA_DIR. With LIVE_CHAT_SCRIPTED=1 it runs the scripted agent instead: to debug the spec
 * without a token or usage.
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { BASE_URL, SERVER_ENV } from "../e2e/world";

const backend = fileURLToPath(new URL("../../backend", import.meta.url));
/** The backend's output, kept out of the test report: test-results/live-server.log. */
const LOG = fileURLToPath(new URL("../test-results/live-server.log", import.meta.url));

export const SCRIPTED = process.env.LIVE_CHAT_SCRIPTED === "1";

export class LiveServer {
  private child: ChildProcess | null = null;

  async start(): Promise<void> {
    const token = process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
    if (!SCRIPTED && !token)
      throw new Error(
        "the live chat check needs CLAUDE_CODE_OAUTH_TOKEN (or LIVE_CHAT_SCRIPTED=1 to debug it on the scripted agent)",
      );
    mkdirSync(fileURLToPath(new URL("../test-results", import.meta.url)), { recursive: true });
    const log = createWriteStream(LOG, { flags: "a" });
    const env = {
      ...process.env,
      ...SERVER_ENV,
      ...(SCRIPTED ? {} : { FACTORY_E2E_LIVE_CHAT: "1", CLAUDE_CODE_OAUTH_TOKEN: token }),
    };
    const child = spawn("node", ["dist/test/e2e/server.js"], { cwd: backend, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    this.child = child;
    const exited = new Promise<never>((_, reject) => {
      child.once("exit", (code) => reject(new Error(`the backend exited with ${code}: see ${LOG}`)));
    });
    // Only an exit before it listens fails the start; stop() ends it later.
    exited.catch(() => undefined);
    const ready = (async () => {
      for (let i = 0; i < 120; i++) {
        try {
          if ((await fetch(`${BASE_URL}/signed-out`)).ok) return;
        } catch {
          // Not listening yet.
        }
        await new Promise((r) => {
          setTimeout(r, 500);
        });
      }
      throw new Error(`the backend did not start in 60s: see ${LOG}`);
    })();
    await Promise.race([ready, exited]);
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return;
    const exited = new Promise<void>((r) => {
      child.once("exit", () => r());
    });
    child.kill("SIGTERM");
    await exited;
  }
}
