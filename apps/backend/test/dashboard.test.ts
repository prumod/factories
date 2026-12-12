/**
 * Dashboard sign-in (src/dashboard.ts) over HTTP: the OAuth state, the session cookie's flags and
 * signature, expiry, the redirect after sign-in and the settings it reads from the deployment.
 * The browser-level behaviour is covered by the Playwright suite (apps/browser/e2e).
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { load, SCHEDULER_DEFAULTS } from "../src/config.js";
import type { Config, SchedulerSettings } from "../src/config.js";
import { snapshotDefinition } from "../src/dashboard-definition.js";
import { createDashboardApp, dashboardFromDeployment, safeNext, SESSION_TTL_S } from "../src/dashboard.js";
import type { DashboardSettings } from "../src/dashboard.js";
import type { Run, RunState, StakeAttachment, StakeGradeEntry, StakeScheduleRow, Step } from "../src/db.js";
import { RunActionError } from "../src/engine.js";
import { Redactor } from "../src/redact.js";
import { stakeContentHash } from "../src/stakes.js";
import type { Stake } from "../src/stakes.js";
import { startGitHubFake } from "./e2e/github-fake.js";
import { MemDb } from "./fakes.js";
import { listenFirst, tmpPath, REDACTION } from "./helpers.js";
import type { HttpFake } from "./httpfake.js";
import { ENGINE_DEF } from "./engine-definition.js";

const APP = { clientId: "Iv23client", clientSecret: "client-secret-value" };
const SESSION_SECRET = "session-secret-0123456789abcdef0123456789";
const TRANSCRIPT_LIMIT = 4096;
/** A step row that no Orchestrator restart re-attached (the column Postgres fills). */
const NO_REATTACHES: Array<Date> = [];

let github: HttpFake;
let server: Server;
let base: string;
let stderr: Array<string>;
let dataDir: string;
/** The definition the dashboard serves for the factory `f`. */
let served: Config;
/** Calls the rewind and rerun stubs received, and the refusal they throw (null: they succeed). */
let stepCalls: Array<Array<unknown>> = [];
let stepRefusal: RunActionError | null = null;
/** Calls the restart stub received: run id, state_seq gate, Workspace. */
let restartCalls: Array<Array<unknown>> = [];
/** What the dashboard's database holds: one run, its steps/attachments, and stake schedules/history. */
let stored: {
  run: Run | null;
  states: Array<RunState>;
  steps: Array<Step>;
  attachments: Array<StakeAttachment>;
  schedules: Array<StakeScheduleRow>;
  grades: Array<StakeGradeEntry>;
  stakes: Map<string, Stake>;
  scheduler: SchedulerSettings;
  access: MemDb;
};

beforeEach(async () => {
  github = await startGitHubFake(APP, [
    { login: "ada", name: "Ada" },
    { login: "bob", name: "Bob" },
    { login: "mallory", name: "Mallory" },
  ]);
  // The public URL must be known before the app is built: listen first, then build it.
  const listening = await listenFirst();
  ({ server, base } = listening);
  const staticDir = tmpPath();
  writeFileSync(join(staticDir, "_shell.html"), "<!doctype html><title>shell</title>");
  stored = {
    run: null,
    states: [],
    steps: [],
    attachments: [],
    schedules: [],
    grades: [],
    stakes: new Map(),
    scheduler: { ...SCHEDULER_DEFAULTS },
    access: new MemDb(),
  };
  const def = (served = Object.assign(load(ENGINE_DEF), {
    workers: new Map(),
    automations: new Map(),
    skills: [],
    sandboxSecrets: [],
  }));
  Object.defineProperties(def, {
    stakes: { get: () => stored.stakes },
    scheduler: { get: () => stored.scheduler },
  });
  const settings: DashboardSettings = {
    factories: [
      {
        name: "f",
        redactor: new Redactor(REDACTION),
        definition: def,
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
    dataDir: (dataDir = tmpPath()),
    transcriptLimitBytes: TRANSCRIPT_LIMIT,
  };
  const db = {
    listRuns: async () => (stored.run ? [stored.run] : []),
    getRun: async (id: string) => (stored.run?.id === id ? stored.run : null),
    states: async () => stored.states,
    stepsForRun: async (id: string) => stored.steps.filter((s) => s.run_id === id),
    eventsForRun: async () => [],
    recentSteps: async () => [],
    attachmentsForRun: async (id: string) => stored.attachments.filter((a) => a.run_id === id),
    stakeSchedules: async (factory: string) => stored.schedules.filter((s) => s.factory === factory),
    stakeGradeHistory: async (factory: string) => stored.grades.filter(() => factory === "f"),
    followUps: async () => [],
    runThreads: async () => [],
    runThread: async () => null,
    runThreadById: async () => null,
    runThreadOfRun: async () => null,
    getOrCreateRunThread: async () => null,
    accessRequests: () => stored.access.accessRequests(),
    accessRequest: (login: string) => stored.access.accessRequest(login),
    recordAccessRequest: (user: { login: string; name: string; avatar_url: string }) =>
      stored.access.recordAccessRequest(user),
    decideAccessRequest: (login: string, decision: "approved" | "denied") =>
      stored.access.decideAccessRequest(login, decision),
  };
  const refuse = async (): Promise<never> => {
    throw new Error("no operator actions in these tests");
  };
  stepCalls = [];
  stepRefusal = null;
  restartCalls = [];
  const stepAction =
    (kind: "rewind" | "rerun") => async (id: string, step: string, stateSeq?: number, revert?: boolean) => {
      stepCalls.push([kind, id, step, stateSeq, revert]);
      if (stepRefusal) throw stepRefusal;
      return { run: stored.run! };
    };
  listening.handle(
    createDashboardApp(settings, {
      db,
      actions: {
        createOperatorRun: refuse,
        sendFollowUp: refuse,
        decideFollowUp: refuse,
        answerRun: refuse,
        approveRun: async () => ({ run: stored.run! }),
        declineRun: refuse,
        requestChangesRun: refuse,
        routeRun: refuse,
        replyRun: refuse,
        retryRun: refuse,
        stopRun: refuse,
        continueRun: refuse,
        cancelRun: refuse,
        restartRun: async (id: string, stateSeq?: number, workspace?: string) => {
          restartCalls.push([id, stateSeq, workspace]);
          return { run: stored.run! };
        },
        rewindRun: stepAction("rewind"),
        rerunRun: stepAction("rerun"),
      },
    }),
  );
  stderr = [];
  const write = process.stderr.write.bind(process.stderr);
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: any, ...rest: Array<any>) => {
    stderr.push(String(chunk));
    return write(chunk, ...rest);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((r) => {
    server.close(r);
  });
  await github.stop();
});

const get = (path: string, cookie = "") =>
  fetch(base + path, { redirect: "manual", headers: cookie ? { Cookie: cookie } : {} });
/** name=value of each Set-Cookie header. */
const cookies = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]!);

/** Start sign-in, pass GitHub's page as `login`, and return the callback's response and the sign-in cookie. */
async function signIn(
  login: string,
  next = "/runs",
): Promise<{ callback: Response; signinCookie: string; callbackUrl: URL }> {
  const start = await get(`/auth/signin?next=${encodeURIComponent(next)}`);
  expect(start.status).toBe(302);
  const signinCookie = cookies(start)[0]!;
  const authorize = new URL(start.headers.get("location")!);
  const grant = new URL(`${github.url}/login/oauth/authorize/grant`);
  for (const k of ["client_id", "redirect_uri", "state"]) grant.searchParams.set(k, authorize.searchParams.get(k)!);
  grant.searchParams.set("login", login);
  const callbackUrl = new URL((await fetch(grant, { redirect: "manual" })).headers.get("location")!);
  const callback = await fetch(callbackUrl, { redirect: "manual", headers: { Cookie: signinCookie } });
  return { callback, signinCookie, callbackUrl };
}

