/**
 * The dashboard: the browser app's static files (apps/browser) and its JSON API, behind sign-in
 * with the factory's GitHub App (OAuth web flow) and one allowed GitHub login.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import type { AgentDetail, AgentLane, AgentList, AgentRecentTry, AgentSummary, AutomationList, AutomationSummary, AgentTry, CurrentUser, FactorySummary, PhaseKind, RunActionResult, RunDetail, RunList, RunStateClass, RunSummary, TimelinePhase, TryResult, TryToolCalls, TryTranscript, WorkspaceEvent } from "@factory/api";
import type { AbstractAgent } from "@ag-ui/client";
import { CopilotRuntime } from "@copilotkit/runtime/v2";
import { createCopilotHonoHandler } from "@copilotkit/runtime/v2/hono";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Server } from "node:http";

import { Hono, type Context } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { parseSigned } from "hono/utils/cookie";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import type { CookieOptions } from "hono/utils/cookie";

import { listen } from "./api.js";
import type { ChatHistory, ChatHistoryItem, ChatHistoryStore } from "./chat-store.js";
import { DATA_DIR, NoAgentError, REDACTION_POLICY, STATE_AGENT, type Agent, type Config } from "./config.js";
import type { Db, Effect, Run, RunState, Step, StepOfRun } from "./db.js";
import { PIPELINE, RunActionError, runPhase, TERMINAL, type Engine, type RunPhase } from "./engine.js";
import { definitionFile, definitionList, factorySettings, snapshotDefinition, type DefinitionSnapshot, type DefinitionSource, type SettingsSources } from "./dashboard-definition.js";
import { GITHUB_APP_DIR } from "./github-app.js";
import { getLogger } from "./log.js";
import { repoRoot } from "./paths.js";
import { redactJson, Redactor } from "./redact.js";
import { sameSecret } from "./secrets-compare.js";
import { finalMessage as transcriptFinalMessage, toolCalls as transcriptToolCalls } from "./transcript-ticks.js";
import { pullRequestOf, pushOf } from "./workspace-effects.js";

const log = getLogger("factory.dashboard");

/** Everything the dashboard needs from the deployment. Built by dashboardFromDeployment. */
export interface DashboardSettings {
  /** `name` in factory.yaml. */
  factoryName: string;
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
  /** The definition's redaction policy: recorded text (state reasons, step outcomes and errors) passes through it before it leaves the factory. */
  redactor: Pick<Redactor, "text">;
  /** The loaded definition: an agent sub-lane is named after the agent that has the step's role; the Agents and Automations screens show the rest. */
  definition: Pick<Config, "agentForRole" | "agentForState" | "agents" | "automations" | "skills" | "sandboxSecrets"> & DefinitionSource & SettingsSources["definition"];
  /** The definition's files, read and redacted when it loaded (snapshotDefinition). */
  definitionFiles: DefinitionSnapshot;
  /** The GitHub App's id (app-id in the App's settings directory); null when there is none. */
  githubAppId: string | null;
  /** Whether the deployment sets the notifier's webhook URL. Only this, never the URL, reaches the screens. */
  notifierConfigured: boolean;
  /** The run data root (FACTORY_DATA_DIR): a try's transcripts live in <dataDir>/runs/<run>/transcripts. */
  dataDir: string;
  /** The largest transcript or stderr file the dashboard reads (TRANSCRIPT_LIMIT_BYTES unless a test sets it). */
  transcriptLimitBytes?: number;
}

/**
 * The browser holds a whole transcript in memory to pair calls with results, and the Raw tab draws
 * every line, so a larger file is refused rather than streamed: streaming would not shrink what the
 * browser keeps. A step of 80 turns writes a few MB; this leaves room for long tool outputs.
 */
export const TRANSCRIPT_LIMIT_BYTES = 16 * 1024 * 1024;

export interface Deployment {
  env: NodeJS.ProcessEnv;
  /** The GitHub App's settings directory (github-app.ts): client-id and client-secret sit next to app-id. */
  appDir?: string;
}

/** The session cookie's signing secret: the deployment secret deploy/init.sh generates. */
export const SESSION_SECRET_FILE = "dashboard-session-secret";

