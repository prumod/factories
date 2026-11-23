import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test, type Page } from "@playwright/test";

import { Seed } from "../../backend/dist/test/e2e/seed.js";
import { namedDatabaseUrl } from "../../backend/dist/test/e2e/workers.js";
import { signInOnGitHub } from "./sign-in-helper";
import { ALLOWED, FACTORY_NAME, INSTALLATION_ID, SECOND_FACTORY_NAME, SERVER_ENV } from "./world";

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

/** One deployment across restarts: its own database and data directory. */
class Deployment {
  readonly dataDir = mkdtempSync(join(tmpdir(), "factory-e2e-connections-"));
  readonly databaseUrl: string;
  readonly seed: Seed;
  private server: ChildProcess | null = null;
  url = "";

  constructor() {
    this.databaseUrl = namedDatabaseUrl(`factory_e2e_connections_${randomBytes(6).toString("hex")}`);
    this.seed = new Seed({ databaseUrl: this.databaseUrl, factory: FACTORY_NAME });
  }

  /** Start the factory's real `serve` command; resolves when the dashboard answers. */
  async start({ installationFile = true, accountLookup = "ok" }: { installationFile?: boolean; accountLookup?: "ok" | "fail" } = {}): Promise<void> {
    const port = await freePort();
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
      },
    });
    this.server = server;
    server.stdout.on("data", (chunk) => (output += chunk));
    server.stderr.on("data", (chunk) => (output += chunk));
    await expect
      .poll(
        async () => {
          if (server.exitCode !== null) throw new Error(`the factory exited with ${server.exitCode}:\n${output}`);
          return fetch(`${this.url}/signed-out`).then((r) => r.status, () => 0);
        },
        { timeout: 30_000 },
      )
      .toBe(200);
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server || server.exitCode !== null) return;
    const exited = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    const forced = setTimeout(() => server.kill("SIGKILL"), 3_000);
    await exited;
    clearTimeout(forced);
  }

  /** The installations the factory's GitHub tokens were minted for, in order. */
  tokenInstallations(): number[] {
    const file = join(this.dataDir, "token-installations");
    return existsSync(file) ? readFileSync(file, "utf-8").trim().split("\n").map(Number) : [];
  }

  async close(): Promise<void> {
    await this.stop();
    await this.seed.close();
    rmSync(this.dataDir, { recursive: true, force: true });
  }
}

async function expectBothFactories(page: Page, url: string): Promise<void> {
  await page.goto(`${url}/runs`);
  await signInOnGitHub(page, ALLOWED.login);
  const nav = page.getByRole("complementary").getByRole("navigation");
  for (const factory of [FACTORY_NAME, SECOND_FACTORY_NAME]) await expect(nav.getByRole("button", { name: factory })).toBeVisible();
}

test.describe("the installation-id file", () => {
  test.setTimeout(60_000);
  let deployment: Deployment;

  test.beforeEach(() => {
    deployment = new Deployment();
  });
  test.afterEach(async () => {
    await deployment.close();
  });

  test("a first start imports it as one connection, and a restart adds none and keeps the same installation's token", async ({ page }) => {
    await deployment.start();
    await expectBothFactories(page, deployment.url);
    const connections = await deployment.seed.connections();
    expect(connections).toEqual([expect.objectContaining({ kind: "github", installation_id: INSTALLATION_ID, account_name: "e2e-account" })]);
    await expect.poll(() => deployment.tokenInstallations()).toEqual([INSTALLATION_ID]);

    await deployment.stop();
    await deployment.start();

    expect(await deployment.seed.connections()).toEqual(connections);
    await expect.poll(() => deployment.tokenInstallations()).toEqual([INSTALLATION_ID, INSTALLATION_ID]);
  });

  test("without it, the factory starts, serves the dashboard and holds no connection", async ({ page }) => {
    await deployment.start({ installationFile: false });
    await expectBothFactories(page, deployment.url);
    expect(await deployment.seed.connections()).toEqual([]);
    expect(deployment.tokenInstallations()).toEqual([]);
  });

  test("a failed account-name lookup does not stop the start and leaves the name unset", async ({ page }) => {
    await deployment.start({ accountLookup: "fail" });
    await expectBothFactories(page, deployment.url);
    expect(await deployment.seed.connections()).toEqual([expect.objectContaining({ installation_id: INSTALLATION_ID, account_name: null })]);
    await expect.poll(() => deployment.tokenInstallations()).toEqual([INSTALLATION_ID]);
  });
});