describe("sign-in", () => {
  test("sends the browser to GitHub with the App's client id, the public callback URL and a fresh state", async () => {
    const r = await get("/auth/signin?next=/runs");
    const to = new URL(r.headers.get("location")!);
    expect(to.origin + to.pathname).toBe(`${github.url}/login/oauth/authorize`);
    expect(to.searchParams.get("client_id")).toBe(APP.clientId);
    expect(to.searchParams.get("redirect_uri")).toBe(`${base}/auth/callback`);
    expect(to.searchParams.get("state")!.length).toBeGreaterThanOrEqual(32);
    const again = new URL((await get("/auth/signin?next=/runs")).headers.get("location")!);
    expect(again.searchParams.get("state")).not.toBe(to.searchParams.get("state"));
    const [header] = r.headers.getSetCookie();
    expect(header).toMatch(/^__Host-factory_signin=/);
    expect(header).toMatch(/HttpOnly/);
    expect(header).toMatch(/Secure/);
    expect(header).toMatch(/SameSite=Lax/);
  });

  test("the allowed login gets a signed, HTTP-only, Secure, SameSite=Strict session and goes back to `next`", async () => {
    const { callback } = await signIn("ada", "/runs?state=open#top");
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/runs?state=open#top");
    const session = callback.headers.getSetCookie().find((c) => c.startsWith("__Host-factory_session="))!;
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/Secure/);
    expect(session).toMatch(/SameSite=Strict/);
    expect(session).toMatch(/Path=\//);
    expect(session).toMatch(new RegExp(`Max-Age=${SESSION_TTL_S}`));
    const me = await get("/api/dashboard/me", session.split(";")[0]);
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({
      login: "ada",
      name: "Ada",
      avatarUrl: `${github.url}/avatars/ada.png`,
      role: "owner",
    });
  });

  test("lists the factories; a factory's screens answer under its name, and 404 for a factory it does not run", async () => {
    const { callback } = await signIn("ada");
    const session = cookies(callback).find((c) => c.startsWith("__Host-factory_session="))!;
    expect(await (await get("/api/dashboard/factories", session)).json()).toEqual({
      factories: [{ name: "f" }],
      registrations: [],
    });
    for (const screen of ["workers", "automations", "stakes", "settings", "definition"]) {
      expect((await get(`/api/dashboard/factories/f/${screen}`, session)).status, screen).toBe(200);
      expect(await (await get(`/api/dashboard/factories/nope/${screen}`, session)).json()).toEqual({
        error: "no such factory",
      });
    }
    expect((await get("/api/dashboard/factories")).status).toBe(401);
  });

  test("a non-owner who signs in becomes a pending request, goes to awaiting-approval, and creates no second request on retry", async () => {
    const first = await signIn("mallory");
    expect(first.callback.headers.get("location")).toBe("/awaiting-approval");
    expect(first.callback.headers.getSetCookie().some((c) => c.startsWith("__Host-factory_session="))).toBe(false);

    const second = await signIn("mallory");
    expect(second.callback.headers.get("location")).toBe("/awaiting-approval");
    expect(await stored.access.accessRequests()).toEqual([
      expect.objectContaining({ login: "mallory", status: "pending" }),
    ]);
  });

  test("a denied user goes to not-allowed and gets no session", async () => {
    await stored.access.recordAccessRequest({ login: "mallory", name: "Mallory", avatar_url: "" });
    await stored.access.decideAccessRequest("mallory", "denied");

    const { callback } = await signIn("mallory");
    expect(callback.headers.get("location")).toBe("/not-allowed");
    expect(callback.headers.getSetCookie().some((c) => c.startsWith("__Host-factory_session="))).toBe(false);
  });

  test("an approved member gets a session with role member, and the owner cannot be locked out by access_requests", async () => {
    await stored.access.recordAccessRequest({ login: "bob", name: "Bob", avatar_url: "" });
    await stored.access.decideAccessRequest("bob", "approved");
    // Even if a denied row exists for the owner's login, the owner can still sign in.
    await stored.access.recordAccessRequest({ login: "ada", name: "Ada", avatar_url: "" });
    await stored.access.decideAccessRequest("ada", "denied");

    const bob = await signIn("bob", "/runs");
    expect(bob.callback.status).toBe(302);
    expect(bob.callback.headers.get("location")).toBe("/runs");
    const bobSession = cookies(bob.callback).find((c) => c.startsWith("__Host-factory_session="))!;
    expect(await (await get("/api/dashboard/me", bobSession)).json()).toEqual({
      login: "bob",
      name: "Bob",
      avatarUrl: `${github.url}/avatars/bob.png`,
      role: "member",
    });

    const ada = await signIn("ada", "/runs");
    const adaSession = cookies(ada.callback).find((c) => c.startsWith("__Host-factory_session="))!;
    expect(await (await get("/api/dashboard/me", adaSession)).json()).toMatchObject({ login: "ada", role: "owner" });
  });

  test("a callback whose state does not match the sign-in cookie is refused", async () => {
    const start = await get("/auth/signin?next=/runs");
    const other = await get("/auth/signin?next=/runs"); // another browser's sign-in
    const state = new URL(other.headers.get("location")!).searchParams.get("state")!;
    const r = await get(`/auth/callback?code=x&state=${encodeURIComponent(state)}`, cookies(start)[0]);
    expect(r.status).toBe(400);
    expect(r.headers.getSetCookie().some((c) => c.startsWith("__Host-factory_session="))).toBe(false);
  });

  test("a session cookie's value in the sign-in cookie is refused", async () => {
    const { callback, callbackUrl } = await signIn("ada");
    const session = cookies(callback).find((c) => c.startsWith("__Host-factory_session="))!;
    const value = session.slice(session.indexOf("=") + 1);
    const r = await get(callbackUrl.pathname + callbackUrl.search, `__Host-factory_signin=${value}`);
    expect(r.status).toBe(400);
  });

  test("a callback without the sign-in cookie is refused", async () => {
    const { callbackUrl } = await signIn("ada");
    const replay = await get(callbackUrl.pathname + callbackUrl.search);
    expect(replay.status).toBe(400);
  });

  test("an open redirect in `next` falls back to /", async () => {
    const { callback } = await signIn("ada", "https://evil.example/phish");
    expect(callback.headers.get("location")).toBe("/");
  });

  test("a `next` whose dot segments collapse to another host lands on this site", async () => {
    const { callback } = await signIn("ada", "/a/..//evil.com");
    const to = new URL(callback.headers.get("location")!, base);
    expect(to.origin).toBe(base);
  });

  test("a sign-in cookie's value in the session cookie is no session", async () => {
    const start = await get("/auth/signin?next=/runs");
    const value = cookies(start)[0]!.slice(cookies(start)[0]!.indexOf("=") + 1);
    expect((await get("/api/dashboard/me", `__Host-factory_session=${value}`)).status).toBe(401);
  });

  test("dashboard responses may not be framed by another site", async () => {
    const r = await get("/auth/signin?next=/runs");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    expect(r.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  });

  test("a tampered or expired session is no session", async () => {
    const { callback } = await signIn("ada");
    const session = cookies(callback).find((c) => c.startsWith("__Host-factory_session="))!;
    const [name, value] = [
      session.slice(0, session.indexOf("=")),
      decodeURIComponent(session.slice(session.indexOf("=") + 1)),
    ];
    const [payload, signature] = [value.slice(0, value.lastIndexOf(".")), value.slice(value.lastIndexOf(".") + 1)];
    const forged = Buffer.from(Buffer.from(payload, "base64url").toString().replace('"ada"', '"Ada"')).toString(
      "base64url",
    );
    expect((await get("/api/dashboard/me", `${name}=${encodeURIComponent(`${forged}.${signature}`)}`)).status).toBe(
      401,
    );

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + (SESSION_TTL_S + 1) * 1000);
    expect((await get("/api/dashboard/me", session)).status).toBe(401);
  });

  test("the client secret, the session secret and GitHub's user token never reach the logs", async () => {
    await signIn("ada");
    await signIn("mallory");
    const logs = stderr.join("");
    expect(logs).toContain("sign-in");
    expect(logs).not.toContain(APP.clientSecret);
    expect(logs).not.toContain(SESSION_SECRET);
    expect(logs).not.toMatch(/gho_/);
  });
});

