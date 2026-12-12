/**
 * The dashboard: the browser app's static files (apps/browser) and its JSON API, behind sign-in
 * with the factory's GitHub App (OAuth web flow) and one allowed GitHub login.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  AccessRequest,
  AccessRequestList,
  WorkerDetail,
  WorkerList,
  WorkerRecentTry,
  WorkerSummary,
  AnswerRunRequest,
  ApproveRunRequest,
  AutomationList,
  AutomationSummary,
  CancelRunRequest,
  ConnectStarted,
  ContinueRunRequest,
  CurrentUser,
  DeclineRunRequest,
  DeletedStakeHistory,
  FactoryList,
  NewRunRequest,
  RegisterRepositoryRequest,
  RepositoryList,
  ReplyRunRequest,
  RequestChangesRunRequest,
  RerunRunRequest,
  RestartRunRequest,
  RetryRunRequest,
  RewindRunRequest,
  RouteRunRequest,
  RunActionResult,
  RunDetail,
  RunList,
  RunThreadDetail,
  RunThreadList,
  RunThreadLookup,
  RunThreadSummary,
  StakeGradeHistoryEntry,
  StakeList,
  StakeSummary,
  StopRunRequest,
  TryTranscript,
} from "@factory/api";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Server } from "node:http";

import { Hono } from "hono";
import type { Context } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import type { CookieOptions } from "hono/utils/cookie";
import { z } from "zod";

import { listen } from "./api.js";
import type { RunAction } from "@factory/api/chat";
import { chatRoutes } from "./chat-routes.js";
import type { ChatServices } from "./chat-routes.js";
import { assignmentFor, GRADE_STATE, RECORD_ROLE } from "./blueprint.js";
import { DATA_DIR } from "./config.js";
import type { Config, Worker } from "./config.js";
import type { AccessRequestRow, AccessStore, Db, StakeGradeEntry, StepOfRun } from "./db.js";
import { RunActionError } from "./engine.js";
import type { RunActionOutcome, RunActions } from "./engine.js";
import { definitionFile, definitionList, factorySettings, snapshotDefinition } from "./dashboard-definition.js";
import type { DefinitionSnapshot, DefinitionSource, SettingsSources } from "./dashboard-definition.js";
import { GITHUB_APP_DIR } from "./github-app.js";
import { badRequest, jsonBody } from "./json.js";
import { MAX_FOLLOW_UP_LENGTH } from "./foreman-thread.js";
import { getLogger } from "./log.js";
import { matcherOf } from "./matcher.js";
import { codepointCompare, repoRoot } from "./paths.js";
import { Redactor } from "./redact.js";
import type { Connector } from "./connections.js";
import { ListingError } from "./registry.js";
import type { Registry } from "./registry.js";
import { runThreads } from "./run-threads.js";
import {
  disclosureOf,
  megabytes,
  recordedFiles,
  runViews,
  summary,
  ticketOf,
  tryResult,
  TRANSCRIPT_LIMIT_BYTES,
} from "./run-views.js";
import type { StoredFile } from "./run-views.js";
import { readTranscript } from "./transcript.js";
import { sameSecret } from "./secrets-compare.js";
import { redactStakeCheck, summarizeStakes } from "./stakes.js";

const log = getLogger("factory.dashboard");

/** One loaded factory as the dashboard shows it. */
export interface DashboardFactory {
  /** `name` in factory.yaml: the factory's key in URLs and on its runs. */
  name: string;
  /** The definition's redaction policy: recorded text (state reasons, step outcomes and errors) passes through it before it leaves the factory. */
  redactor: Pick<Redactor, "text">;
  /** The loaded definition: a Worker sub-lane is named after the Worker that has the step's role; the Workers, Automations and Stakes screens show the rest. */
  definition: Pick<
    Config,
    | "workers"
    | "blueprint"
    | "stages"
    | "workerDefaults"
    | "scorerDefaults"
    | "workerForRole"
    | "automations"
    | "skills"
    | "sandboxSecrets"
    | "stakes"
    | "scheduler"
  > &
    DefinitionSource &
    SettingsSources["definition"];
  /** The definition's files, read and redacted when it loaded (snapshotDefinition). */
  definitionFiles: DefinitionSnapshot;
}

/** Everything the dashboard needs from the deployment. Built by dashboardFromDeployment. */
export interface DashboardSettings {
  /** Every factory the process runs, in definition order. */
  factories: Array<DashboardFactory>;
  /** The dashboard's public origin, e.g. https://factory.example.com: GitHub sends the browser back to it. */
  publicUrl: string;
  /** The one GitHub login that may sign in. */
  allowedLogin: string;
  /** The GitHub App's OAuth client. */
  clientId: string;
  clientSecret: string;
  /** Signs the session cookie. */
  sessionSecret: string;
  /** github.com, or a fake in tests. */
  githubWebUrl: string;
  /** api.github.com, or a fake in tests. */
  githubApiUrl: string;
  /** The built browser app (apps/browser/dist/client). */
  staticDir: string;
  /** The GitHub App's id (app-id in the App's settings directory); null when there is none. */
  githubAppId: string | null;
  /** Whether the deployment sets the notifier's webhook URL. Only this, never the URL, reaches the screens. */
  notifierConfigured: boolean;
  /** The run data root (FACTORY_DATA_DIR): a try's transcripts live in <dataDir>/runs/<run>/transcripts. */
  dataDir: string;
  /** The largest transcript or stderr file the dashboard reads (TRANSCRIPT_LIMIT_BYTES unless a test sets it). */
  transcriptLimitBytes?: number;
}

export interface Deployment {
  env: NodeJS.ProcessEnv;
  /** The GitHub App's settings directory (github-app.ts): client-id and client-secret sit next to app-id. */
  appDir?: string;
}

/** The session cookie's signing secret: the deployment secret deploy/init.sh generates. */
export const SESSION_SECRET_FILE = "dashboard-session-secret";

function readTrimmed(path: string): string | null {
  try {
    const v = readFileSync(path, "utf8").trim();
    return v === "" ? null : v;
  } catch {
    return null;
  }
}

/** A URL setting as an origin-like base without a trailing slash; throws on anything but http(s). */
function baseUrl(name: string, value: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`${name} must be an http(s) URL`);
  return u.toString().replace(/\/+$/, "");
}

/**
 * The dashboard's settings from the deployment, or the names of the missing ones. Values never
 * appear in the result's errors.
 *   FACTORY_PUBLIC_URL        the dashboard's public origin
 *   FACTORY_DASHBOARD_LOGIN   the one GitHub login allowed to sign in
 *   FACTORY_GITHUB_WEB_URL    default https://github.com
 *   FACTORY_GITHUB_API_URL    default https://api.github.com
 *   <app dir>/client-id, <app dir>/client-secret: the GitHub App's OAuth client
 *   <FACTORY_SECRETS_DIR>/dashboard-session-secret: at least 32 characters
 */
