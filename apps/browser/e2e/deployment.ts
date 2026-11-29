import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { WRITES_FILE } from "../../backend/dist/test/e2e/github-fake.js";
import type { FakeWorld } from "../../backend/dist/test/e2e/github-fake.js";
import { namedDatabaseUrl } from "../../backend/dist/test/e2e/workers.js";
import { FACTORY_NAME, INSTALLATION_ID, SERVER_ENV } from "./world";

const BACKEND = fileURLToPath(new URL("../../backend", import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** How many ports `Deployment.start` tries before it gives up. */
const PORT_ATTEMPTS = 5;

interface StartOptions {
  installationFile?: boolean;
  accountLookup?: "ok" | "fail";
  factories?: boolean;
}

/** One deployment across restarts: its own database and data directory. */
export class Deployment {
  readonly dataDir = mkdtempSync(join(tmpdir(), "factory-e2e-deployment-"));
  readonly databaseUrl: string;
  readonly seed: Seed;
  private server: ChildProcess | null = null;
  url = "";

  constructor() {
    this.databaseUrl = namedDatabaseUrl(`factory_e2e_deployment_${randomBytes(6).toString("hex")}`);
    this.seed = new Seed({ databaseUrl: this.databaseUrl, factory: FACTORY_NAME });
  }

  /**
   * Start the factory's real `serve` command; resolves when the dashboard answers. The server must know its
   * public URL before it listens, so it gets a port probed free, and another process can take that port before
   * the server binds it (#238). That server exits on EADDRINUSE; a new port is tried then.
   */
  async start(options: StartOptions = {}): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const started = await this.startOnce(await freePort(), options);
      if (started === "ready") return;
      if (attempt === PORT_ATTEMPTS)
        throw new Error(`the factory lost its port to another process ${PORT_ATTEMPTS} times`);
    }
  }

  private async startOnce(
    port: number,
    { installationFile = true, accountLookup = "ok", factories = true }: StartOptions,
  ): Promise<"ready" | "port taken"> {
    this.url = `http://127.0.0.1:${port}`;
    const { E2E_INSTALLATION_ID: _file, ...env } = SERVER_ENV;
    let output = "";
    const server = spawn("node", ["dist/test/e2e/server.js"], {
      cwd: BACKEND,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...env,
        E2E_PORT: String(port),
        FACTORY_DATA_DIR: this.dataDir,
        FACTORY_TEST_DATABASE_URL: this.databaseUrl,
        E2E_ACCOUNT_LOOKUP: accountLookup,
        ...(installationFile && { E2E_INSTALLATION_ID: String(INSTALLATION_ID) }),
        ...(!factories && { E2E_NO_FACTORIES: "1" }),
      },
    });
    this.server = server;
    server.stdout.on("data", (chunk) => (output += chunk));
    server.stderr.on("data", (chunk) => (output += chunk));
    let portTaken = false;
    await expect
      .poll(
        async () => {
          if (server.exitCode !== null) {
            if (output.includes("EADDRINUSE")) {
              portTaken = true;
              return 200;
            }
            throw new Error(`the factory exited with ${server.exitCode}:\n${output}`);
          }
          return fetch(`${this.url}/signed-out`).then(
            (r) => r.status,
            () => 0,
          );
        },
        { timeout: 30_000 },
      )
      .toBe(200);
    if (!portTaken) return "ready";
    this.server = null;
    return "port taken";
  }

  /** Whether the factory's process is still the one that started: a restart would have ended it. */
  alive(): boolean {
    return this.server !== null && this.server.exitCode === null && this.server.signalCode === null;
  }

  /** The factory process's exit code, or null while it runs. */
  exitCode(): number | null {
    return this.server?.exitCode ?? null;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server || server.exitCode !== null) return;
    const exited = new Promise((resolve) => {
      server.once("exit", resolve);
    });
    server.kill("SIGTERM");
    const forced = setTimeout(() => server.kill("SIGKILL"), 3000);
    await exited;
    clearTimeout(forced);
  }

  /** Set what the GitHub fake holds; it reads the file on every request. */
  setGitHub(world: FakeWorld): void {
    writeFileSync(join(this.dataDir, "github-world.json"), JSON.stringify(world));
  }

  /** The requests that would have changed a repository, as the fake recorded them. */
  repositoryWrites(): Array<string> {
    const file = join(this.dataDir, WRITES_FILE);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  }

  /** The installations the factory's GitHub tokens were minted for, in order. */
  tokenInstallations(): Array<number> {
    const file = join(this.dataDir, "token-installations");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(Number) : [];
  }

  async close(): Promise<void> {
    await this.stop();
    await this.seed.close();
    rmSync(this.dataDir, { recursive: true, force: true });
  }
}