/** A GitHub user token, as a script gets one (`gh auth token`): the fake's OAuth flow mints it. */
async function githubToken(login: string): Promise<string> {
  const grant = new URL(`${github.url}/login/oauth/authorize/grant`);
  grant.searchParams.set("redirect_uri", `${base}/auth/callback`);
  grant.searchParams.set("login", login);
  const code = new URL((await fetch(grant, { redirect: "manual" })).headers.get("location")!).searchParams.get("code")!;
  const r = await fetch(`${github.url}/login/oauth/access_token`, {
    method: "POST",
    body: JSON.stringify({
      client_id: APP.clientId,
      client_secret: APP.clientSecret,
      code,
      redirect_uri: `${base}/auth/callback`,
    }),
  });
  return ((await r.json()) as { access_token: string }).access_token;
}
const bearer = (path: string, token: string, init: RequestInit = {}) =>
  fetch(base + path, {
    redirect: "manual",
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  });

describe("a GitHub token as the credential of a script", () => {
  test("the owner's token reads a factory's automations, with the labels that trigger it", async () => {
    const r = await bearer("/api/dashboard/factories/f/automations", await githubToken("ada"));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ automations: [] });
  });

  test("an automation's filters show the values they match, whether written as a list or as in and not_in", async () => {
    served.automations.set("auto", {
      instruction: "Start.",
      triggers: [
        {
          provider: "github",
          event: "issue_labeled",
          filter: { repos: { in: ["acme/api"] }, labels: { in: ["go"], not_in: ["blocked"] }, assignees: ["dev"] },
        },
      ],
    });
    const r = await bearer("/api/dashboard/factories/f/automations", await githubToken("ada"));
    expect((await r.json()).automations[0].filter).toEqual({
      repositories: ["acme/api"],
      assignees: ["dev"],
      labels: ["go"],
      authors: [],
      exclude: { repositories: [], assignees: [], labels: ["blocked"], authors: [] },
    });
  });

  test("an exclusion-only filter shows as exclusions, not as no filter", async () => {
    served.automations.set("auto", {
      instruction: "Start.",
      triggers: [
        {
          provider: "github",
          event: "issue_commented",
          filter: {
            repos: { not_in: ["acme/old"] },
            authors: { not_in: ["mallory"] },
            labels: { not_in: ["blocked"] },
          },
        },
      ],
    });
    const r = await bearer("/api/dashboard/factories/f/automations", await githubToken("ada"));
    expect((await r.json()).automations[0].filter).toEqual({
      repositories: [],
      assignees: [],
      labels: [],
      authors: [],
      exclude: { repositories: ["acme/old"], assignees: [], labels: ["blocked"], authors: ["mallory"] },
    });
  });

  test("an approved member's token reads, and says who it is", async () => {
    await stored.access.recordAccessRequest({ login: "bob", name: "Bob", avatar_url: "" });
    await stored.access.decideAccessRequest("bob", "approved");
    const r = await bearer("/api/dashboard/me", await githubToken("bob"));
    expect(await r.json()).toMatchObject({ login: "bob", role: "member" });
  });

  test("the token of a user nobody approved, a denied user, and a token GitHub does not know get 401", async () => {
    await stored.access.recordAccessRequest({ login: "bob", name: "Bob", avatar_url: "" });
    await stored.access.decideAccessRequest("bob", "denied");
    for (const token of [await githubToken("mallory"), await githubToken("bob"), "gho_unknown"]) {
      expect((await bearer("/api/dashboard/factories", token)).status).toBe(401);
    }
    expect((await get("/api/dashboard/factories")).status).toBe(401);
  });

  test("a token does not authorize a change: an operator action with the owner's token gets 401", async () => {
    const r = await bearer("/api/dashboard/runs/any/restart", await githubToken("ada"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(r.status).toBe(401);
  });
});

describe("sign-out", () => {
  const post = (origin: string, cookie: string) =>
    fetch(`${base}/auth/signout`, {
      method: "POST",
      redirect: "manual",
      headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
    });

  test("clears the session cookie and shows the signed-out page", async () => {
    const { callback } = await signIn("ada");
    const session = cookies(callback).find((c) => c.startsWith("__Host-factory_session="))!;
    const r = await post(base, session);
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("/signed-out");
    expect(r.headers.getSetCookie().find((c) => c.startsWith("__Host-factory_session="))).toMatch(/Max-Age=0/);
  });

  test("refuses a form posted from another site", async () => {
    const { callback } = await signIn("ada");
    const session = cookies(callback).find((c) => c.startsWith("__Host-factory_session="))!;
    expect((await post("https://evil.example", session)).status).toBe(403);
  });
});

describe("a try's transcript", () => {
  /** A run with one step that recorded `transcripts`; returns the signed-in session cookie. */
  async function runWithStep(transcripts: Array<string>): Promise<string> {
    stored.run = { id: "run-1" } as Run;
    stored.steps = [{ id: "step-1", run_id: "run-1", transcripts, reattaches: NO_REATTACHES } as Step];
    const { callback } = await signIn("ada");
    return cookies(callback).find((c) => c.startsWith("__Host-factory_session="))!;
  }
  const dir = () => join(dataDir, "runs", "run-1", "transcripts");

  test("needs a session", async () => {
    await runWithStep([]);
    expect((await get("/api/dashboard/runs/run-1/tries/step-1/transcript")).status).toBe(401);
  });

  test("returns the recorded transcript and stderr byte for byte, and 404 for a try the run does not have", async () => {
    mkdirSync(dir(), { recursive: true });
    const lines =
      '{"type":"assistant","message":{"content":[{"type":"text","text":"tok [REDACTED]  é\\t"}]}}\nnot json\n';
    writeFileSync(join(dir(), "step-1-implementer.jsonl"), lines);
    writeFileSync(join(dir(), "step-1-implementer.stderr.txt"), "boom\n");
    const session = await runWithStep([
      join(dir(), "step-1-implementer.jsonl"),
      join(dir(), "step-1-implementer.stderr.txt"),
    ]);
    const r = await get("/api/dashboard/runs/run-1/tries/step-1/transcript", session);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ transcript: lines, stderr: "boom\n", lineCount: 2 });
    expect((await get("/api/dashboard/runs/run-1/tries/step-2/transcript", session)).status).toBe(404);
    expect((await get("/api/dashboard/runs/run-2/tries/step-1/transcript", session)).status).toBe(404);
  });

  test("refuses a transcript over the size limit, with a message that says so", async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(join(dir(), "step-1-implementer.jsonl"), "x".repeat(TRANSCRIPT_LIMIT + 1));
    const session = await runWithStep([join(dir(), "step-1-implementer.jsonl")]);
    const r = await get("/api/dashboard/runs/run-1/tries/step-1/transcript", session);
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: string }).error).toMatch(/too large to show/);
  });

  test("a try of another run is not served through this run", async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(join(dir(), "step-1-implementer.jsonl"), "{}\n");
    const session = await runWithStep([join(dir(), "step-1-implementer.jsonl")]);
    stored.steps.push({
      id: "step-9",
      run_id: "run-2",
      transcripts: [join(dir(), "step-1-implementer.jsonl")],
    } as Step);
    expect((await get("/api/dashboard/runs/run-1/tries/step-9/transcript", session)).status).toBe(404);
  });

  test("serves no recorded path that leads out of the run's transcripts directory through a symlink", async () => {
    const outside = join(dataDir, "secret.jsonl");
    writeFileSync(outside, "secret\n");
    mkdirSync(dir(), { recursive: true });
    symlinkSync(outside, join(dir(), "step-1-implementer.jsonl"));
    const session = await runWithStep([join(dir(), "step-1-implementer.jsonl")]);
    const r = await get("/api/dashboard/runs/run-1/tries/step-1/transcript", session);
    expect(await r.json()).toEqual({ transcript: null, stderr: null, events: [], lineCount: 0 });
  });

  test("serves no recorded path outside the run's transcripts directory", async () => {
    const outside = join(dataDir, "secret.jsonl");
    writeFileSync(outside, "secret\n");
    mkdirSync(join(dataDir, "runs", "run-2", "transcripts"), { recursive: true });
    const otherRun = join(dataDir, "runs", "run-2", "transcripts", "step-9-implementer.jsonl");
    writeFileSync(otherRun, "other run\n");
    const session = await runWithStep([outside, otherRun, join(dir(), "..", "..", "..", "secret.jsonl")]);
    const r = await get("/api/dashboard/runs/run-1/tries/step-1/transcript", session);
    expect(await r.json()).toEqual({ transcript: null, stderr: null, events: [], lineCount: 0 });
  });
});