function readTrimmed(path: string): string | null {
  try {
    const v = readFileSync(path, "utf-8").trim();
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
export function dashboardFromDeployment(cfg: Config, dep: Deployment): DashboardSettings | { missing: string[] } {
  const { env } = dep;
  const appDir = dep.appDir ?? GITHUB_APP_DIR;
  const secretsDir = env.FACTORY_SECRETS_DIR ?? "/run/factory-secrets";
  const publicUrl = env.FACTORY_PUBLIC_URL || null;
  const allowedLogin = env.FACTORY_DASHBOARD_LOGIN?.trim() || null;
  const clientId = readTrimmed(join(appDir, "client-id"));
  const clientSecret = readTrimmed(join(appDir, "client-secret"));
  const sessionSecret = readTrimmed(join(secretsDir, SESSION_SECRET_FILE));
  const missing: string[] = [];
  if (!publicUrl) missing.push("FACTORY_PUBLIC_URL");
  if (!allowedLogin) missing.push("FACTORY_DASHBOARD_LOGIN");
  if (!clientId) missing.push(join(appDir, "client-id"));
  if (!clientSecret) missing.push(join(appDir, "client-secret"));
  if (!sessionSecret || sessionSecret.length < 32) missing.push(`${join(secretsDir, SESSION_SECRET_FILE)} (at least 32 characters)`);
  if (missing.length > 0) return { missing };
  // The dashboard's own secrets are redacted wherever the definition's text is shown, even though no policy lists them.
  const privateKey = readTrimmed(join(appDir, "private-key.pem"));
  const redactor = new Redactor(cfg.definitionPath(REDACTION_POLICY), [...(privateKey ? [privateKey] : []), clientSecret!, sessionSecret!]);
  return {
    factoryName: cfg.name,
    publicUrl: new URL(baseUrl("FACTORY_PUBLIC_URL", publicUrl!)).origin,
    allowedLogin: allowedLogin!,
    clientId: clientId!,
    clientSecret: clientSecret!,
    sessionSecret: sessionSecret!,
    githubWebUrl: baseUrl("FACTORY_GITHUB_WEB_URL", env.FACTORY_GITHUB_WEB_URL || "https://github.com"),
    githubApiUrl: baseUrl("FACTORY_GITHUB_API_URL", env.FACTORY_GITHUB_API_URL || "https://api.github.com"),
    staticDir: join(repoRoot(), "apps", "browser", "dist", "client"),
    redactor,
    definition: cfg,
    definitionFiles: snapshotDefinition(cfg, (text) => redactor.text(text)),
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
  if (!next || !next.startsWith("/") || next.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(next)) return "/";
  let u: URL;
  try {
    u = new URL(next, origin);
  } catch {
    return "/";
  }
  // Check what is returned, not only what came in: URL() collapses dot segments, so
  // "/a/..//evil.com" becomes the scheme-relative "//evil.com".
  const path = u.pathname + u.search + u.hash;
  if (u.origin !== origin || u.pathname.startsWith("/auth/") || path.startsWith("//") || path.startsWith("/\\")) return "/";
  return path;
}

/** GitHub logins are case-insensitive. */
const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
function decode<T>(v: string): T | null {
  try {
    return JSON.parse(Buffer.from(v, "base64url").toString("utf-8")) as T;
  } catch {
    return null;
  }
}

const nowS = () => Math.floor(Date.now() / 1000);

interface Session extends CurrentUser {
  /** Expiry, seconds since the epoch. */
  exp: number;
}

interface SignIn {
  state: string;
  next: string;
  exp: number;
}

/** The dashboard's own port in the container; compose publishes it (FACTORY_DASHBOARD_PORT). The step API keeps 8080. */
export const DASHBOARD_PORT = 8081;

/**
 * The dashboard's server, on its own listener: the browser app, sign-in and the JSON API, and
 * nothing else. The step API and the health check stay on the internal listener (api.ts), so a
 * tunnel to this port exposes only the dashboard.
 */
export function serveDashboard(settings: DashboardSettings, services: DashboardServices, port = DASHBOARD_PORT, host = "0.0.0.0"): Promise<Server> {
  return listen(createDashboardApp(settings, services), port, host);
}

/** What the dashboard reads from the database. */
export type DashboardDb = Pick<Db, "listRuns" | "getRun" | "states" | "stepsForRun" | "effectsForRun" | "recentSteps">;

/** The engine's operator actions (engine.ts): each refuses with a RunActionError. */
export type RunActions = Pick<Engine, "answerRun" | "approveRun" | "retryRun">;

/** The HTTP status of each kind of refused operator action. */
const ACTION_REFUSAL = { not_found: 404, wrong_state: 409, invalid: 400 } as const satisfies Record<RunActionError["kind"], number>;

/** What the dashboard reads and acts through. */
export interface DashboardServices {
  db: DashboardDb;
  actions: RunActions;
  /** The chat's backend; without it the chat's routes answer 404. */
  chat?: ChatServices;
}

export interface ChatServices {
  history: ChatHistoryStore;
  /** The chat's AG-UI agent (chat.ts FactoryChatAgent), served at CHAT_API/agent/CHAT_AGENT/... */
  agent: AbstractAgent;
}

/** The chat agent's id in the AG-UI routes. */
export const CHAT_AGENT = "factory";

/** A thread id the client chose: what assistant-ui and AG-UI generate (UUIDs, nanoids). */
const THREAD_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The key a thread's history is stored under. The client chooses thread ids, so a thread belongs to
 * the login that wrote it: a login reads only its own threads, even with another login's thread id
 * (FACTORY_DASHBOARD_LOGIN changed). THREAD_ID has no ":", so keys of different logins cannot meet.
 */
const historyKey = (login: string, threadId: string) => `${login.toLowerCase()}:${threadId}`;

/** The group of states a run's state belongs to, in the words the Runs list shows. */
export function stateClass(run: Pick<Run, "state" | "pr">): RunStateClass {
  const phase = runPhase(run);
  if (phase === "waiting") return "waiting";
  if (phase !== "done") return "running";
  return run.state === "REJECTED" ? "rejected" : run.state === "ESCALATED" ? "escalated" : "succeeded";
}

/** The ticket fields the dashboard shows (intake.ts Ticket, stored as JSON on the run). */
const ticketOf = (run: Pick<Run, "ticket">) => run.ticket as { repo: string; number: number; title: string; url: string };

function summary(run: Run): RunSummary {
  const ticket = ticketOf(run);
  const klass = stateClass(run);
  // A rejected or escalated run ended when it entered that state; a succeeded one when its PR was last updated.
  const endedAt = TERMINAL.includes(run.state) ? run.state_entered_at : klass === "succeeded" ? run.updated_at : null;
  const pr = run.pr && typeof run.pr.url === "string" && typeof run.pr.number === "number" ? { url: run.pr.url, number: run.pr.number } : null;
  return {
    id: run.id,
    issue: { ref: run.issue_ref, number: ticket.number, title: ticket.title, url: ticket.url },
    state: run.state,
    stateClass: klass,
    startedAt: run.created_at.toISOString(),
    endedAt: endedAt?.toISOString() ?? null,
    fixAttempts: run.fix_attempts,
    pr,
  };
}

/** How the timeline draws a phase, by what a run in its state is doing (the engine's runPhase). */
const PHASE_KIND: Record<Exclude<RunPhase, "done">, PhaseKind> = { queued: "queued", active: "work", waiting: "wait" };

/** What the dashboard does to stored text before it leaves the factory, how it names agents, and what a try's transcript records. */
interface Disclosure {
  redact: (text: string) => string;
  agentName: (role: string) => string;
  /** The tool calls of a step's stored transcript (null: none, or too large to read). */
  toolCalls: (stepId: string) => TryToolCalls | null;
}

function tryResult(step: Step): TryResult {
  switch (step.status) {
    case "pending":
    case "dispatched":
      return "queued";
    case "running":
      return "running";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    default:
      // A verifier's verdict that did not pass rejects the candidate.
      return step.state === "VERIFY" && typeof step.outcome?.verdict === "string" && step.outcome.verdict !== "pass" ? "rejected" : "succeeded";
  }
}

function agentTry(step: Step, position: number, { redact, toolCalls }: Disclosure): AgentTry {
  return {
    id: step.id,
    position,
    try: step.try,
    model: step.model,
    status: step.status,
    result: tryResult(step),
    startedAt: (step.started_at ?? step.created_at).toISOString(),
    endedAt: step.finished_at?.toISOString() ?? null,
    outcome: step.outcome === null ? null : redactJson(step.outcome, redact),
    error: step.error && redact(step.error),
    toolCalls: toolCalls(step.id),
  };
}

/** The agent sub-lanes of each state: one per agent, ordered by first try. Steps without an agent (OPEN_PR) have none. */
function agentLanes(steps: Step[], disclosure: Disclosure): Map<string, AgentLane[]> {
  const byState = new Map<string, Map<string, AgentLane>>();
  const ordered = [...steps].sort((a, b) => (a.started_at ?? a.created_at).getTime() - (b.started_at ?? b.created_at).getTime());
  for (const step of ordered) {
    if (!step.role) continue;
    const agent = disclosure.agentName(step.role);
    const lanes = byState.get(step.state) ?? new Map<string, AgentLane>();
    const lane = lanes.get(agent) ?? { agent, models: [], tries: [] };
    if (step.model && !lane.models.includes(step.model)) lane.models.push(step.model);
    lane.tries.push(agentTry(step, lane.tries.length + 1, disclosure));
    lanes.set(agent, lane);
    byState.set(step.state, lanes);
  }
  return new Map([...byState].map(([state, lanes]) => [state, [...lanes.values()]]));
}

/**
 * The timeline's phases from the run's run_states rows: each row starts a stay that lasts until the
 * next row, or until `endedAt` (null: still there) for the last. A terminal state is no stay.
 * A state the engine does not know counts as a wait, as runPhase classifies it.
 */
function timelinePhases(states: RunState[], steps: Step[], endedAt: string | null, disclosure: Disclosure): TimelinePhase[] {
  const { redact } = disclosure;
  const agents = agentLanes(steps, disclosure);
  const phases = new Map<string, TimelinePhase>();
  states.forEach((move, i) => {
    const phase = runPhase({ state: move.state, pr: null });
    if (phase === "done") return;
    const next = states[i + 1];
    const stay = { startedAt: move.at.toISOString(), endedAt: next ? next.at.toISOString() : endedAt, reason: move.reason && redact(move.reason), attempt: move.attempt };
    const entry = phases.get(move.state) ?? { state: move.state, kind: PHASE_KIND[phase], stays: [], agents: agents.get(move.state) ?? [] };
    entry.stays.push(stay);
    phases.set(move.state, entry);
  });
  // A state the pipeline does not know goes last.
  const order = (state: string) => (PIPELINE.includes(state) ? PIPELINE.indexOf(state) : PIPELINE.length);
  return [...phases.values()].sort((a, b) => order(a.state) - order(b.state));
}

/**
 * The workspace lane's markers: the run branch's pushes, and the PR's opening, from the effects the
 * step handlers record (workspace-effects.ts). The PR marker links the run's PR. A run from before
 * those effects were recorded has none for its PR: its marker stands where the run first entered OPEN_PR.
 */
function workspaceEvents(effects: Effect[], states: RunState[], repoUrl: string, pr: RunSummary["pr"], redact: (text: string) => string): WorkspaceEvent[] {
  const events: WorkspaceEvent[] = [];
  let prOpened: Date | null = null;
  for (const e of effects) {
    const push = pushOf(e);
    if (push) events.push({ kind: "push", at: e.at.toISOString(), branch: redact(push.branch), sha: push.sha, url: `${repoUrl}/commit/${push.sha}` });
    if (pr && pullRequestOf(e)?.number === pr.number) prOpened ??= e.at;
  }
  prOpened ??= states.find((s) => s.state === "OPEN_PR")?.at ?? null;
  if (pr && prOpened) events.push({ kind: "pull_request", at: prOpened.toISOString(), number: pr.number, url: pr.url });
  return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

interface StoredFile {
  path: string;
  size: number;
  mtimeMs: number;
}

/**
 * The transcript and stderr files a step recorded in `steps.transcripts`, as they are on disk: only
 * a path that stays inside the run's own transcripts directory once symlinks are resolved. The
 * request names the try, never a path.
 */
async function recordedFiles(dataDir: string, runId: string, step: Step): Promise<{ transcript?: StoredFile; stderr?: StoredFile }> {
  const exists = (e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  };
  const dir = await realpath(resolve(dataDir, "runs", runId, "transcripts")).catch(exists);
  if (!dir) return {};
  const out: { transcript?: StoredFile; stderr?: StoredFile } = {};
  for (const recorded of step.transcripts ?? []) {
    const path = await realpath(resolve(recorded)).catch(exists);
    if (!path) continue;
    if (!path.startsWith(dir + sep)) {
      log.warning(`dashboard: step ${step.id} records a transcript outside its run's directory; not served`);
      continue;
    }
    const kind = path.endsWith(".stderr.txt") ? "stderr" : path.endsWith(".jsonl") ? "transcript" : null;
    if (!kind) continue;
    const st = await stat(path);
    out[kind] = { path, size: st.size, mtimeMs: st.mtimeMs };
  }
  return out;
}

const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** A transcript's tool calls by file and version: a stored transcript does not change, so each is read once. */
const toolCallsCache = new Map<string, { key: string; value: TryToolCalls }>();
const TOOL_CALLS_CACHE_SIZE = 1000;

async function storedToolCalls(file: StoredFile | undefined, limit: number): Promise<TryToolCalls | null> {
  if (!file || file.size > limit) return null;
  const key = `${file.mtimeMs} ${file.size}`;
  const cached = toolCallsCache.get(file.path);
  if (cached?.key === key) return cached.value;
  const value = transcriptToolCalls(await readFile(file.path, "utf-8"));
  toolCallsCache.delete(file.path);
  toolCallsCache.set(file.path, { key, value });
  if (toolCallsCache.size > TOOL_CALLS_CACHE_SIZE) toolCallsCache.delete(toolCallsCache.keys().next().value!);
  return value;
}

/** Recorded reasons, outcomes and errors can hold agent text: they are redacted like everything else the factory shows. */
function detail(run: Run, states: RunState[], steps: Step[], effects: Effect[], disclosure: Disclosure): RunDetail {
  const { redact } = disclosure;
  const ticket = ticketOf(run);
  // On the GitHub the issue lives on.
  const repoUrl = `${new URL(ticket.url).origin}/${ticket.repo}`;
  const last = states.at(-1);
  const base = summary(run);
  return {
    ...base,
    repo: ticket.repo,
    branch: run.branch ? { name: redact(run.branch), url: `${repoUrl}/tree/${redact(run.branch)}` } : null,
    end: TERMINAL.includes(run.state) && last?.state === run.state ? { state: last.state, at: last.at.toISOString(), reason: last.reason && redact(last.reason) } : null,
    phases: timelinePhases(states, steps, base.endedAt, disclosure),
    workspace: workspaceEvents(effects, states, repoUrl, base.pr, redact),
  };
}

/** The states whose step an agent runs, in pipeline order. */
function agentSteps(definition: DashboardSettings["definition"], agent: Agent): string[] {
  return Object.keys(STATE_AGENT).filter((state) => {
    try {
      return definition.agentForState(state) === agent;
    } catch (e) {
      if (e instanceof NoAgentError) return false;
      throw e;
    }
  });
}

/** The foreman first, then the step agents in pipeline order (an agent that runs no step goes last). */
function agentSummaries(definition: DashboardSettings["definition"], redact: (text: string) => string): { agent: Agent; summary: AgentSummary }[] {
  const order = (steps: string[]) => (steps.length === 0 ? Infinity : Object.keys(STATE_AGENT).indexOf(steps[0]!));
  return [...definition.agents.values()]
    .map((agent) => ({ agent, summary: { name: agent.name, description: redact(agent.description), agentType: agent.agentType, steps: agentSteps(definition, agent) } }))
    .sort((a, b) => Number(b.agent.agentType === "FOREMAN") - Number(a.agent.agentType === "FOREMAN") || order(a.summary.steps) - order(b.summary.steps) || a.agent.name.localeCompare(b.agent.name));
}

const RECENT_TRIES = 25;

function recentTry(step: StepOfRun, redact: (text: string) => string): AgentRecentTry {
  const ticket = ticketOf(step);
  return {
    id: step.id,
    runId: step.run_id,
    issue: { number: ticket.number, title: ticket.title },
    state: step.state,
    try: step.try,
    model: step.model,
    result: tryResult(step),
    startedAt: (step.started_at ?? step.created_at).toISOString(),
    endedAt: step.finished_at?.toISOString() ?? null,
    error: step.error && redact(step.error),
  };
}

/** What assistant-ui appends: a message with an id, its parent's id, and optionally its run config. */
function isHistoryItem(v: Record<string, unknown> | null): v is Record<string, unknown> & ChatHistoryItem {
  if (!v) return false;
  const message = v.message as Record<string, unknown> | null | undefined;
  const isObject = (x: unknown) => x !== null && typeof x === "object" && !Array.isArray(x);
  return isObject(message) && typeof message!.id === "string" && (v.parentId === null || typeof v.parentId === "string") && (v.runConfig === undefined || isObject(v.runConfig));
}

/**
 * The runs as the dashboard shows them: the Runs list and the run page (the HTTP API), and the chat's
 * read tools. Everything stored passes through the redactor first.
 */
export interface RunViews {
  /** Every run, newest first. */
  runs(): Promise<RunSummary[]>;
  /** One run with its timeline; null when there is no such run. */
  run(id: string): Promise<RunDetail | null>;
  /** The final message of a try's stored transcript, redacted; null when it has none (or one too large to read). */
  finalMessage(runId: string, tryId: string): Promise<string | null>;
}

export type RunViewSettings = Pick<DashboardSettings, "redactor" | "dataDir" | "transcriptLimitBytes"> & { definition: Pick<Config, "agentForRole"> };

export function runViews(settings: RunViewSettings, db: Pick<DashboardDb, "listRuns" | "getRun" | "states" | "stepsForRun" | "effectsForRun">): RunViews {
  const limit = settings.transcriptLimitBytes ?? TRANSCRIPT_LIMIT_BYTES;
  const disclosure: Omit<Disclosure, "toolCalls"> = {
    redact: (text) => settings.redactor.text(text),
    agentName: (role) => {
      try {
        return settings.definition.agentForRole(role)?.name ?? role;
      } catch (e) {
        // The definition has no agent for the role (any more): the step's own record names it.
        if (e instanceof NoAgentError) return role;
        throw e;
      }
    },
  };
  return {
    runs: async () => (await db.listRuns()).map(summary),
    async run(id) {
      const run = await db.getRun(id);
      if (!run) return null;
      const steps = await db.stepsForRun(run.id);
      const calls = new Map(await Promise.all(steps.map(async (step) => [step.id, await storedToolCalls((await recordedFiles(settings.dataDir, run.id, step)).transcript, limit)] as const)));
      const toolCalls = (stepId: string) => calls.get(stepId) ?? null;
      return detail(run, await db.states(run.id), steps, await db.effectsForRun(run.id), { ...disclosure, toolCalls });
    },
    async finalMessage(runId, tryId) {
      const step = (await db.stepsForRun(runId)).find((s) => s.id === tryId);
      const file = step && (await recordedFiles(settings.dataDir, runId, step)).transcript;
      if (!file || file.size > limit) return null;
      const message = transcriptFinalMessage(await readFile(file.path, "utf-8"));
      return message === null ? null : disclosure.redact(message);
    },
  };
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function createDashboardApp(settings: DashboardSettings, { db, actions, chat }: DashboardServices): Hono {
  const app = new Hono({ strict: true });
  app.use("*", async (c, next) => {
    await next();
    log.debug(`dashboard: ${c.req.method} ${c.req.path} ${c.res.status}`);
  });
  const cookie = (maxAge: number, sameSite: "Strict" | "Lax"): CookieOptions => ({ ...HOST_COOKIE, httpOnly: true, sameSite, maxAge });

  /** The signed-in user, or null: a valid signature, not expired, and still the allowed login. */
  const session = (c: Context) => sessionOf(c.req.raw);
  async function sessionOf(request: Request): Promise<Session | null> {
    const cookie = request.headers.get("Cookie");
    const raw = cookie ? (await parseSigned(cookie, settings.sessionSecret, `__Host-${SESSION}`))[`__Host-${SESSION}`] : undefined;
    if (!raw) return null;
    const s = decode<Session>(raw);
    // Both cookies share the secret: a sign-in cookie's value moved into the session cookie has no login.
    if (!s || typeof s.login !== "string" || typeof s.exp !== "number" || s.exp <= nowS() || !sameLogin(s.login, settings.allowedLogin)) return null;
    return s;
  }

  const unauthorized = (c: Context) => c.json({ error: "sign in required" }, 401);

  /** Run an operator action and answer with the run as it is now, or with the engine's refusal. */
  async function act(c: Context, action: () => Promise<Run>) {
    try {
      return c.json({ run: summary(await action()) } satisfies RunActionResult);
    } catch (e) {
      if (e instanceof RunActionError) return c.json({ error: e.message }, ACTION_REFUSAL[e.kind]);
      throw e;
    }
  }

  /** The request's JSON object body; null when it is not one. */
  async function jsonBody(c: Context): Promise<Record<string, unknown> | null> {
    const body: unknown = await c.req.json().catch(() => null);
    return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  }
  const badRequest = (c: Context, error: string) => c.json({ error }, 400);

  const limit = settings.transcriptLimitBytes ?? TRANSCRIPT_LIMIT_BYTES;
  const views = runViews(settings, db);
  const disclosure = { redact: (text: string) => settings.redactor.text(text) };

  // No other site may frame the dashboard (its sign-out button) or learn its URLs (the OAuth code).
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "frame-ancestors 'none'");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
  });

  app.get("/auth/signin", async (c) => {
    const state = randomBytes(24).toString("base64url");
    const next = safeNext(c.req.query("next"), settings.publicUrl);
    await setSignedCookie(c, SIGN_IN, encode({ state, next, exp: nowS() + SIGN_IN_TTL_S } satisfies SignIn), settings.sessionSecret, cookie(SIGN_IN_TTL_S, "Lax"));
    const to = new URL(`${settings.githubWebUrl}/login/oauth/authorize`);
    to.searchParams.set("client_id", settings.clientId);
    to.searchParams.set("redirect_uri", callbackUrl(settings));
    to.searchParams.set("state", state);
    to.searchParams.set("allow_signup", "false");
    return c.redirect(to.toString(), 302);
  });

  app.get("/auth/callback", async (c) => {
    const raw = await getSignedCookie(c, settings.sessionSecret, SIGN_IN, "host");
    deleteCookie(c, SIGN_IN, HOST_COOKIE);
    const pending = raw ? decode<SignIn>(raw) : null;
    const state = c.req.query("state") ?? "";
    const code = c.req.query("code") ?? "";
    // A cookie of another kind (a session moved into this one) has no string state.
    if (!pending || typeof pending.state !== "string" || typeof pending.exp !== "number" || pending.exp <= nowS() || !sameSecret(state, pending.state) || code === "") {
      return c.text("sign-in failed: the request expired or did not come from this dashboard. Start again from the dashboard.", 400);
    }
    let user: CurrentUser;
    try {
      user = await githubUser(settings, code);
    } catch (e) {
      log.warning(`sign-in: GitHub refused: ${e instanceof Error ? e.message : "error"}`);
      return c.text("sign-in failed: GitHub did not confirm who you are. Start again from the dashboard.", 502);
    }
    if (!sameLogin(user.login, settings.allowedLogin)) {
      log.warning(`sign-in refused: ${user.login} is not the allowed login`);
      return c.redirect("/not-allowed", 302);
    }
    const value: Session = { ...user, exp: nowS() + SESSION_TTL_S };
    await setSignedCookie(c, SESSION, encode(value), settings.sessionSecret, cookie(SESSION_TTL_S, "Strict"));
    log.info(`sign-in: ${user.login}`);
    return c.redirect(safeNext(pending.next, settings.publicUrl), 302);
  });

  // A form POST from the dashboard itself: csrf() refuses one whose Origin is another site.
  app.post("/auth/signout", csrf({ origin: settings.publicUrl }), (c) => {
    deleteCookie(c, SESSION, HOST_COOKIE);
    return c.redirect("/signed-out", 303);
  });

  app.get(`${DASHBOARD_API}/me`, async (c) => {
    const s = await session(c);
    if (!s) return unauthorized(c);
    return c.json({ login: s.login, name: s.name, avatarUrl: s.avatarUrl } satisfies CurrentUser);
  });

  app.get(`${DASHBOARD_API}/factory`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    return c.json({ name: settings.factoryName } satisfies FactorySummary);
  });

  app.get(`${DASHBOARD_API}/definition`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    return c.json(definitionList(settings.definition));
  });

  app.get(`${DASHBOARD_API}/definition/file`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const result = definitionFile(settings.definitionFiles, c.req.query("path") ?? "");
    return "file" in result ? c.json(result.file) : c.json({ error: result.error }, result.status);
  });

  app.get(`${DASHBOARD_API}/settings`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    return c.json(factorySettings({ definition: settings.definition, githubAppId: settings.githubAppId, notifierConfigured: settings.notifierConfigured, allowedLogin: settings.allowedLogin, githubWebUrl: settings.githubWebUrl }, disclosure.redact));
  });

  app.get(`${DASHBOARD_API}/runs`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    return c.json({ runs: await views.runs() } satisfies RunList);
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
        return c.json({ error: `${what} is ${megabytes(file.size)}, too large to show here (the limit is ${megabytes(limit)}). It is in the run's data directory on the factory host.` }, 413);
      }
    }
    const read = async (file: StoredFile | undefined) => (file ? readFile(file.path, "utf-8") : null);
    return c.json({ transcript: await read(files.transcript), stderr: await read(files.stderr) } satisfies TryTranscript);
  });

  // Operator actions: the chat's approval cards call them once the operator clicks Approve.
  app.post(`${DASHBOARD_API}/runs/:id/approve`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    return act(c, () => actions.approveRun(c.req.param("id")));
  });

  app.post(`${DASHBOARD_API}/runs/:id/answer`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const answer = (await jsonBody(c))?.answer;
    if (typeof answer !== "string") return badRequest(c, "the body must be {\"answer\": string}");
    return act(c, () => actions.answerRun(c.req.param("id"), answer));
  });

  app.post(`${DASHBOARD_API}/runs/:id/retry`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const body = await jsonBody(c);
    const note = body?.note;
    if (!body || (note !== undefined && typeof note !== "string")) return badRequest(c, "the body must be {\"note\"?: string}");
    return act(c, () => actions.retryRun(c.req.param("id"), note));
  });

  // The chat's history, behind assistant-ui's ThreadHistoryAdapter (load, append).
  if (chat) {
    const thread = (c: Context) => {
      const id = c.req.param("threadId") ?? "";
      return THREAD_ID.test(id) ? id : null;
    };
    app.get(`${CHAT_API}/history/:threadId`, async (c) => {
      const s = await session(c);
      if (!s) return unauthorized(c);
      const id = thread(c);
      if (!id) return badRequest(c, "malformed thread id");
      return c.json((await chat.history.load(historyKey(s.login, id))) satisfies ChatHistory);
    });
    app.post(`${CHAT_API}/history/:threadId`, async (c) => {
      const s = await session(c);
      if (!s) return unauthorized(c);
      const id = thread(c);
      if (!id) return badRequest(c, "malformed thread id");
      const item = await jsonBody(c);
      if (!isHistoryItem(item)) return badRequest(c, "the body must be {message: {id: string, ...}, parentId: string | null}");
      const { message, parentId, runConfig } = item;
      await chat.history.append(historyKey(s.login, id), { message, parentId, ...(runConfig ? { runConfig } : {}) });
      return c.body(null, 204);
    });
  }

  // The chat's AG-UI endpoint (CopilotKit runtime), behind sign-in. The runtime keeps each thread
  // for the user identifyUser names, so a thread id works only for the login that started it.
  if (chat) {
    process.env.COPILOTKIT_TELEMETRY_DISABLED = "true";
    const runtime = new CopilotRuntime({
      agents: { [CHAT_AGENT]: chat.agent },
      identifyUser: async (request) => {
        const s = await sessionOf(request);
        if (!s) throw new HTTPException(401, { message: "sign in required" });
        return { id: s.login.toLowerCase(), name: s.name };
      },
    });
    app.use(`${CHAT_API}/*`, async (c, next) => ((await session(c)) ? next() : unauthorized(c)));
    app.route("/", createCopilotHonoHandler({ runtime, basePath: CHAT_API, cors: { origin: settings.publicUrl, credentials: true } }));
  }

  app.get(`${DASHBOARD_API}/agents`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    return c.json({ agents: agentSummaries(settings.definition, disclosure.redact).map((a) => a.summary) } satisfies AgentList);
  });

  app.get(`${DASHBOARD_API}/agents/:name`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const found = agentSummaries(settings.definition, disclosure.redact).find((a) => a.agent.name === c.req.param("name"));
    if (!found) return c.json({ error: "no such agent" }, 404);
    const { agent, summary: base } = found;
    const roles = base.steps.map((state) => STATE_AGENT[state]![1]);
    const redact = disclosure.redact;
    return c.json({
      ...base,
      model: agent.model,
      modelIsDefault: agent.inherits.model,
      effort: agent.effort ?? null,
      effortIsDefault: agent.inherits.effort,
      runner: agent.runner,
      runnerIsDefault: agent.inherits.runner,
      // An agent's own skill replaces the factory skill of its name in the sandbox (steps.ts loadInputs).
      skills: [
        ...settings.definition.skills.filter((s) => !agent.skills.some((own) => own.name === s.name)).map((s) => ({ ...s, scope: "factory" as const })),
        ...agent.skills.map((s) => ({ ...s, scope: "agent" as const })),
      ].map((s) => ({ ...s, description: redact(s.description) })),
      mcpServers: [],
      secrets: [...settings.definition.sandboxSecrets],
      prompt: redact(agent.prompt),
      tries: (await db.recentSteps(roles, RECENT_TRIES)).map((step) => recentTry(step, redact)),
    } satisfies AgentDetail);
  });

  app.get(`${DASHBOARD_API}/automations`, async (c) => {
    if (!(await session(c))) return unauthorized(c);
    const runs = await db.listRuns();
    const automations = [...settings.definition.automations]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, a]): AutomationSummary => {
        const trigger = a.triggers[0] ?? {};
        const filter = (trigger.filter ?? {}) as Record<string, unknown>;
        return {
          name,
          provider: String(trigger.provider ?? ""),
          event: String(trigger.event ?? ""),
          filter: { repositories: strings(filter.repos), assignees: strings(filter.assignees), labels: strings(filter.labels) },
          instruction: disclosure.redact(a.instruction),
          runs: runs.filter((r) => r.automation === name).map(summary),
        };
      });
    return c.json({ automations } satisfies AutomationList);
  });

  app.all(`${DASHBOARD_API}/*`, async (c) => ((await session(c)) ? c.json({ error: "not found" }, 404) : unauthorized(c)));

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
  app.get("/assets/*", serveStatic({ root: staticDir, onFound: (_p, c) => void c.header("Cache-Control", "public, max-age=31536000, immutable") }), notFound);
  const shell = readFileSync(join(staticDir, SHELL), "utf-8");
  app.get("*", (c) => {
    c.header("Cache-Control", "no-store");
    return c.html(shell);
  });
  return app;
}

/** Where GitHub sends the browser back: the GitHub App's Callback URL (docs/running.md, "Dashboard"). */
const callbackUrl = (settings: DashboardSettings) => `${settings.publicUrl}/auth/callback`;

/** Exchange the OAuth code for a user token and read who it belongs to. The token is dropped afterwards. */
async function githubUser(settings: DashboardSettings, code: string): Promise<CurrentUser> {
  const signal = AbortSignal.timeout(15_000);
  const r = await fetch(`${settings.githubWebUrl}/login/oauth/access_token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: settings.clientId, client_secret: settings.clientSecret, code, redirect_uri: callbackUrl(settings) }),
    signal,
  });
  const token = (await r.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!r.ok || !token.access_token) throw new Error(`token exchange: HTTP ${r.status}${token.error ? ` ${token.error}` : ""}`);
  const u = await fetch(`${settings.githubApiUrl}/user`, {
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token.access_token}`, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "factory-dashboard" },
    signal,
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