export function dashboardFromDeployment(
  cfgs: Array<Config>,
  dep: Deployment,
): DashboardSettings | { missing: Array<string> } {
  const { env } = dep;
  const appDir = dep.appDir ?? GITHUB_APP_DIR;
  const secretsDir = env.FACTORY_SECRETS_DIR ?? "/run/factory-secrets";
  const publicUrl = env.FACTORY_PUBLIC_URL || null;
  const allowedLogin = env.FACTORY_DASHBOARD_LOGIN?.trim() || null;
  const clientId = readTrimmed(join(appDir, "client-id"));
  const clientSecret = readTrimmed(join(appDir, "client-secret"));
  const sessionSecret = readTrimmed(join(secretsDir, SESSION_SECRET_FILE));
  const missing: Array<string> = [];
  if (!publicUrl) missing.push("FACTORY_PUBLIC_URL");
  if (!allowedLogin) missing.push("FACTORY_DASHBOARD_LOGIN");
  if (!clientId) missing.push(join(appDir, "client-id"));
  if (!clientSecret) missing.push(join(appDir, "client-secret"));
  if (!sessionSecret || sessionSecret.length < 32)
    missing.push(`${join(secretsDir, SESSION_SECRET_FILE)} (at least 32 characters)`);
  if (missing.length > 0) return { missing };
  // The dashboard's own secrets are redacted wherever the definition's text is shown, even though no policy lists them.
  const privateKey = readTrimmed(join(appDir, "private-key.pem"));
  const factories = cfgs.map((cfg): DashboardFactory => {
    const redactor = new Redactor(cfg.redactionPolicyPath, [
      ...(privateKey ? [privateKey] : []),
      clientSecret!,
      sessionSecret!,
    ]);
    return {
      name: cfg.name,
      redactor,
      definition: cfg,
      definitionFiles: snapshotDefinition(cfg, (text) => redactor.text(text)),
    };
  });
  return {
    factories,
    publicUrl: new URL(baseUrl("FACTORY_PUBLIC_URL", publicUrl!)).origin,
    allowedLogin: allowedLogin!,
    clientId: clientId!,
    clientSecret: clientSecret!,
    sessionSecret: sessionSecret!,
    githubWebUrl: baseUrl("FACTORY_GITHUB_WEB_URL", env.FACTORY_GITHUB_WEB_URL || "https://github.com"),
    githubApiUrl: baseUrl("FACTORY_GITHUB_API_URL", env.FACTORY_GITHUB_API_URL || "https://api.github.com"),
    staticDir: join(repoRoot(), "apps", "browser", "dist", "client"),
    githubAppId: readTrimmed(join(appDir, "app-id")),
    notifierConfigured: !!env.FACTORY_SLACK_WEBHOOK_URL,
    dataDir: env.FACTORY_DATA_DIR ?? DATA_DIR,
  };
}

/** Where the dashboard's JSON API lives. */
export const DASHBOARD_API = "/api/dashboard";
/** Where the chat's routes live: the AG-UI agent endpoint and the history. */
export const CHAT_API = `${DASHBOARD_API}/chat`;
/** The SPA's shell: TanStack Start's SPA build writes it next to the assets. */
const SHELL = "_shell.html";
/** How long a session lasts. */
export const SESSION_TTL_S = 7 * 24 * 3600;
/** How long the browser may take on GitHub's sign-in page. */
const SIGN_IN_TTL_S = 10 * 60;
// __Host-: Secure, Path=/ and no Domain, so no other host can set or read them.
const SESSION = "factory_session";
const SIGN_IN = "factory_signin";
const HOST_PREFIX = { prefix: "host" } as const;
/** Options that address (and so delete) a __Host- cookie. */
const HOST_COOKIE = { path: "/", secure: true, ...HOST_PREFIX } as const;

/**
 * The path to send the browser to after sign-in: `next` when it is a path on this site, else "/".
 * Rejects absolute and scheme-relative URLs, backslashes and control characters (open redirects).
 */
export function safeNext(next: string | undefined | null, origin: string): string {
  if (
    !next ||
    !next.startsWith("/") ||
    next.startsWith("//") ||
    Array.from(next).some((ch) => ch === "\\" || ch.charCodeAt(0) < 0x20 || ch === "\u007f")
  )
    return "/";
  let u: URL;
  try {
    u = new URL(next, origin);
  } catch {
    return "/";
  }
  // Check what is returned, not only what came in: URL() collapses dot segments, so
  // "/a/..//evil.com" becomes the scheme-relative "//evil.com".
  const path = u.pathname + u.search + u.hash;
  if (u.origin !== origin || u.pathname.startsWith("/auth/") || path.startsWith("//") || path.startsWith("/\\"))
    return "/";
  return path;
}