describe("the run detail", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 19, 10, minute));
  const jsonl = (lines: Array<unknown>) =>
    lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n";

  /** A run with one IMPLEMENT try that stored `transcript`; returns the signed-in session cookie. */
  async function seedTry(transcript: string, provider?: Step["provider"]): Promise<string> {
    const dir = join(dataDir, "runs", "run-1", "transcripts");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "step-1-implementer.jsonl");
    writeFileSync(path, transcript);
    stored.run = {
      id: "run-1",
      factory: "f",
      issue_ref: "acme/app#7",
      ticket: { repo: "acme/app", number: 7, title: "Export", url: "https://github.com/acme/app/issues/7" },
      state: "implement",
      state_entered_at: at(0),
      fix_attempts: 0,
      branch: null,
      pr: null,
      created_at: at(0),
      updated_at: at(0),
    } as unknown as Run;
    stored.states = [{ state: "implement", at: at(0), reason: "plan ready", attempt: 1 }];
    // A step from before the provider column has none.
    stored.steps = [
      {
        id: "step-1",
        run_id: "run-1",
        state: "implement",
        try: 1,
        role: "implementer",
        model: "m",
        ...(provider ? { provider } : {}),
        status: "succeeded",
        created_at: at(0),
        started_at: at(0),
        finished_at: at(1),
        outcome: null,
        error: null,
        transcripts: [path],
        reattaches: NO_REATTACHES,
      } as Step,
    ];
    const { callback } = await signIn("ada");
    return cookies(callback).find((c) => c.startsWith("__Host-factory_session="))!;
  }

  /** The tool calls the try's run detail reports. */
  async function toolCallsOf(transcript: string, provider?: Step["provider"]) {
    const session = await seedTry(transcript, provider);
    const detail = await (await get("/api/dashboard/runs/run-1", session)).json();
    return detail.phases[0].workers[0].tries[0].toolCalls;
  }

  /** The try's transcript response. */
  async function responseOf(transcript: string, provider?: Step["provider"]) {
    const session = await seedTry(transcript, provider);
    const r = await get("/api/dashboard/runs/run-1/tries/step-1/transcript", session);
    expect(r.status).toBe(200);
    return await r.json();
  }

  const claudeCall = (id: string, name: string, input: unknown, parent?: string) => ({
    type: "assistant",
    parent_tool_use_id: parent ?? null,
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
  const claudeResult = (id: string, fields: Record<string, unknown> = {}, output?: unknown) => ({
    type: "user",
    ...(output ? { tool_use_result: output } : {}),
    message: { content: [{ type: "tool_result", tool_use_id: id, content: "out", ...fields }] },
  });
  const CLAUDE = [
    { type: "system", subtype: "init", model: "claude-opus-5-5" },
    claudeCall("t1", "Edit", { file_path: "/workspace/repo/src/export.ts" }),
    claudeResult("t1"),
    claudeCall("t2", "Task", { subagent_type: "Explore", description: "Find the exporter" }),
    claudeCall("t3", "Bash", { command: "npm test" }, "t2"),
    claudeResult("t3", { is_error: true }),
    claudeResult("t2", {}, { totalDurationMs: 4000 }),
    { type: "result", subtype: "success", result: "done" },
  ];
  const CLAUDE_TICKS = {
    lines: 8,
    calls: [
      { label: "Edit: src/export.ts", line: 1, failed: false },
      { label: "Task: Find the exporter", line: 3, failed: false },
    ],
    subagents: [
      {
        id: "t2",
        type: "Explore",
        description: "Find the exporter",
        line: 3,
        endLine: 6,
        durationMs: 4000,
        failed: false,
        calls: [{ label: "Bash: npm test", line: 4, failed: true }],
      },
    ],
  };

  const update = (
    step_index: number,
    state: string,
    step_type: string,
    fields: Record<string, unknown> = {},
    conversation_id = "main",
  ) => ({
    event: "step_update",
    conversation_id,
    step_update: { conversation_id, step_index, state, step_type, ...fields },
  });
  const bash = { name: "run_command", parameters: { command: "npm test" } };
  const grep = { name: "grep_search", parameters: { pattern: "export" } };
  const worker = {
    subagents: [
      {
        type_name: "researcher",
        role: "research",
        initial_prompt: "Find the exporter\nand report back",
        conversation_id: "child",
      },
    ],
  };
  const AGY = jsonl([
    { event: "init", conversation_id: "main", init: { model: "gemini-4-neon-medium" } },
    update(0, "ACTIVE", "agent_response", { text_delta: "Running the tests." }),
    update(1, "ACTIVE", "tool", { tool_name: "run_command", tool_info: bash }),
    update(1, "ERROR", "tool", {
      tool_name: "run_command",
      duration_seconds: 1.5,
      tool_info: { ...bash, output: "1 failing", error: { type: "exit", message: "exit 1" } },
    }),
    update(2, "ACTIVE", "subagent", { subagent_info: worker }),
    update(0, "DONE", "tool", { tool_name: "grep_search", tool_info: { ...grep, output: "src/export.ts" } }, "child"),
    update(2, "DONE", "subagent", { duration_seconds: 4, subagent_info: worker }),
    { event: "result", conversation_id: "main", result: { status: "SUCCESS", response: "done" } },
  ]);

  test("a Claude transcript gives its ticks and subagents", async () => {
    expect(await toolCallsOf(jsonl(CLAUDE), "claude")).toEqual(CLAUDE_TICKS);
  });

  test("the timeline marks only the step states as ones Rewind and Rerun can target", async () => {
    const session = await seedTry("");
    stored.states = [
      { state: "triage", at: at(0), reason: "triage accepted", attempt: 1 },
      { state: "AWAIT_PLAN_APPROVAL", at: at(1), reason: "plan ready", attempt: 1 },
      { state: "implement", at: at(2), reason: "plan approved", attempt: 1 },
    ] as typeof stored.states;
    const detail = await (await get("/api/dashboard/runs/run-1", session)).json();
    // result verification: the run detail's phases carry the step flag for each state.
    expect(detail.phases.map((p: any) => [p.state, p.step])).toEqual([
      ["triage", true],
      ["AWAIT_PLAN_APPROVAL", false],
      ["implement", true],
    ]);
  });

  test("a step with no stored provider reads as Claude", async () => {
    expect(await toolCallsOf(jsonl(CLAUDE))).toEqual(CLAUDE_TICKS);
  });

  test("a raw U+2028 inside a JSON string does not move a tick", async () => {
    const withSeparator = CLAUDE.map((l, i) => (i === 2 ? claudeResult("t1", { content: "before after" }) : l));
    const text = jsonl(withSeparator);
    expect(text).toContain(" ");
    expect(await toolCallsOf(text, "claude")).toEqual(CLAUDE_TICKS);
  });

  test("an agy transcript gives its ticks and subagents", async () => {
    expect(await toolCallsOf(AGY, "agy")).toEqual({
      lines: 8,
      calls: [
        { label: "run_command: npm test", line: 2, failed: true },
        { label: "subagent: Find the exporter", line: 4, failed: false },
      ],
      subagents: [
        {
          id: expect.any(String),
          type: "researcher",
          description: "Find the exporter",
          line: 4,
          endLine: 6,
          durationMs: 4000,
          failed: false,
          calls: [{ label: "grep_search: export", line: 5, failed: false }],
        },
      ],
    });
  });

  test("an agy subagent's own result line is its activity: one call, and no finish for the agent", async () => {
    const transcript = jsonl([
      { event: "init", conversation_id: "main", init: { model: "gemini-4-neon-medium" } },
      update(0, "ACTIVE", "subagent", { subagent_info: worker }),
      { event: "init", conversation_id: "child", init: { model: "gemini-4-neon-medium" } },
      update(0, "DONE", "tool", { tool_name: "grep_search", tool_info: { ...grep, output: "src/export.ts" } }, "child"),
      { event: "result", conversation_id: "child", result: { status: "SUCCESS", response: "found it" } },
      update(0, "DONE", "subagent", { duration_seconds: 4, subagent_info: worker }),
      { event: "result", conversation_id: "main", result: { status: "SUCCESS", response: "done" } },
    ]);
    expect(await toolCallsOf(transcript, "agy")).toEqual({
      lines: 7,
      calls: [{ label: "subagent: Find the exporter", line: 1, failed: false }],
      subagents: [
        {
          id: expect.any(String),
          type: "researcher",
          description: "Find the exporter",
          line: 1,
          endLine: 5,
          durationMs: 4000,
          failed: false,
          calls: [{ label: "grep_search: export", line: 3, failed: false }],
        },
      ],
    });
    const { events } = await responseOf(transcript, "agy");
    expect(events).toMatchObject([
      {
        kind: "tool",
        name: "subagent",
        activity: [
          { kind: "tool", name: "grep_search" },
          { kind: "finish", text: "found it", line: 4 },
        ],
      },
      { kind: "finish", text: "done", line: 6 },
    ]);
  });

  test.each(["codex", "constructor"])(
    "a step with the unknown stored provider %s still reads as Claude",
    async (provider) => {
      expect(await toolCallsOf(jsonl(CLAUDE), provider as Step["provider"])).toEqual(CLAUDE_TICKS);
    },
  );

  const CLAUDE_EVENTS = jsonl([
    { type: "system", subtype: "init", model: "m" },
    { type: "assistant", message: { id: "turn-1", content: [{ type: "text", text: "First." }] } },
    { type: "assistant", message: { id: "turn-1", content: [{ type: "text", text: "Second." }] } },
    {
      ...claudeCall("t1", "Edit", { file_path: "/workspace/repo/src/export.ts" }),
      timestamp: "2026-11-19T10:00:00.000Z",
    },
    { ...claudeResult("t1"), timestamp: "2026-11-19T10:00:12.000Z" },
    claudeCall("t2", "Task", { subagent_type: "Explore", description: "Find the exporter" }),
    claudeCall("t3", "Bash", { command: "npm test" }, "t2"),
    claudeResult("t3", { is_error: true }),
    claudeResult("t2", {}, { totalDurationMs: 4000 }),
    { type: "result", num_turns: 3, duration_ms: 9000, total_cost_usd: 0.5, result: "done" },
  ]);
  const CLAUDE_RESPONSE = {
    transcript: CLAUDE_EVENTS,
    lineCount: 10,
    events: [
      { kind: "message", text: "First.\n\nSecond.", line: 1 },
      {
        kind: "tool",
        id: "t1",
        name: "Edit",
        summary: "src/export.ts",
        path: "src/export.ts",
        durationMs: 12_000,
        line: 3,
        subagent: null,
        result: { isError: false, line: 4 },
      },
      {
        kind: "tool",
        id: "t2",
        name: "Task",
        summary: "Find the exporter",
        durationMs: 4000,
        subagent: { type: "Explore", description: "Find the exporter" },
        activity: [{ kind: "tool", id: "t3", name: "Bash", summary: "npm test", result: { isError: true, line: 7 } }],
      },
      { kind: "finish", subtype: null, isError: false, turns: 3, durationMs: 9000, costUsd: 0.5, line: 9 },
    ],
  };

  test("the transcript response carries a Claude transcript's raw text and its events", async () => {
    expect(await responseOf(CLAUDE_EVENTS, "claude")).toMatchObject(CLAUDE_RESPONSE);
  });

  test("the transcript response reads a step with no stored provider as Claude", async () => {
    expect(await responseOf(CLAUDE_EVENTS)).toMatchObject(CLAUDE_RESPONSE);
  });

  test("the transcript response carries an agy transcript's events", async () => {
    expect(await responseOf(AGY, "agy")).toMatchObject({
      transcript: AGY,
      lineCount: 8,
      events: [
        { kind: "message", text: "Running the tests.", line: 1 },
        {
          kind: "tool",
          name: "run_command",
          summary: "npm test",
          durationMs: 1500,
          line: 2,
          result: { isError: true, line: 3 },
        },
        {
          kind: "tool",
          name: "subagent",
          subagent: { type: "researcher", description: "Find the exporter" },
          durationMs: 4000,
          activity: [{ kind: "tool", name: "grep_search", summary: "export", line: 5 }],
        },
        { kind: "finish", subtype: "SUCCESS", isError: false, line: 7 },
      ],
    });
  });

  test("a raw U+2028 inside a JSON string leaves the response's line count equal to the ticks' and the raw view's", async () => {
    const text = jsonl(CLAUDE.map((l, i) => (i === 2 ? claudeResult("t1", { content: "before after" }) : l)));
    expect(text).toContain(" ");
    const response = await responseOf(text, "claude");
    expect(response.lineCount).toBe(8);
    expect(response.transcript.split("\n").length - 1).toBe(8);
    expect(response.events[0]).toMatchObject({ kind: "tool", result: { text: "before after", line: 2 } });
    expect((await toolCallsOf(text, "claude")).lines).toBe(8);
  });

  test.each([
    [
      "claude",
      (text: string) => [
        { type: "assistant", message: { content: [{ type: "text", text }] } },
        { type: "result", subtype: "success", result: text },
      ],
    ],
    [
      "agy",
      (text: string) => [
        { event: "init", init: { model: "m" } },
        { event: "result", result: { status: "SUCCESS", response: text } },
      ],
    ],
  ] as const)(
    "a %s transcript of several sessions has a finish event for every result line",
    async (provider, session) => {
      const response = await responseOf(jsonl([...session("one"), ...session("two"), ...session("three")]), provider);
      expect(
        response.events.filter((e: { kind: string }) => e.kind === "finish").map((e: { line: number }) => e.line),
      ).toEqual([1, 3, 5]);
    },
  );

  test("the size limit applies to the stored file, not to the response with its events", async () => {
    const transcript = jsonl([
      claudeCall("t1", "Bash", { command: "x".repeat(TRANSCRIPT_LIMIT - 400) }),
      claudeResult("t1"),
    ]);
    expect(Buffer.byteLength(transcript)).toBeLessThanOrEqual(TRANSCRIPT_LIMIT);
    const response = await responseOf(transcript, "claude");
    expect(JSON.stringify(response).length).toBeGreaterThan(TRANSCRIPT_LIMIT);
    expect(response.events).toHaveLength(1);
  });
});

