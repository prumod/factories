/**
 * The owner's return from GitHub's install page (src/dashboard.ts, /auth/github-app/setup and the
 * sign-in callback) over HTTP: the draft is single-use, so every outcome of the return, a refusal
 * included, leaves it taken. The GitHub fake and the stores are fakes; no browser runs.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { load } from "../src/config.js";
import { createConnector } from "../src/connections.js";
import type { Connector } from "../src/connections.js";
import { snapshotDefinition } from "../src/dashboard-definition.js";
import { serveDashboard } from "../src/dashboard.js";
import type { DashboardSettings } from "../src/dashboard.js";
import type { GitHubApp } from "../src/github-app.js";
import { Redactor } from "../src/redact.js";
import { startGitHubFake } from "./e2e/github-fake.js";
import type { FakeWorld } from "./e2e/github-fake.js";
import { MemDb } from "./fakes.js";
import { REDACTION, tmpPath } from "./helpers.js";
import type { HttpFake } from "./httpfake.js";
import { ENGINE_DEF } from "./engine-definition.js";

const APP = { clientId: "Iv23client", clientSecret: "client-secret-value" };
const SESSION_SECRET = "session-secret-0123456789abcdef0123456789";
const INSTALLATION = 4242;

let github: HttpFake;
let server: Server;
let base: string;
let worldFile: string;
let registry: MemDb;
let connector: Connector;

/** What GitHub holds: the owner "ada" can access the installation, unless the listing fails. */
const setWorld = (world: FakeWorld) => writeFileSync(worldFile, JSON.stringify(world));

beforeEach(async () => {
  const dataDir = tmpPath();
  worldFile = join(dataDir, "github-world.json");
  setWorld({ installations: { [String(INSTALLATION)]: [] }, accounts: { [String(INSTALLATION)]: { name: "example-org", owners: ["ada"] } } });
  github = await startGitHubFake(
    APP,
    [
      { login: "ada", name: "Ada" },
      { login: "bob", name: "Bob" },
    ],
    undefined,
    { worldFile, dataDir },
  );
  const probe = createServer();
  await new Promise<void>((r) => { probe.listen(0, "127.0.0.1", r); });
  const port = (probe.address() as { port: number }).port;
  await new Promise((r) => { probe.close(r); });
  base = `http://127.0.0.1:${port}`;
  const staticDir = tmpPath();
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, "_shell.html"), "<!doctype html><title>shell</title>");
  const settings: DashboardSettings = {
    factories: [
      {
        name: "f",
        redactor: new Redactor(REDACTION),
        definition: Object.assign(load(ENGINE_DEF), { workers: new Map(), automations: new Map(), skills: [], sandboxSecrets: [] }),
        definitionFiles: snapshotDefinition(load(ENGINE_DEF), (t) => t),
      },
    ],
    publicUrl: base,
    allowedLogin: "Ada",
    clientId: APP.clientId,
    clientSecret: APP.clientSecret,
    sessionSecret: SESSION_SECRET,
    githubWebUrl: github.url,
    githubApiUrl: github.url,
    staticDir,
    githubAppId: null,
    notifierConfigured: false,
    dataDir,
    transcriptLimitBytes: 4096,
  };
  registry = new MemDb();
  const app = { slug: async () => "example-app", accountName: async () => "example-org" } as unknown as GitHubApp;
  connector = createConnector({ db: registry, app, webUrl: github.url });
  const access = new MemDb();
  const db = {
    listRuns: async () => [],
    getRun: async () => null,
    states: async () => [],
    stepsForRun: async () => [],
    effectsForRun: async () => [],
    recentSteps: async () => [],
    attachmentsForRun: async () => [],
    stakeSchedules: async () => [],
    stakeGradeHistory: async () => [],
    runThreads: async () => [],
    runThread: async () => null,
    runThreadById: async () => null,
    runThreadOfRun: async () => null,
    getOrCreateRunThread: async () => null,
    accessRequests: () => access.accessRequests(),
    accessRequest: (login: string) => access.accessRequest(login),
    recordAccessRequest: (user: { login: string; name: string; avatar_url: string }) => access.recordAccessRequest(user),
    decideAccessRequest: (login: string, decision: "approved" | "denied") => access.decideAccessRequest(login, decision),
  };
  const refuse = async (): Promise<never> => {
    throw new Error("no operator actions in these tests");
  };
  const actions = { answerRun: refuse, approveRun: refuse, requestChangesRun: refuse, routeRun: refuse, replyRun: refuse, retryRun: refuse, stopRun: refuse, continueRun: refuse, cancelRun: refuse, restartRun: refuse, rewindRun: refuse, rerunRun: refuse };
  server = await serveDashboard(settings, { db, actions, connector }, port, "127.0.0.1");
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => { server.close(r); });
  await github.stop();
});

/** The owner's return from the install page for a draft started for `draftOwner`, signing in as `login`: where the dashboard sends the browser, and the draft's id. */
async function returnFromInstallPage(draftOwner: string, login: string, installation = INSTALLATION): Promise<{ location: string; id: string }> {
  const id = new URL(await connector.start(draftOwner)).searchParams.get("state")!;
  const setup = await fetch(`${base}/auth/github-app/setup?installation_id=${installation}&state=${encodeURIComponent(id)}`, { redirect: "manual" });
  const signinCookie = setup.headers.getSetCookie()[0]!.split(";")[0]!;
  const authorize = new URL(setup.headers.get("location")!);
  const grant = new URL(`${github.url}/login/oauth/authorize/grant`);
  for (const k of ["client_id", "redirect_uri", "state"]) grant.searchParams.set(k, authorize.searchParams.get(k)!);
  grant.searchParams.set("login", login);
  const callbackUrl = (await fetch(grant, { redirect: "manual" })).headers.get("location")!;
  const callback = await fetch(callbackUrl, { redirect: "manual", headers: { Cookie: signinCookie } });
  return { location: callback.headers.get("location")!, id };
}

describe("the return from GitHub's install page: the draft is taken before any refusal", () => {
  test("a connection is stored and the draft is gone", async () => {
    const { location, id } = await returnFromInstallPage("ada", "ada");

    expect(location).toBe("/runs?connect=done");
    expect(await registry.codeHostConnections()).toEqual([expect.objectContaining({ installation_id: INSTALLATION })]);
    expect(await connector.takeDraft(id)).toBeNull();
  });

  test("a sign-in as another login than the draft's owner is refused, stores nothing and leaves no draft", async () => {
    const { location, id } = await returnFromInstallPage("bob", "ada");

    expect(location).toBe("/runs?connect=refused");
    expect(await registry.codeHostConnections()).toEqual([]);
    expect(await connector.takeDraft(id)).toBeNull();
  });

  test("a GitHub error on the owner's installation list ends in an error, stores nothing and leaves no draft", async () => {
    setWorld({ userInstallationsFail: true });

    const { location, id } = await returnFromInstallPage("ada", "ada");

    expect(location).toBe("/runs?connect=error");
    expect(await registry.codeHostConnections()).toEqual([]);
    expect(await connector.takeDraft(id)).toBeNull();
  });

  test("an installation the owner cannot access is refused, stores nothing and leaves no draft", async () => {
    const { location, id } = await returnFromInstallPage("ada", "ada", 999);

    expect(location).toBe("/runs?connect=refused");
    expect(await registry.codeHostConnections()).toEqual([]);
    expect(await connector.takeDraft(id)).toBeNull();
  });
});