/** GitHub logins are case-insensitive. */
const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
function decode<T>(v: string): T | null {
  try {
    return JSON.parse(Buffer.from(v, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

const nowS = () => Math.floor(Date.now() / 1000);

interface Session extends CurrentUser {
  /** Expiry, seconds since the epoch. */
  exp: number;
}

type PendingConnect = { kind: "install"; draft: string; installation: number } | { kind: "sync"; draft: string };

interface SignIn {
  state: string;
  next: string;
  exp: number;
  /** Set when returning from GitHub's install page or syncing existing installations: the sign-in proves who owns them. */
  connect?: PendingConnect;
}

/** The dashboard's own port in the container; compose publishes it (FACTORY_DASHBOARD_PORT). The health check keeps 8080. */
export const DASHBOARD_PORT = 8081;

/**
 * The dashboard's server, on its own listener: the browser app, sign-in and the JSON API, and
 * nothing else. The health check stays on the internal listener (api.ts), so a
 * tunnel to this port exposes only the dashboard.
 */
export function serveDashboard(
  settings: DashboardSettings,
  services: DashboardServices,
  port = DASHBOARD_PORT,
  host = "0.0.0.0",
): Promise<Server> {
  return listen(createDashboardApp(settings, services), port, host);
}

/** What the dashboard reads from the database. */
export type DashboardDb = Pick<
  Db,
  | "listRuns"
  | "getRun"
  | "states"
  | "stepsForRun"
  | "eventsForRun"
  | "recentSteps"
  | "attachmentsForRun"
  | "stakeSchedules"
  | "stakeGradeHistory"
  | "runThreads"
  | "runThread"
  | "runThreadById"
  | "runThreadOfRun"
  | "getOrCreateRunThread"
  | "followUps"
>;

/** What approving or requesting changes names: the gate (`stateSeq` of the run) whose plan the operator saw. */
const gateSchema = z.number().int().min(0);
const GATE_BODY = 'it must carry "stateSeq", the run\'s stateSeq when the operator saw the plan';

const approveBodySchema = z.object({ stateSeq: gateSchema }) satisfies z.ZodType<ApproveRunRequest>;
const declineBodySchema = z.object({ stateSeq: gateSchema, note: z.string() }) satisfies z.ZodType<DeclineRunRequest>;
const answerBodySchema = z.object({ answer: z.string(), stateSeq: gateSchema }) satisfies z.ZodType<AnswerRunRequest>;
const requestChangesBodySchema = z.object({
  stateSeq: gateSchema,
  feedback: z.string(),
}) satisfies z.ZodType<RequestChangesRunRequest>;
const routeBodySchema = z.object({ stateSeq: gateSchema, route: z.string() }) satisfies z.ZodType<RouteRunRequest>;
const replyBodySchema = z.object({ stateSeq: gateSchema, reply: z.string() }) satisfies z.ZodType<ReplyRunRequest>;
const retryBodySchema = z.object({ note: z.string().optional() }) satisfies z.ZodType<RetryRunRequest>;
const lifecycleBodySchema = z.object({ stateSeq: gateSchema.optional() }) satisfies z.ZodType<
  StopRunRequest & ContinueRunRequest & CancelRunRequest
>;
const restartBodySchema = z.object({
  stateSeq: gateSchema.optional(),
  workspace: z.enum(["new-worktree", "current-checkout"]).optional(),
}) satisfies z.ZodType<RestartRunRequest>;
const stepActionBodySchema = z.object({
  step: z.string(),
  stateSeq: gateSchema.optional(),
  revert: z.boolean().optional(),
}) satisfies z.ZodType<RewindRunRequest & RerunRunRequest>;

/**
 * The HTTP status of each kind of refused operator action. revert_failed is 409: GitHub refused or could not
 * take the branch reset, and the run is unchanged, so the operator can retry.
 */
const ACTION_REFUSAL = {
  not_found: 404,
  wrong_state: 409,
  invalid: 400,
  revert_failed: 409,
  waiting: 423,
} as const satisfies Record<RunActionError["kind"], number>;

function gradeEntry(entry: StakeGradeEntry, redact: (text: string) => string): StakeGradeHistoryEntry {
  const ticket = ticketOf(entry);
  return {
    runId: entry.run_id,
    issue: { ref: redact(entry.issue_ref), number: ticket.number, title: redact(ticket.title) },
    grade: entry.grade,
    violationCount: entry.violation_count,
    citedLines: entry.cited_lines.map((c) => ({ path: redact(c.path), line: c.line })),
    reason: redact(entry.reason),
    attachedAt: entry.attached_at.toISOString(),
  };
}

/** What the dashboard reads and acts through. */
export interface DashboardServices {
  db: DashboardDb & AccessStore;
  actions: RunActions;
  /** The chat's backend; without it the chat's routes answer 404. Read on every request: the process replaces it when a factory starts (cli.ts). */
  chat?: ChatServices;
  /** The owner's registry of repositories; without it the registry's routes answer 404. */
  registry?: Registry;
  /** The owner's connect flow for GitHub accounts; without it its routes answer 404. */
  connector?: Connector;
}

/** The states whose step a Worker runs: the blueprint's stages in order, and Grading for the GRADER Worker. */
function workerSteps(definition: DashboardFactory["definition"], worker: Worker): Array<string> {
  const states = [...(definition.blueprint?.order ?? []), GRADE_STATE];
  return states.filter((state) => {
    try {
      return assignmentFor(definition, state).worker === worker.name;
    } catch {
      // A gate, or a stage that fails closed: no Worker runs it.
      return false;
    }
  });
}

/** The foreman first, then the Workers in blueprint order (a Worker that runs no step goes last). */
function workerSummaries(
  definition: DashboardFactory["definition"],
  redact: (text: string) => string,
): Array<{ worker: Worker; summary: WorkerSummary }> {
  const states = [...(definition.blueprint?.order ?? []), GRADE_STATE];
  const order = (steps: Array<string>) => (steps.length === 0 ? Infinity : states.indexOf(steps[0]!));
  return [...definition.workers.values()]
    .map((worker) => ({
      worker,
      summary: {
        name: worker.name,
        description: redact(worker.description),
        workerRole: worker.workerRole,
        steps: workerSteps(definition, worker),
      },
    }))
    .sort(
      (a, b) =>
        Number(b.worker.workerRole === "FOREMAN") - Number(a.worker.workerRole === "FOREMAN") ||
        order(a.summary.steps) - order(b.summary.steps) ||
        a.worker.name.localeCompare(b.worker.name),
    );
}

const RECENT_TRIES = 25;

function recentTry(step: StepOfRun, redact: (text: string) => string): WorkerRecentTry {
  const ticket = ticketOf(step);
  return {
    id: step.id,
    runId: step.run_id,
    issue: { number: ticket.number, title: redact(ticket.title) },
    state: step.state,
    try: step.try,
    model: step.model,
    result: tryResult(step),
    startedAt: (step.started_at ?? step.created_at).toISOString(),
    endedAt: step.finished_at?.toISOString() ?? null,
    error: step.error && redact(step.error),
  };
}

export function createDashboardApp(settings: DashboardSettings, services: DashboardServices): Hono {
  const { db, actions, registry, connector } = services;
  const app = new Hono({ strict: true });
  app.use("*", async (c, next) => {
    await next();
    log.debug(`dashboard: ${c.req.method} ${c.req.path} ${c.res.status}`);
  });
  const cookie = (maxAge: number, sameSite: "Strict" | "Lax"): CookieOptions => ({
    ...HOST_COOKIE,
    httpOnly: true,
    sameSite,
    maxAge,
  });

  /** The owner, an approved member, or null. */
  async function roleOf(login: string): Promise<Session["role"] | null> {
    if (sameLogin(login, settings.allowedLogin)) return "owner";
    return (await db.accessRequest(login))?.status === "approved" ? "member" : null;
  }

  /**
   * The signed-in user (owner or approved member), or null. A script has no browser: a GET that carries no session
   * cookie may send a GitHub user token (`Authorization: Bearer`, such as `gh auth token`). GitHub says whose it is,
   * and the same owner or approved-member rule applies. A token never authorizes a change.
   */
  async function session(c: Context): Promise<Session | null> {
    const raw = await getSignedCookie(c, settings.sessionSecret, SESSION, HOST_PREFIX.prefix);
    if (!raw) return tokenSession(c);
    const s = decode<Session>(raw);
    // Both cookies share the secret: a sign-in cookie's value moved into the session cookie has no login.
    if (!s || typeof s.login !== "string" || typeof s.exp !== "number" || s.exp <= nowS()) return null;
    const role = await roleOf(s.login);
    return role ? { ...s, role } : null;
  }

  async function tokenSession(c: Context): Promise<Session | null> {
    if (c.req.method !== "GET") return null;
    const token = /^Bearer (\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    if (!token) return null;
    try {
      const user = await githubUser(settings, token);
      const role = await roleOf(user.login);
      return role ? { ...user, role, exp: nowS() } : null;
    } catch {
      return null;
    }
  }

  const unauthorized = (c: Context) => c.json({ error: "sign in required" }, 401);
  const forbidden = (c: Context) => c.json({ error: "only the owner can do this" }, 403);
  async function ownerSession(c: Context): Promise<{ session: Session } | { response: Response }> {
    const s = await session(c);
    if (!s) return { response: unauthorized(c) };
    if (s.role !== "owner") return { response: forbidden(c) };
    return { session: s };
  }

  /** Run an operator action and answer with the run as it is now, or with the engine's refusal. */
  async function act(c: Context, action: () => Promise<RunActionOutcome>, status: 200 | 201 = 200) {
    try {
      const { run, recorded } = await action();
      return c.json(
        {
          run: summary(run, disclosure(run.factory).redact),
          ...(recorded === undefined ? {} : { recorded }),
        } satisfies RunActionResult,
        status,
      );
    } catch (error) {
      if (error instanceof RunActionError) return c.json({ error: error.message }, ACTION_REFUSAL[error.kind]);
      throw error;
    }
  }

  const limit = settings.transcriptLimitBytes ?? TRANSCRIPT_LIMIT_BYTES;
  const views = runViews(settings, db);
  const disclosure = disclosureOf(settings);
  const threads = runThreads(settings, db);
  /** The factory a /factories/:factory/... request names, or null. Read live: a factory that starts while the process runs joins settings.factories. */
  const factoryOf = (c: Context) => settings.factories.find((f) => f.name === c.req.param("factory")) ?? null;
  const noFactory = (c: Context) => c.json({ error: "no such factory" }, 404);
  const F = `${DASHBOARD_API}/factories/:factory`;

  // No other site may frame the dashboard (its sign-out button) or learn its URLs (the OAuth code).
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "frame-ancestors 'none'");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
  });

  /** Send the browser to GitHub's sign-in; `connect` makes the sign-in also prove who owns the installation. */
  async function beginSignIn(c: Context, next: string, connect?: SignIn["connect"]) {
    const state = randomBytes(24).toString("base64url");
    await setSignedCookie(
      c,
      SIGN_IN,
      encode({ state, next, exp: nowS() + SIGN_IN_TTL_S, ...(connect && { connect }) } satisfies SignIn),
      settings.sessionSecret,
      cookie(SIGN_IN_TTL_S, "Lax"),
    );
    const to = new URL(`${settings.githubWebUrl}/login/oauth/authorize`);
    to.searchParams.set("client_id", settings.clientId);
    to.searchParams.set("redirect_uri", callbackUrl(settings));
    to.searchParams.set("state", state);
    to.searchParams.set("allow_signup", "false");
    return c.redirect(to.toString(), 302);
  }

  app.get("/auth/signin", (c) => beginSignIn(c, safeNext(c.req.query("next"), settings.publicUrl)));

  // The App's Setup URL: GitHub sends the owner here after the install page, with the installation and the draft's id as `state`.
  // The browser arrives from another site, so the session cookie (SameSite=Strict) is not sent: the draft says who started the
  // flow, and a sign-in with GitHub (the callback below) proves who the owner is and that GitHub lets them access the installation.
  app.get("/auth/github-app/setup", async (c) => {
    if (!connector) return c.text("not found", 404);
    const installation = Number(c.req.query("installation_id"));
    const draft = await connector.draft(c.req.query("state") ?? "");
    if (!draft) return c.redirect(connectResult("expired"), 302);
    if (!Number.isSafeInteger(installation) || installation <= 0) {
      await connector.discard(draft);
      return c.redirect(connectResult("refused"), 302);
    }
    return beginSignIn(c, connectResult("done"), { kind: "install", draft: draft.id, installation });
  });

  // Sync accounts where the App is already installed on GitHub (when GitHub's install page redirects to existing settings).
  app.get("/auth/github-app/sync", async (c) => {
    if (!connector) return c.text("not found", 404);
    const draft = await connector.draft(c.req.query("state") ?? "");
    if (!draft) return c.redirect(connectResult("expired"), 302);
    return beginSignIn(c, connectResult("done"), { kind: "sync", draft: draft.id });
  });

  app.get("/auth/callback", async (c) => {
    const raw = await getSignedCookie(c, settings.sessionSecret, SIGN_IN, "host");
    deleteCookie(c, SIGN_IN, HOST_COOKIE);
    const pending = raw ? decode<SignIn>(raw) : null;
    const state = c.req.query("state") ?? "";
    const code = c.req.query("code") ?? "";
    // A cookie of another kind (a session moved into this one) has no string state.
    if (
      !pending ||
      typeof pending.state !== "string" ||
      typeof pending.exp !== "number" ||
      pending.exp <= nowS() ||
      !sameSecret(state, pending.state) ||
      code === ""
    ) {
      return c.text(
        "sign-in failed: the request expired or did not come from this dashboard. Start again from the dashboard.",
        400,
      );
    }
    let user: Omit<CurrentUser, "role">;
    let userToken: string;
    try {
      userToken = await exchangeCode(settings, code);
      user = await githubUser(settings, userToken);
    } catch (error) {
      log.warning(`sign-in: GitHub refused: ${error instanceof Error ? error.message : "error"}`);
      return c.text("sign-in failed: GitHub did not confirm who you are. Start again from the dashboard.", 502);
    }
    const isOwner = sameLogin(user.login, settings.allowedLogin);
    if (!isOwner) {
      const req = await db.recordAccessRequest({ login: user.login, name: user.name, avatar_url: user.avatarUrl });
      if (req.status === "pending") {
        if (c.req.header("cookie")?.includes(`__Host-${SESSION}=`)) deleteCookie(c, SESSION, HOST_COOKIE);
        log.info(`sign-in awaiting approval: ${user.login}`);
        return c.redirect("/awaiting-approval", 302);
      }
      if (req.status === "denied") {
        if (c.req.header("cookie")?.includes(`__Host-${SESSION}=`)) deleteCookie(c, SESSION, HOST_COOKIE);
        log.warning(`sign-in refused: ${user.login} is denied`);
        return c.redirect("/not-allowed", 302);
      }
    }
    const role = isOwner ? "owner" : "member";
    const value: Session = { ...user, role, exp: nowS() + SESSION_TTL_S };
    await setSignedCookie(c, SESSION, encode(value), settings.sessionSecret, cookie(SESSION_TTL_S, "Strict"));
    log.info(`sign-in: ${user.login} (${role})`);
    if (pending.connect && connector) {
      if (!isOwner) return c.redirect(connectResult("refused"), 302);
      const { connect } = pending;
      if (typeof connect.draft !== "string") return c.redirect(connectResult("refused"), 302);
      if (connect.kind === "install" && !Number.isSafeInteger(connect.installation))
        return c.redirect(connectResult("refused"), 302);
      if (connect.kind !== "install" && connect.kind !== "sync") return c.redirect(connectResult("refused"), 302);
      return c.redirect(connectResult(await finishConnect(connector, connect, user.login, userToken)), 302);
    }
    return c.redirect(safeNext(pending.next, settings.publicUrl), 302);
  });

  // A form POST from the dashboard itself: csrf() refuses one whose Origin is another site.
  app.post("/auth/signout", csrf({ origin: settings.publicUrl }), (c) => {
    deleteCookie(c, SESSION, HOST_COOKIE);
    return c.redirect("/signed-out", 303);
  });

  // Every state-changing API route (the operator actions, the chat's history and agent endpoint): a form
  // POST from another site carries the operator's cookie, so csrf() refuses one whose Origin is not ours.
  // A JSON POST from another site needs a CORS preflight, which only this origin passes.
  app.use(`${DASHBOARD_API}/*`, csrf({ origin: settings.publicUrl }));

  app.get(`${DASHBOARD_API}/me`, async (c) => {
    const s = await session(c);
    if (!s) return unauthorized(c);
    return c.json({ login: s.login, name: s.name, avatarUrl: s.avatarUrl, role: s.role } satisfies CurrentUser);
  });

  /** Store the connection(s) that GitHub lists for the signed-in owner who started the draft; the draft is single-use. */
  async function finishConnect(
    connector: Connector,
    connect: PendingConnect,
    login: string,
    userToken: string,
  ): Promise<ConnectResult> {
    const draft = await connector.draft(connect.draft);
    if (!draft) return "expired";
    if (!sameLogin(draft.owner_login, login)) {
      await connector.discard(draft);
      return "refused";
    }
    let accessible: Array<number>;
    try {
      accessible = await userInstallations(settings, userToken);
    } catch (error) {
      log.warning(
        `connect: GitHub could not list ${login}'s installations: ${error instanceof Error ? error.message : "error"}`,
      );
      await connector.discard(draft);
      return "error";
    }
    if (connect.kind === "install") {
      if (!accessible.includes(connect.installation)) {
        log.warning(`connect refused: ${login} cannot access installation ${connect.installation}`);
        await connector.discard(draft);
        return "refused";
      }
      await connector.complete(draft, connect.installation);
      log.info(`connect: ${login} connected installation ${connect.installation}`);
      return "done";
    }
    if (accessible.length === 0) {
      await connector.discard(draft);
      return "none";
    }
    try {
      await connector.completeAll(draft, accessible);
    } catch (error) {
      log.warning(
        `connect: could not store ${login}'s installations: ${error instanceof Error ? error.message : "error"}`,
      );
      await connector.discard(draft);
      return "error";
    }
    log.info(`connect: ${login} synced installations [${accessible.join(", ")}]`);
    return "done";
  }

  // Starting a connect or sync is the owner's; a member is refused with 403.
  app.post(`${DASHBOARD_API}/connections`, async (c) => {
    const auth = await ownerSession(c);
    if ("response" in auth) return auth.response;
    if (!connector) return c.json({ error: "connecting GitHub is not available" }, 404);
    try {
      return c.json({ url: await connector.start(auth.session.login) } satisfies ConnectStarted, 201);
    } catch (error) {
      log.warning(`connect: could not start: ${error instanceof Error ? error.message : "error"}`);
      return c.json({ error: "GitHub could not be reached to start connecting. Try again." }, 502);
    }
  });

  app.post(`${DASHBOARD_API}/connections/sync`, async (c) => {
    const auth = await ownerSession(c);
    if ("response" in auth) return auth.response;
    if (!connector) return c.json({ error: "connecting GitHub is not available" }, 404);
    return c.json({ url: await connector.startSync(auth.session.login) } satisfies ConnectStarted, 201);
  });

  app.get(`${DASHBOARD_API}/factories`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    return c.json({
      factories: settings.factories.map((f) => ({
        name: f.name,
        ...(f.definition.blueprint?.format === "0.1" ? { blueprintFormat: "0.1" as const } : {}),
      })),
      registrations: (await registry?.registered()) ?? [],
    } satisfies FactoryList);
  });

  // The registry's routes are the owner's; a member is refused with 403.
  app.get(`${DASHBOARD_API}/repositories`, async (c) => {
    const auth = await ownerSession(c);
    if ("response" in auth) return auth.response;
    if (!registry) return c.json({ error: "the registry is not available" }, 404);
    try {
      return c.json((await registry.repositories()) satisfies RepositoryList);
    } catch (error) {
      if (error instanceof ListingError) return c.json({ error: error.message }, 502);
      throw error;
    }
  });

  app.post(`${DASHBOARD_API}/repositories`, async (c) => {
    const auth = await ownerSession(c);
    if ("response" in auth) return auth.response;
    if (!registry) return c.json({ error: "the registry is not available" }, 404);
    const repo = ((await jsonBody(c)) as Partial<RegisterRepositoryRequest> | null)?.repo;
    if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo))
      return badRequest(c, 'the body must be {"repo": "owner/name"}');
    try {
      const outcome = await registry.register(repo);
      if (outcome.kind === "not_visible")
        return c.json({ error: `no connected GitHub account lets the factory see ${repo}` }, 404);
      if (outcome.kind === "already_registered") return c.json({ error: `${repo} is already registered` }, 409);
      if (outcome.kind === "ids_pending")
        return c.json(
          { error: "the factory is still reading its registered repositories; try again in a minute" },
          409,
        );
      return c.json({ repo: outcome.repo }, 201);
    } catch (error) {
      if (error instanceof ListingError) return c.json({ error: error.message }, 502);
      throw error;
    }
  });

  // Access requests: only the owner can see the list and approve or deny each pending request.
  const accessView = (r: AccessRequestRow): AccessRequest => ({
    login: r.login,
    name: r.name,
    avatarUrl: r.avatar_url,
    status: r.status,
    requestedAt: r.requested_at.toISOString(),
    decidedAt: r.decided_at ? r.decided_at.toISOString() : null,
  });

  app.get(`${DASHBOARD_API}/access-requests`, async (c) => {
    const auth = await ownerSession(c);
    if ("response" in auth) return auth.response;
    return c.json({ requests: (await db.accessRequests()).map(accessView) } satisfies AccessRequestList);
  });

  for (const [action, decision] of [
    ["approve", "approved"],
    ["deny", "denied"],
  ] as const) {
    app.post(`${DASHBOARD_API}/access-requests/:login/${action}`, async (c) => {
      const auth = await ownerSession(c);
      if ("response" in auth) return auth.response;
      const login = c.req.param("login");
      if (sameLogin(login, settings.allowedLogin))
        return c.json({ error: "the owner's access cannot be changed" }, 400);
      const outcome = await db.decideAccessRequest(login, decision);
      if (outcome.kind === "not_found") return c.json({ error: "no such access request" }, 404);
      if (outcome.kind === "already_decided")
        return c.json({ error: `${outcome.request.login} was already ${outcome.request.status}` }, 409);
      return c.json(accessView(outcome.request) satisfies AccessRequest);
    });
  }

  app.get(`${F}/definition`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    return c.json(definitionList(factory.definition, settings.githubWebUrl));
  });

  app.get(`${F}/definition/file`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    const result = definitionFile(factory.definitionFiles, c.req.query("path") ?? "");
    return "file" in result ? c.json(result.file) : c.json({ error: result.error }, result.status);
  });

  app.get(`${F}/settings`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    return c.json(
      factorySettings(
        {
          definition: factory.definition,
          githubAppId: settings.githubAppId,
          notifierConfigured: settings.notifierConfigured,
          allowedLogin: settings.allowedLogin,
          githubWebUrl: settings.githubWebUrl,
        },
        (text) => factory.redactor.text(text),
      ),
    );
  });

  app.get(`${DASHBOARD_API}/runs`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    return c.json({ runs: await views.runs() } satisfies RunList);
  });

  const newRunBody = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("task"), issue: z.number().int().positive() }),
    z.object({ kind: z.literal("question"), text: z.string().trim().min(1).max(MAX_FOLLOW_UP_LENGTH) }),
  ]) satisfies z.ZodType<NewRunRequest>;

  app.post(`${F}/runs`, async (c) => {
    const user = await session(c);
    if (!user) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    const parsed = newRunBody.safeParse(await jsonBody(c, {}));
    if (!parsed.success) return badRequest(c, "Enter an issue number or a question.");
    return act(c, () => actions.createOperatorRun(factory.name, user.login, parsed.data), 201);
  });

  app.get(`${DASHBOARD_API}/runs/:id`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const run = await views.run(c.req.param("id"));
    return run ? c.json(run satisfies RunDetail) : c.json({ error: "no such run" }, 404);
  });

  app.get(`${DASHBOARD_API}/runs/:id/tries/:tryId/transcript`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const run = await db.getRun(c.req.param("id"));
    const step = run && (await db.stepsForRun(run.id)).find((s) => s.id === c.req.param("tryId"));
    if (!run || !step) return c.json({ error: "no such try" }, 404);
    const files = await recordedFiles(settings.dataDir, run.id, step);
    for (const [kind, file] of Object.entries(files)) {
      if (file.size > limit) {
        const what = kind === "stderr" ? "Its stderr" : "This try's transcript";
        return c.json(
          {
            error: `${what} is ${megabytes(file.size)}, too large to show here (the limit is ${megabytes(limit)}). It is in the run's data directory on the factory host.`,
          },
          413,
        );
      }
    }
    const read = async (file: StoredFile | undefined) => (file ? readFile(file.path, "utf8") : null);
    const transcript = await read(files.transcript);
    // The events come from the text this response carries: the stored, already-redacted file.
    const { events, lineCount } =
      transcript === null ? { events: [], lineCount: 0 } : readTranscript(step.provider, transcript);
    return c.json({ transcript, stderr: await read(files.stderr), events, lineCount } satisfies TryTranscript);
  });

  // Operator actions: the chat's approval cards call them once the operator clicks Approve.
  // The gate actions (route, reply) act on a blueprint gate's wait, whose ID is the stage's: they are not in the chat's approval set.
  const runActions: Record<RunAction | "route" | "reply", (c: Context, id: string) => Promise<Response>> = {
    approve: async (c, id) => {
      const parsed = approveBodySchema.safeParse(await jsonBody(c));
      if (!parsed.success) return badRequest(c, GATE_BODY);
      return act(c, () => actions.approveRun(id, parsed.data.stateSeq));
    },
    decline: async (c, id) => {
      const parsed = declineBodySchema.safeParse(await jsonBody(c));
      if (!parsed.success) return badRequest(c, `the body must be {"stateSeq": number, "note": string}: ${GATE_BODY}`);
      return act(c, () => actions.declineRun(id, parsed.data.stateSeq, parsed.data.note));
    },
    answer: async (c, id) => {
      const parsed = answerBodySchema.safeParse(await jsonBody(c));
      if (!parsed.success)
        return badRequest(
          c,
          `the body must be {"answer": string, "stateSeq": number}: it must carry "stateSeq", the run's stateSeq when the operator saw its questions`,
        );
      return act(c, () => actions.answerRun(id, parsed.data.answer, parsed.data.stateSeq));
    },
    "request-changes": async (c, id) => {
      const parsed = requestChangesBodySchema.safeParse(await jsonBody(c));
      if (!parsed.success)
        return badRequest(c, `the body must be {"stateSeq": number, "feedback": string}: ${GATE_BODY}`);
      return act(c, () => actions.requestChangesRun(id, parsed.data.stateSeq, parsed.data.feedback));
    },
    route: async (c, id) => {
      const parsed = routeBodySchema.safeParse(await jsonBody(c));
      if (!parsed.success) return badRequest(c, `the body must be {"stateSeq": number, "route": string}: ${GATE_BODY}`);
      return act(c, () => actions.routeRun(id, parsed.data.stateSeq, parsed.data.route));
    },
    reply: async (c, id) => {
      const parsed = replyBodySchema.safeParse(await jsonBody(c));
      if (!parsed.success) return badRequest(c, `the body must be {"stateSeq": number, "reply": string}: ${GATE_BODY}`);
      return act(c, () => actions.replyRun(id, parsed.data.stateSeq, parsed.data.reply));
    },
    retry: async (c, id) => {
      // The note is optional: no body is no note.
      const parsed = retryBodySchema.safeParse(await jsonBody(c, {}));
      if (!parsed.success) return badRequest(c, 'the body must be {"note"?: string}');
      return act(c, () => actions.retryRun(id, parsed.data.note));
    },
  };
  for (const [action, run] of Object.entries(runActions)) {
    app.post(`${DASHBOARD_API}/runs/:id/${action}`, async (c) => {
      if (!(await session(c))) return unauthorized(c);
      return run(c, c.req.param("id"));
    });
    // A Run Thread's cards: the action reaches only the run the thread is bound to.
    app.post(`${F}/threads/:threadId/runs/:runId/${action}`, async (c) => {
      if (!(await session(c))) return unauthorized(c);
      const factory = factoryOf(c);
      if (!factory) return noFactory(c);
      const thread = await db.runThread(factory.name, c.req.param("threadId"));
      if (thread?.run.id !== c.req.param("runId"))
        return c.json({ error: "this thread can act only on its own run" }, 404);
      return run(c, thread.run.id);
    });
  }

  for (const [action, invoke] of [
    ["stop", (id: string, stateSeq?: number) => actions.stopRun(id, stateSeq)],
    ["continue", (id: string, stateSeq?: number) => actions.continueRun(id, stateSeq)],
    ["cancel", (id: string, stateSeq?: number) => actions.cancelRun(id, stateSeq)],
  ] as const) {
    app.post(`${DASHBOARD_API}/runs/:id/${action}`, async (c) => {
      if (!(await session(c))) return unauthorized(c);
      const parsed = lifecycleBodySchema.safeParse(await jsonBody(c, {}));
      if (!parsed.success) return badRequest(c, 'the body must be {"stateSeq"?: number}');
      return act(c, () => invoke(c.req.param("id"), parsed.data.stateSeq));
    });
  }

  // Restart also says where the new run starts.
  app.post(`${DASHBOARD_API}/runs/:id/restart`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const parsed = restartBodySchema.safeParse(await jsonBody(c, {}));
    if (!parsed.success)
      return badRequest(c, 'the body must be {"stateSeq"?: number, "workspace"?: "new-worktree" | "current-checkout"}');
    return act(c, () => actions.restartRun(c.req.param("id"), parsed.data.stateSeq, parsed.data.workspace));
  });

  // Rewind and Rerun: each names the reached step to go back to. The engine refuses an unreached step (invalid).
  for (const [action, invoke] of [
    [
      "rewind",
      (id: string, step: string, stateSeq?: number, revert?: boolean) => actions.rewindRun(id, step, stateSeq, revert),
    ],
    [
      "rerun",
      (id: string, step: string, stateSeq?: number, revert?: boolean) => actions.rerunRun(id, step, stateSeq, revert),
    ],
  ] as const) {
    app.post(`${DASHBOARD_API}/runs/:id/${action}`, async (c) => {
      if (!(await session(c))) return unauthorized(c);
      const parsed = stepActionBodySchema.safeParse(await jsonBody(c, {}));
      if (!parsed.success)
        return badRequest(c, 'the body must be {"step": string, "stateSeq"?: number, "revert"?: boolean}');
      return act(c, () => invoke(c.req.param("id"), parsed.data.step, parsed.data.stateSeq, parsed.data.revert));
    });
  }

  // The chat: its history and its AG-UI agent endpoint (chat-routes.ts), behind the same sign-in. The routes
  // follow services.chat: the process builds a new chat when a factory starts, and a request meets the current one.
  const runThread = async (id: string) => {
    const thread = await db.runThreadById(id);
    return (
      thread && {
        factory: thread.run.factory,
        state: thread.run.state,
        foremanSession:
          settings.factories.find((factory) => factory.name === thread.run.factory)?.definition.blueprint?.format ===
          "0.1",
      }
    );
  };
  let mounted: { chat: ChatServices; routes: { fetch(request: Request): Response | Promise<Response> } } | undefined;
  app.use(`${CHAT_API}/*`, async (c, next) => {
    const chat = services.chat;
    if (!chat) return next();
    if (mounted?.chat !== chat)
      mounted = { chat, routes: chatRoutes(CHAT_API, chat, { user: session, runThread, origin: settings.publicUrl }) };
    return mounted.routes.fetch(c.req.raw);
  });

  app.get(`${F}/threads`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    return c.json({ threads: await threads.list(factory.name) } satisfies RunThreadList);
  });

  app.get(`${F}/threads/:threadId`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    const thread = await threads.read(factory.name, c.req.param("threadId"));
    return thread ? c.json(thread satisfies RunThreadDetail) : c.json({ error: "no such thread" }, 404);
  });

  const followUpBody = z.object({ text: z.string().trim().min(1).max(MAX_FOLLOW_UP_LENGTH) }).strict();
  const decisionBody = z.object({ approve: z.boolean() }).strict();
  app.post(`${F}/threads/:threadId/follow-ups`, async (c) => {
    const user = await session(c);
    if (!user) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    const thread = await db.runThread(factory.name, c.req.param("threadId"));
    if (!thread) return c.json({ error: "no such thread" }, 404);
    const body = followUpBody.safeParse(await jsonBody(c));
    if (!body.success) return badRequest(c, "enter a follow-up of up to 16,000 characters");
    return act(c, () => actions.sendFollowUp(thread.run.id, user.login, body.data.text));
  });

  app.post(`${F}/threads/:threadId/follow-ups/:id/decision`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    const thread = await db.runThread(factory.name, c.req.param("threadId"));
    if (!thread) return c.json({ error: "no such thread" }, 404);
    const body = decisionBody.safeParse(await jsonBody(c));
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!body.success || !id.success) return badRequest(c, "choose whether to approve the proposal");
    return act(c, () => actions.decideFollowUp(thread.run.id, id.data, body.data.approve));
  });

  app.get(`${F}/runs/:runId/thread`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    const lookup = await threads.ofRun(factory.name, c.req.param("runId"));
    return lookup ? c.json(lookup satisfies RunThreadLookup) : c.json({ error: "no such run" }, 404);
  });

  // Idempotent: a run has at most one thread, so this answers with the existing one when there is one.
  app.post(`${F}/runs/:runId/thread`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    const thread = await threads.getOrCreate(factory.name, c.req.param("runId"));
    return thread ? c.json(thread satisfies RunThreadSummary) : c.json({ error: "no such run" }, 404);
  });

  app.get(`${F}/workers`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    return c.json({
      workers: workerSummaries(factory.definition, (text) => factory.redactor.text(text)).map((w) => w.summary),
    } satisfies WorkerList);
  });

  app.get(`${F}/workers/:name`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    const redact = (text: string) => factory.redactor.text(text);
    const found = workerSummaries(factory.definition, redact).find((w) => w.worker.name === c.req.param("name"));
    if (!found) return c.json({ error: "no such worker" }, 404);
    const { worker, summary: base } = found;
    const roles = [...new Set(base.steps.map((state) => RECORD_ROLE[assignmentFor(factory.definition, state).kind]))];
    return c.json({
      ...base,
      model: worker.model,
      modelIsDefault: worker.inherits.model,
      effort: worker.effort ?? null,
      effortIsDefault: worker.inherits.effort,
      runner: worker.runner,
      runnerIsDefault: worker.inherits.runner,
      // A Worker's own skill replaces the factory skill of its name in the sandbox (steps.ts loadInputs).
      skills: [
        ...factory.definition.skills
          .filter((s) => !worker.skills.some((own) => own.name === s.name))
          .map((s) => ({ ...s, scope: "factory" as const })),
        ...worker.skills.map((s) => ({ ...s, scope: "worker" as const })),
      ].map((s) => ({ ...s, description: redact(s.description) })),
      mcpServers: [],
      secrets: [...factory.definition.sandboxSecrets],
      prompt: redact(worker.prompt),
      // Another Worker of the same kind records the same role: only the steps of this Worker's own stages are its tries.
      tries: (await db.recentSteps(factory.name, roles, base.steps, RECENT_TRIES)).map((step) =>
        recentTry(step, redact),
      ),
    } satisfies WorkerDetail);
  });

  app.get(`${F}/automations`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    const runs = (await db.listRuns()).filter((r) => r.factory === factory.name);
    const automations = [...factory.definition.automations]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, a]): AutomationSummary => {
        const trigger = a.triggers[0] ?? {};
        const filter = (trigger.filter ?? {}) as Record<string, unknown>;
        return {
          name,
          provider: String(trigger.provider ?? ""),
          event: String(trigger.event ?? ""),
          filter: {
            repositories: [...matcherOf(filter.repos).in],
            assignees: [...matcherOf(filter.assignees).in],
            labels: [...matcherOf(filter.labels).in],
            authors: [...matcherOf(filter.authors).in],
            exclude: {
              repositories: [...matcherOf(filter.repos).notIn],
              assignees: [...matcherOf(filter.assignees).notIn],
              labels: [...matcherOf(filter.labels).notIn],
              authors: [...matcherOf(filter.authors).notIn],
            },
          },
          instruction: factory.redactor.text(a.instruction),
          runs: runs.filter((r) => r.automation === name).map((r) => summary(r, (text) => factory.redactor.text(text))),
        };
      });
    return c.json({ automations } satisfies AutomationList);
  });

  app.get(`${F}/stakes`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const factory = factoryOf(c);
    if (!factory) return noFactory(c);
    const redact = (text: string) => factory.redactor.text(text);
    const [schedules, history] = await Promise.all([
      db.stakeSchedules(factory.name),
      db.stakeGradeHistory(factory.name),
    ]);
    const gradesByStake = new Map<string, Array<StakeGradeHistoryEntry>>();
    for (const entry of history) {
      const list = gradesByStake.get(entry.stake) ?? [];
      list.push(gradeEntry(entry, redact));
      gradesByStake.set(entry.stake, list);
    }
    const summaries = summarizeStakes(factory.definition.stakes, schedules, factory.definition.scheduler);
    const stakes: Array<StakeSummary> = summaries.map((s) => ({
      name: s.name,
      state: s.state,
      rule: redact(s.rule),
      check: redactStakeCheck(s.check, redact),
      suspended: s.suspended,
      gapDays: s.gap_days,
      easePercent: s.ease_percent,
      lapses: s.lapses,
      dueAt: s.due_at ? s.due_at.toISOString() : null,
      grades: gradesByStake.get(s.name) ?? [],
    }));
    const deletedStakes: Array<DeletedStakeHistory> = [...gradesByStake.entries()]
      .filter(([name]) => !factory.definition.stakes.has(name))
      .sort(([a], [b]) => codepointCompare(a, b))
      .map(([name, grades]) => ({ name, grades }));
    return c.json({ stakes, deletedStakes } satisfies StakeList);
  });

  app.all(`${DASHBOARD_API}/*`, async (c) =>
    (await session(c)) ? c.json({ error: "not found" }, 404) : unauthorized(c),
  );

  const notFound = (c: Context) => c.json({ error: "not found" }, 404);
  app.notFound(notFound);
  app.onError((e, c) => {
    // A middleware's refusal (csrf() on sign-out) keeps its own status.
    if (e instanceof HTTPException) return c.json({ error: e.message || "refused" }, e.status);
    log.exception(`dashboard: ${c.req.method} ${c.req.path} failed`, e);
    return c.json({ error: "internal error" }, 500);
  });
  // Paths that are never pages: the shell must not answer them.
  for (const prefix of ["/api", "/auth", "/healthz"]) app.all(`${prefix}/*`, notFound).all(prefix, notFound);

  // The browser app: its files, and the shell for every other page (the SPA routes it).
  const { staticDir } = settings;
  if (!existsSync(join(staticDir, SHELL))) {
    log.warning(`dashboard: no built browser app in ${staticDir} (bun run build)`);
    return app;
  }
  app.get(
    "/assets/*",
    serveStatic({
      root: staticDir,
      onFound: (_p, c) => void c.header("Cache-Control", "public, max-age=31536000, immutable"),
    }),
    notFound,
  );
  const shell = readFileSync(join(staticDir, SHELL), "utf8");
  app.get("*", (c) => {
    c.header("Cache-Control", "no-store");
    return c.html(shell);
  });
  return app;
}