describe("the dashboard's listener", () => {
  test("serves neither the step API nor the health check", async () => {
    for (const path of ["/api/steps/status", "/healthz"]) {
      const r = await get(path);
      expect(r.status, path).toBe(404);
    }
    expect((await fetch(`${base}/api/steps/start`, { method: "POST", body: "{}" })).status).toBe(404);
  });

  test("answers any other page with the app's shell, and a missing asset with 404", async () => {
    expect(await (await get("/runs/42")).text()).toContain("<title>shell</title>");
    expect((await get("/assets/missing.js")).status).toBe(404);
  });
});

describe("safeNext", () => {
  const origin = "https://factory.example.test";
  test.each([
    ["/runs?state=open#x", "/runs?state=open#x"],
    ["/", "/"],
    [undefined, "/"],
    ["", "/"],
    ["runs", "/"],
    ["https://evil.example/", "/"],
    ["//evil.example/", "/"],
    [String.raw`/\evil.example/`, "/"],
    ["/\t/evil.example/", "/"],
    ["/auth/signout", "/"],
    ["/auth/signin?next=//evil.example", "/"],
    ["/.//evil.com", "/"],
    ["/..//evil.com", "/"],
    ["/a/..//evil.com", "/"],
    ["/%2e%2e//evil.com", "/"],
    [String.raw`/./\evil.com`, "/"],
  ])("%s -> %s", (next, expected) => {
    expect(safeNext(next, origin)).toBe(expected);
  });
});

describe("settings from the deployment", () => {
  function deployment(): { env: NodeJS.ProcessEnv; appDir: string } {
    const secrets = tmpPath();
    const appDir = join(tmpPath(), "github-app");
    mkdirSync(appDir);
    writeFileSync(join(appDir, "client-id"), "Iv23x\n");
    writeFileSync(join(appDir, "client-secret"), "s3cret\n");
    writeFileSync(join(secrets, "dashboard-session-secret"), `${"k".repeat(48)}\n`);
    return {
      env: {
        FACTORY_SECRETS_DIR: secrets,
        FACTORY_PUBLIC_URL: "https://factory.example.test/",
        FACTORY_DASHBOARD_LOGIN: "ada",
      },
      appDir,
    };
  }

  test("reads the App's OAuth client next to its other settings, and defaults GitHub's URLs", () => {
    const s = dashboardFromDeployment([load(ENGINE_DEF)], deployment());
    expect(s).toMatchObject({
      factories: [{ name: load(ENGINE_DEF).name }],
      publicUrl: "https://factory.example.test",
      allowedLogin: "ada",
      clientId: "Iv23x",
      clientSecret: "s3cret",
      githubWebUrl: "https://github.com",
      githubApiUrl: "https://api.github.com",
    });
  });

  test("names what is missing, never a value", () => {
    const dep = deployment();
    delete dep.env.FACTORY_DASHBOARD_LOGIN;
    writeFileSync(join(dep.env.FACTORY_SECRETS_DIR!, "dashboard-session-secret"), "short");
    const s = dashboardFromDeployment([load(ENGINE_DEF)], dep);
    expect(s).toEqual({ missing: ["FACTORY_DASHBOARD_LOGIN", expect.stringContaining("dashboard-session-secret")] });
    expect(JSON.stringify(s)).not.toContain("s3cret");
  });
});