/** Where GitHub sends the browser back: the GitHub App's Callback URL (docs/running.md, "Dashboard"). */
const callbackUrl = (settings: DashboardSettings) => `${settings.publicUrl}/auth/callback`;

/** How the connect flow ended; the dashboard opens with the add dialog showing it (`?connect=`). */
type ConnectResult = "done" | "none" | "expired" | "refused" | "error";
const connectResult = (result: ConnectResult) => `/runs?connect=${result}`;

const GITHUB_HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "factory-dashboard",
} as const;

/** Exchange the OAuth code for the user's token. The session keeps none: the caller uses it and drops it. */
async function exchangeCode(settings: DashboardSettings, code: string): Promise<string> {
  const signal = AbortSignal.timeout(15_000);
  const r = await fetch(`${settings.githubWebUrl}/login/oauth/access_token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      code,
      redirect_uri: callbackUrl(settings),
    }),
    signal,
  });
  const token = (await r.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!r.ok || !token.access_token)
    throw new Error(`token exchange: HTTP ${r.status}${token.error ? ` ${token.error}` : ""}`);
  return token.access_token;
}

/** The installations of the App that GitHub lets the token's user access. */
async function userInstallations(settings: DashboardSettings, token: string): Promise<Array<number>> {
  const ids: Array<number> = [];
  for (let page = 1; ; page++) {
    const r = await fetch(`${settings.githubApiUrl}/user/installations?per_page=100&page=${page}`, {
      headers: { ...GITHUB_HEADERS, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`GET /user/installations: HTTP ${r.status}`);
    const { installations } = (await r.json()) as { installations?: Array<{ id?: unknown }> };
    const found = (installations ?? []).flatMap(({ id }) => (typeof id === "number" ? [id] : []));
    ids.push(...found);
    if ((installations ?? []).length < 100) return ids;
  }
}

/** Read who the token belongs to. */
async function githubUser(settings: DashboardSettings, token: string): Promise<Omit<CurrentUser, "role">> {
  const u = await fetch(`${settings.githubApiUrl}/user`, {
    headers: { ...GITHUB_HEADERS, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!u.ok) throw new Error(`GET /user: HTTP ${u.status}`);
  const body = (await u.json()) as { login?: unknown; name?: unknown; avatar_url?: unknown };
  if (typeof body.login !== "string" || body.login === "") throw new Error("GET /user: no login");
  return {
    login: body.login,
    name: typeof body.name === "string" && body.name.trim() !== "" ? body.name : body.login,
    avatarUrl: typeof body.avatar_url === "string" ? body.avatar_url : "",
  };
}