describe("stakes and run attachments", () => {
  const SECRET = `ghp_${"Ab12Cd34Ef".repeat(4)}`;

  async function sessionCookie(): Promise<string> {
    const { callback } = await signIn("ada");
    return cookies(callback).find((c) => c.startsWith("__Host-factory_session="))!;
  }

  test("GET /api/dashboard/factories/:factory/stakes derives all 6 states, redacts text, and includes deleted stakes with grades", async () => {
    const due = (iso: string) => new Date(iso);
    const stuckStake: Stake = {
      name: "e-stuck",
      check: { run: `lint --token ${SECRET}` },
      suspended: false,
      rule: `Never leak ${SECRET}.`,
    };
    const active: Array<Stake> = [
      { name: "a-learning", check: `Check without ${SECRET}`, suspended: false, rule: `Rule with ${SECRET}` },
      { name: "b-review", check: "No raw SQL", suspended: false, rule: "Use query builders." },
      { name: "c-relearning", check: { run: "npm run check:docs" }, suspended: false, rule: "Update docs." },
      { name: "d-suspended", check: "No default exports", suspended: true, rule: "Use named exports." },
      stuckStake,
      { name: "f-ready", check: "Keep functions short", suspended: false, rule: "Split long functions." },
    ];
    stored.stakes = new Map(active.map((s) => [s.name, s]));
    stored.schedules = [
      {
        factory: "f",
        stake: "b-review",
        phase: "review",
        step_index: 0,
        gap_days: 12,
        ease_percent: 250,
        lapses: 0,
        due_at: due("2026-04-10T10:00:00Z"),
        reviewed_at: due("2026-03-29T10:00:00Z"),
        content_hash: null,
      },
      {
        factory: "f",
        stake: "c-relearning",
        phase: "relearning",
        step_index: 0,
        gap_days: 2,
        ease_percent: 230,
        lapses: 1,
        due_at: due("2026-04-01T10:10:00Z"),
        reviewed_at: due("2026-04-01T10:00:00Z"),
        content_hash: null,
      },
      {
        factory: "f",
        stake: "d-suspended",
        phase: "review",
        step_index: 0,
        gap_days: 7,
        ease_percent: 250,
        lapses: 0,
        due_at: due("2026-04-08T10:00:00Z"),
        reviewed_at: due("2026-04-01T10:00:00Z"),
        content_hash: null,
      },
      {
        factory: "f",
        stake: "e-stuck",
        phase: "relearning",
        step_index: 0,
        gap_days: 1,
        ease_percent: 130,
        lapses: 8,
        due_at: due("2026-04-01T10:10:00Z"),
        reviewed_at: due("2026-04-01T10:00:00Z"),
        content_hash: stakeContentHash(stuckStake),
      },
      {
        factory: "f",
        stake: "f-ready",
        phase: "review",
        step_index: 0,
        gap_days: 60,
        ease_percent: 265,
        lapses: 0,
        due_at: due("2026-06-01T10:00:00Z"),
        reviewed_at: due("2026-04-02T10:00:00Z"),
        content_hash: null,
      },
      // Deleted stake without grades: must not appear in stakes or deletedStakes.
      {
        factory: "f",
        stake: "z-deleted-no-grades",
        phase: "learning",
        step_index: 0,
        gap_days: 0,
        ease_percent: 250,
        lapses: 0,
        due_at: due("2026-04-01T10:00:00Z"),
        reviewed_at: null,
        content_hash: null,
      },
    ];
    stored.grades = [
      {
        run_id: "run-2",
        stake: "b-review",
        issue_ref: "example-org/example-repo#22",
        ticket: {
          repo: "example-org/example-repo",
          number: 22,
          title: `Add ${SECRET} search`,
          url: "https://github.com/example-org/example-repo/issues/22",
        },
        grade: "good",
        violation_count: 0,
        cited_lines: [],
        reason: `Followed rule with ${SECRET}.`,
        attached_at: due("2026-03-29T10:00:00Z"),
      },
      {
        run_id: "run-1",
        stake: "old-removed",
        issue_ref: "example-org/example-repo#11",
        ticket: {
          repo: "example-org/example-repo",
          number: 11,
          title: "Old change",
          url: "https://github.com/example-org/example-repo/issues/11",
        },
        grade: "again",
        violation_count: 2,
        cited_lines: [{ path: `src/${SECRET}.ts`, line: 14 }],
        reason: `Broke rule using ${SECRET}.`,
        attached_at: due("2026-03-20T09:00:00Z"),
      },
    ];

    expect((await get("/api/dashboard/factories/f/stakes")).status).toBe(401);
    const session = await sessionCookie();
    const r = await get("/api/dashboard/factories/f/stakes", session);
    expect(r.status).toBe(200);
    const raw = await r.text();
    expect(raw).not.toContain(SECRET);
    const body = JSON.parse(raw);

    expect(body.stakes.map((s: any) => [s.name, s.state, s.gapDays, s.easePercent, s.lapses, s.dueAt])).toEqual([
      ["a-learning", "learning", 0, 250, 0, null],
      ["b-review", "review", 12, 250, 0, "2026-04-10T10:00:00.000Z"],
      ["c-relearning", "relearning", 2, 230, 1, "2026-04-01T10:10:00.000Z"],
      ["d-suspended", "suspended", 7, 250, 0, "2026-04-08T10:00:00.000Z"],
      ["e-stuck", "stuck", 1, 130, 8, null],
      ["f-ready", "ready_to_throw_out", 60, 265, 0, "2026-06-01T10:00:00.000Z"],
    ]);
    expect(body.stakes[0]).toMatchObject({ rule: "Rule with [REDACTED]", check: "Check without [REDACTED]" });
    expect(body.stakes[4]).toMatchObject({ rule: "Never leak [REDACTED].", check: { run: "lint --token [REDACTED]" } });
    expect(body.stakes[1].grades).toEqual([
      {
        runId: "run-2",
        issue: { ref: "example-org/example-repo#22", number: 22, title: "Add [REDACTED] search" },
        grade: "good",
        violationCount: 0,
        citedLines: [],
        reason: "Followed rule with [REDACTED].",
        attachedAt: "2026-03-29T10:00:00.000Z",
      },
    ]);
    expect(body.deletedStakes).toEqual([
      {
        name: "old-removed",
        grades: [
          {
            runId: "run-1",
            issue: { ref: "example-org/example-repo#11", number: 11, title: "Old change" },
            grade: "again",
            violationCount: 2,
            citedLines: [{ path: "src/[REDACTED].ts", line: 14 }],
            reason: "Broke rule using [REDACTED].",
            attachedAt: "2026-03-20T09:00:00.000Z",
          },
        ],
      },
    ]);
  });

  test("GET /api/dashboard/factories/:factory/stakes keeps a seeded stuck row with null content_hash as stuck with null dueAt", async () => {
    const due = new Date("2026-04-01T10:10:00Z");
    stored.stakes = new Map([
      ["legacy-stuck", { name: "legacy-stuck", check: "No any.", suspended: false, rule: "Avoid any." }],
    ]);
    stored.schedules = [
      {
        factory: "f",
        stake: "legacy-stuck",
        phase: "relearning",
        step_index: 0,
        gap_days: 60,
        ease_percent: 210,
        lapses: 8,
        due_at: due,
        reviewed_at: due,
        content_hash: null,
      },
    ];
    const session = await sessionCookie();
    const r = await get("/api/dashboard/factories/f/stakes", session);
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      stakes: Array<{ name: string; state: string; lapses: number; dueAt: string | null }>;
    };
    expect(body.stakes).toEqual([
      expect.objectContaining({ name: "legacy-stuck", state: "stuck", lapses: 8, dueAt: null }),
    ]);
  });

  test("a secret in a run's issue title or PR link never leaves through the runs list, the run page or an action's response", async () => {
    const at = new Date("2026-04-01T10:00:00Z");
    stored.run = {
      id: "run-leak",
      factory: "f",
      issue_ref: "example-org/example-repo#56",
      ticket: {
        repo: "example-org/example-repo",
        number: 56,
        title: `Fix ${SECRET} leak`,
        url: `https://github.com/example-org/example-repo/issues/56?t=${SECRET}`,
      },
      state: "AWAIT_PLAN_APPROVAL",
      state_seq: 2,
      state_entered_at: at,
      arrival_at: at,
      factory_version: "v1",
      fix_attempts: 0,
      plan: null,
      verdict: null,
      verdict_history: [],
      feedback: null,
      branch: null,
      head_sha: null,
      pr: { url: `https://github.com/example-org/example-repo/pull/99?token=${SECRET}`, number: 99, done: false },
      automation: "issue-assigned",
      waiting_since: null,
      resume_state: null,
      created_at: at,
      updated_at: at,
    };
    const session = await sessionCookie();
    const list = await (await get("/api/dashboard/runs", session)).text();
    const detail = await (await get("/api/dashboard/runs/run-leak", session)).text();
    const action = await fetch(`${base}/api/dashboard/runs/run-leak/approve`, {
      method: "POST",
      headers: { Cookie: session, "Content-Type": "application/json" },
      body: JSON.stringify({ stateSeq: 1 }),
    });
    expect(action.status).toBe(200);
    const acted = await action.text();
    for (const [name, raw] of [
      ["runs list", list],
      ["run page", detail],
      ["action response", acted],
    ])
      expect(raw, name).not.toContain(SECRET);
    expect(JSON.parse(list).runs[0].issue.title).toBe("Fix [REDACTED] leak");
    expect(JSON.parse(detail).issue.title).toBe("Fix [REDACTED] leak");
    expect(JSON.parse(acted).run.issue.title).toBe("Fix [REDACTED] leak");
  });

  test("GET /api/dashboard/runs/:id returns redacted attachments and their grades", async () => {
    const at = new Date("2026-04-01T10:00:00Z");
    stored.run = {
      id: "run-attach",
      factory: "f",
      issue_ref: "example-org/example-repo#55",
      ticket: {
        repo: "example-org/example-repo",
        number: 55,
        title: "Refactor client",
        url: "https://github.com/example-org/example-repo/issues/55",
      },
      state: "OPEN_PR",
      state_seq: 5,
      state_entered_at: at,
      arrival_at: at,
      factory_version: "v1",
      fix_attempts: 0,
      plan: null,
      verdict: null,
      verdict_history: [],
      feedback: null,
      branch: "factory/55-refactor",
      head_sha: "abc123",
      pr: { url: "https://github.com/example-org/example-repo/pull/99", number: 99, done: true },
      automation: "issue-assigned",
      waiting_since: null,
      resume_state: null,
      created_at: at,
      updated_at: at,
    };
    stored.attachments = [
      {
        run_id: "run-attach",
        stake: "alpha-enforced",
        kind: "enforced",
        rule: `Use client without ${SECRET}`,
        stake_check: { run: `check --token ${SECRET}` },
        grade: null,
        violation_count: null,
        cited_lines: null,
        reason: null,
        attached_at: at,
      },
      {
        run_id: "run-attach",
        stake: "beta-unaided",
        kind: "unaided",
        rule: "Keep imports sorted.",
        stake_check: `Criterion ${SECRET}`,
        grade: "again",
        violation_count: 1,
        cited_lines: [{ path: `src/${SECRET}.ts`, line: 7 }],
        reason: `Unsorted import with ${SECRET}.`,
        attached_at: at,
      },
    ];

    const session = await sessionCookie();
    const r = await get("/api/dashboard/runs/run-attach", session);
    expect(r.status).toBe(200);
    const raw = await r.text();
    expect(raw).not.toContain(SECRET);
    const body = JSON.parse(raw);
    expect(body.attachments).toEqual([
      {
        stake: "alpha-enforced",
        kind: "enforced",
        rule: "Use client without [REDACTED]",
        check: { run: "check --token [REDACTED]" },
        attachedAt: at.toISOString(),
        grade: null,
        violationCount: null,
        citedLines: [],
        reason: null,
      },
      {
        stake: "beta-unaided",
        kind: "unaided",
        rule: "Keep imports sorted.",
        check: "Criterion [REDACTED]",
        attachedAt: at.toISOString(),
        grade: "again",
        violationCount: 1,
        citedLines: [{ path: "src/[REDACTED].ts", line: 7 }],
        reason: "Unsorted import with [REDACTED].",
      },
    ]);
  });
});

describe("access requests and owner-only administration", () => {
  const post = (path: string, body: unknown, cookie = "") =>
    fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base, ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    });

  async function memberCookie(login = "bob"): Promise<string> {
    await stored.access.recordAccessRequest({ login, name: "Bob", avatar_url: `${github.url}/avatars/${login}.png` });
    await stored.access.decideAccessRequest(login, "approved");
    const { callback } = await signIn(login);
    return cookies(callback).find((c) => c.startsWith("__Host-factory_session="))!;
  }

  test("the owner sees pending, approved and denied requests and can approve or deny a pending one", async () => {
    await stored.access.recordAccessRequest({ login: "bob", name: "Bob", avatar_url: `${github.url}/avatars/bob.png` });
    await stored.access.recordAccessRequest({
      login: "mallory",
      name: "Mallory",
      avatar_url: `${github.url}/avatars/mallory.png`,
    });
    const { callback } = await signIn("ada");
    const owner = cookies(callback).find((c) => c.startsWith("__Host-factory_session="))!;

    const initial = await get("/api/dashboard/access-requests", owner);
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({
      requests: [
        expect.objectContaining({ login: "bob", name: "Bob", status: "pending", decidedAt: null }),
        expect.objectContaining({ login: "mallory", name: "Mallory", status: "pending", decidedAt: null }),
      ],
    });

    const approved = await post("/api/dashboard/access-requests/bob/approve", {}, owner);
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ login: "bob", status: "approved", decidedAt: expect.any(String) });

    const denied = await post("/api/dashboard/access-requests/mallory/deny", {}, owner);
    expect(denied.status).toBe(200);
    expect(await denied.json()).toMatchObject({ login: "mallory", status: "denied", decidedAt: expect.any(String) });

    // Already decided: 409; unknown login: 404.
    expect((await post("/api/dashboard/access-requests/bob/deny", {}, owner)).status).toBe(409);
    expect((await post("/api/dashboard/access-requests/nobody/approve", {}, owner)).status).toBe(404);
  });

  test("a member gets 403 on access requests, repositories and connections, and an unapproved user gets 401", async () => {
    await stored.access.recordAccessRequest({ login: "mallory", name: "Mallory", avatar_url: "" });
    const member = await memberCookie("bob");

    for (const [method, path, body] of [
      ["GET", "/api/dashboard/access-requests", undefined],
      ["POST", "/api/dashboard/access-requests/mallory/approve", {}],
      ["POST", "/api/dashboard/access-requests/mallory/deny", {}],
      ["GET", "/api/dashboard/repositories", undefined],
      ["POST", "/api/dashboard/repositories", { repo: "acme/api" }],
      ["POST", "/api/dashboard/connections", {}],
      ["POST", "/api/dashboard/connections/sync", {}],
    ] as const) {
      const unauth = method === "GET" ? await get(path) : await post(path, body);
      expect(unauth.status, `unauth ${method} ${path}`).toBe(401);
      const asMember = method === "GET" ? await get(path, member) : await post(path, body, member);
      expect(asMember.status, `member ${method} ${path}`).toBe(403);
    }
  });

  test("a member can read factories, runs and settings", async () => {
    const member = await memberCookie("bob");
    expect((await get("/api/dashboard/factories", member)).status).toBe(200);
    expect((await get("/api/dashboard/runs", member)).status).toBe(200);
    expect((await get("/api/dashboard/factories/f/settings", member)).status).toBe(200);
  });
});

describe("the rewind and rerun routes", () => {
  const at = new Date(Date.UTC(2026, 10, 20, 10, 0));
  const ownerCookie = async (): Promise<string> => {
    const { callback } = await signIn("ada");
    return cookies(callback).find((c) => c.startsWith("__Host-factory_session="))!;
  };
  const implementRun = (): Run => ({
    id: "run-1",
    factory: "f",
    issue_ref: "example-org/example-repo#1",
    ticket: {
      repo: "example-org/example-repo",
      number: 1,
      title: "Fix the leak",
      url: "https://github.com/example-org/example-repo/issues/1",
    },
    state: "implement",
    state_seq: 3,
    state_entered_at: at,
    arrival_at: at,
    factory_version: "v1",
    fix_attempts: 0,
    plan: null,
    verdict: null,
    verdict_history: [],
    feedback: null,
    branch: null,
    head_sha: null,
    pr: null,
    automation: "issue-assigned",
    waiting_since: null,
    resume_state: null,
    created_at: at,
    updated_at: at,
  });
  const postStep = (action: "rewind" | "rerun", runId: string, body: unknown, cookie = "") =>
    fetch(`${base}/api/dashboard/runs/${runId}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  test("restart hands the state_seq gate and the Workspace to the engine, and refuses a Workspace it does not know with 400", async () => {
    // communication verification: the Workspace reaches the engine intact, or as absent.
    stored.run = implementRun();
    const session = await ownerCookie();
    const restart = (body: unknown) =>
      fetch(`${base}/api/dashboard/runs/run-1/restart`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: session },
        body: JSON.stringify(body),
      });
    expect((await restart({ stateSeq: 3, workspace: "current-checkout" })).status).toBe(200);
    expect((await restart({ workspace: "new-worktree" })).status).toBe(200);
    expect((await restart({})).status).toBe(200);
    expect(restartCalls).toEqual([
      ["run-1", 3, "current-checkout"],
      ["run-1", undefined, "new-worktree"],
      ["run-1", undefined, undefined],
    ]);
    restartCalls = [];
    for (const body of [{ workspace: "elsewhere" }, { workspace: 1 }])
      expect((await restart(body)).status, JSON.stringify(body)).toBe(400);
    expect(restartCalls).toEqual([]);
  });

  test.each(["rewind", "rerun"] as const)(
    "%s needs a signed-in owner or member: no session and a pending user both get 401",
    async (action) => {
      // result verification: the route refuses before the engine is called.
      stored.run = implementRun();
      expect((await postStep(action, "run-1", { step: "PLAN", stateSeq: 3 })).status).toBe(401);
      // A pending user's sign-in issues no session cookie, so the request has no session to act with.
      const { callback } = await signIn("mallory");
      expect(cookies(callback).find((c) => c.startsWith("__Host-factory_session="))).toBeUndefined();
      expect((await postStep(action, "run-1", { step: "PLAN", stateSeq: 3 })).status).toBe(401);
      expect(stepCalls).toEqual([]);
    },
  );

  test.each(["rewind", "rerun"] as const)(
    "%s hands the step and the state_seq gate to the engine and answers 200 with the run",
    async (action) => {
      // result verification: the response carries the run as it is now.
      stored.run = implementRun();
      const session = await ownerCookie();
      const r = await postStep(action, "run-1", { step: "PLAN", stateSeq: 3 }, session);
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ run: { id: "run-1", state: "implement" } });
      expect(stepCalls).toEqual([[action, "run-1", "PLAN", 3, undefined]]);
    },
  );

  test.each(["rewind", "rerun"] as const)("%s forwards optional revert boolean to the engine", async (action) => {
    // communication verification: revert true and false reach the engine intact.
    stored.run = implementRun();
    const session = await ownerCookie();
    expect((await postStep(action, "run-1", { step: "PLAN", stateSeq: 3, revert: true }, session)).status).toBe(200);
    expect((await postStep(action, "run-1", { step: "PLAN", stateSeq: 3, revert: false }, session)).status).toBe(200);
    expect(stepCalls).toEqual([
      [action, "run-1", "PLAN", 3, true],
      [action, "run-1", "PLAN", 3, false],
    ]);
  });

  test.each(["rewind", "rerun"] as const)("%s takes an omitted state_seq as no gate", async (action) => {
    // communication verification: the engine receives no gate.
    stored.run = implementRun();
    const session = await ownerCookie();
    expect((await postStep(action, "run-1", { step: "PLAN" }, session)).status).toBe(200);
    expect(stepCalls).toEqual([[action, "run-1", "PLAN", undefined, undefined]]);
  });

  test.each(["rewind", "rerun"] as const)(
    "%s answers 400 for a body without a string step or with a bad state_seq or revert, and never reaches the engine",
    async (action) => {
      // result verification: each malformed body is refused before the engine is called.
      stored.run = implementRun();
      const session = await ownerCookie();
      for (const body of [
        {},
        { step: 5 },
        { step: "PLAN", stateSeq: -1 },
        { step: "PLAN", stateSeq: "3" },
        { step: "PLAN", revert: "yes" },
        { step: "PLAN", revert: 1 },
        "not json",
      ]) {
        expect((await postStep(action, "run-1", body, session)).status, JSON.stringify(body)).toBe(400);
      }
      expect(stepCalls).toEqual([]);
    },
  );

  test.each([
    ["not_found", 404],
    ["invalid", 400],
    ["wrong_state", 409],
    ["revert_failed", 409],
  ] as const)("an engine %s refusal answers %s with its message", async (kind, status) => {
    // result verification: the route maps the engine's refusal kind to a status.
    stored.run = implementRun();
    stepRefusal = new RunActionError(kind, `refused: ${kind}`);
    const session = await ownerCookie();
    for (const action of ["rewind", "rerun"] as const) {
      const r = await postStep(action, "run-1", { step: "PLAN", stateSeq: 2 }, session);
      expect(r.status, action).toBe(status);
      expect(await r.json()).toEqual({ error: `refused: ${kind}` });
    }
  });
});
