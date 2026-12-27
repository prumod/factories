/** The dashboard API client. Every call sends the session cookie; a 401 means "no session". */
import type {
  AccessRequest,
  AccessRequestList,
  WorkerDetail,
  WorkerList,
  AnswerRunRequest,
  ApiError,
  AutomationList,
  CancelRunRequest,
  ConnectStarted,
  ContinueRunRequest,
  CurrentUser,
  DefinitionFileContent,
  DefinitionList,
  FactoryList,
  NewRunRequest,
  FactorySettings,
  RegisterRepositoryRequest,
  RepositoryList,
  ReplyRunRequest,
  RerunRunRequest,
  RestartRunRequest,
  RetryRunRequest,
  RewindRunRequest,
  RunActionResult,
  RunDetail,
  RunList,
  RunThreadDetail,
  RunThreadList,
  RunThreadLookup,
  RunThreadSummary,
  StakeList,
  StopRunRequest,
  TranscriptProvider,
  TryTranscript,
  TryTranscriptResponse,
} from "@factory/api";
import type { TranscriptFetchReply } from "@factory/api/transcript";
import type { RunAction } from "@factory/api/run-states";

export const DASHBOARD_API = "/api/dashboard";

/** The API answered 401: the browser has no valid session. */
export class SignedOut extends Error {
  override name = "SignedOut";
}

/** The API answered 404: what was asked for does not exist. */
export class NotFound extends Error {
  override name = "NotFound";
}

// The API answered 413: what was asked for is too large to send; the message says so.
export class TooLarge extends Error {
  override name = "TooLarge";
}

async function get<T>(path: string): Promise<T> {
  const r = await fetch(`${DASHBOARD_API}${path}`, {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (r.status === 401) throw new SignedOut();
  if (r.status === 404) throw new NotFound(path);
  if (r.status === 413) throw new TooLarge(((await r.json()) as ApiError).error);
  if (!r.ok) {
    const body = (await r.json().catch(() => ({ error: r.statusText }))) as ApiError;
    throw new Error(`${path}: ${r.status} ${body.error}`);
  }
  return (await r.json()) as T;
}

/** The factory refused a request: `message` is its own words, fit to show the owner. */
export class Refused extends Error {
  override name = "Refused";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Like `get`, but any other refusal throws `Refused` with the factory's message. */
async function getOrRefuse<T>(path: string): Promise<T> {
  const r = await fetch(`${DASHBOARD_API}${path}`, {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (r.status === 401) throw new SignedOut();
  if (!r.ok) throw new Refused(r.status, ((await r.json().catch(() => ({ error: r.statusText }))) as ApiError).error);
  return (await r.json()) as T;
}

/** Register `repo`; throws `Refused` with the factory's reason (not listed, already registered) or `SignedOut`. */
export async function registerRepository(repo: string): Promise<void> {
  const r = await fetch(`${DASHBOARD_API}/repositories`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ repo } satisfies RegisterRepositoryRequest),
  });
  if (r.status === 401) throw new SignedOut();
  if (!r.ok) throw new Refused(r.status, ((await r.json().catch(() => ({ error: r.statusText }))) as ApiError).error);
}

/** Start connecting a GitHub account: the URL of the App's install page on GitHub. Throws `Refused` with the factory's reason or `SignedOut`. */
export async function startConnect(): Promise<string> {
  const r = await fetch(`${DASHBOARD_API}/connections`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (r.status === 401) throw new SignedOut();
  if (!r.ok) throw new Refused(r.status, ((await r.json().catch(() => ({ error: r.statusText }))) as ApiError).error);
  return ((await r.json()) as ConnectStarted).url;
}

/** Sync GitHub accounts where the App is already installed: the local URL that starts the GitHub check. Throws `Refused` or `SignedOut`. */
export async function syncConnections(): Promise<string> {
  const r = await fetch(`${DASHBOARD_API}/connections/sync`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (r.status === 401) throw new SignedOut();
  if (!r.ok) throw new Refused(r.status, ((await r.json().catch(() => ({ error: r.statusText }))) as ApiError).error);
  return ((await r.json()) as ConnectStarted).url;
}

/** Approve or deny a pending access request; throws `Refused` with the factory's reason or `SignedOut`. */
export async function decideAccessRequest(login: string, action: "approve" | "deny"): Promise<AccessRequest> {
  const r = await fetch(`${DASHBOARD_API}/access-requests/${encodeURIComponent(login)}/${action}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (r.status === 401) throw new SignedOut();
  if (!r.ok) throw new Refused(r.status, ((await r.json().catch(() => ({ error: r.statusText }))) as ApiError).error);
  return (await r.json()) as AccessRequest;
}

/** The API path of one factory's screens. */
const of = (factory: string) => `/factories/${encodeURIComponent(factory)}`;

async function getTranscript(
  runId: string,
  tryId: string,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<TranscriptFetchReply> {
  const basePath = `/runs/${encodeURIComponent(runId)}/tries/${encodeURIComponent(tryId)}/transcript`;
  const path = cursor === null ? basePath : `${basePath}?cursor=${encodeURIComponent(cursor)}`;
  const r = await fetch(`${DASHBOARD_API}${path}`, {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal,
  });
  if (r.status === 401) throw new SignedOut();
  if (r.status === 404) throw new NotFound(basePath);
  if (r.status === 413) throw new TooLarge(((await r.json()) as ApiError).error);
  if (!r.ok) {
    const body = (await r.json().catch(() => ({ error: r.statusText }))) as ApiError;
    throw new Error(`${basePath}: ${r.status} ${body.error}`);
  }
  const providerHeader = r.headers.get("X-Transcript-Provider");
  const provider: TranscriptProvider | null =
    providerHeader === "agy" ? "agy" : providerHeader === "claude" ? "claude" : null;
  return {
    body: (await r.json()) as TryTranscriptResponse,
    cursor: r.headers.get("X-Transcript-Cursor"),
    provider,
  };
}

export const api = {
  me: () => get<CurrentUser>("/me"),
  accessRequests: () => getOrRefuse<AccessRequestList>("/access-requests"),
  repositories: () => getOrRefuse<RepositoryList>("/repositories"),
  factories: () => get<FactoryList>("/factories"),
  runs: () => get<RunList>("/runs"),
  run: (id: string) => get<RunDetail>(`/runs/${encodeURIComponent(id)}`),
  workers: (factory: string) => get<WorkerList>(`${of(factory)}/workers`),
  worker: (factory: string, name: string) => get<WorkerDetail>(`${of(factory)}/workers/${encodeURIComponent(name)}`),
  automations: (factory: string) => get<AutomationList>(`${of(factory)}/automations`),
  stakes: (factory: string) => get<StakeList>(`${of(factory)}/stakes`),
  definition: (factory: string) => get<DefinitionList>(`${of(factory)}/definition`),
  definitionFile: (factory: string, path: string) =>
    get<DefinitionFileContent>(`${of(factory)}/definition/file?path=${encodeURIComponent(path)}`),
  settings: (factory: string) => get<FactorySettings>(`${of(factory)}/settings`),
  threads: (factory: string) => get<RunThreadList>(`${of(factory)}/threads`),
  thread: (factory: string, id: string) => get<RunThreadDetail>(`${of(factory)}/threads/${encodeURIComponent(id)}`),
  runThread: (factory: string, runId: string) =>
    get<RunThreadLookup>(`${of(factory)}/runs/${encodeURIComponent(runId)}/thread`),
  transcript: (runId: string, tryId: string) =>
    get<TryTranscript>(`/runs/${encodeURIComponent(runId)}/tries/${encodeURIComponent(tryId)}/transcript`),
  transcriptUpdate: (runId: string, tryId: string, cursor: string | null, signal?: AbortSignal) =>
    getTranscript(runId, tryId, cursor, signal),
};

/** The action's outcome, or the factory's refusal: 404 no such run, 409 wrong state, 400 a body it cannot take. */
export type RunActionResponse =
  | { ok: true; result: RunActionResult }
  | { ok: false; status: 400 | 404 | 409; error: string };

/** Operator actions available from a Run Thread. */
export type RunThreadAction = RunAction;

/**
 * Run an action with its body;
 * throws on anything but its outcome or a refusal (no session, a server error).
 *
 * @param thread the Run Thread the action comes from; the backend then acts only on that thread's own run.
 */
export async function runAction(
  id: string,
  action: RunThreadAction,
  body: Partial<AnswerRunRequest & RetryRunRequest & ReplyRunRequest> = {},
  thread?: { factory: string; threadId: string },
): Promise<RunActionResponse> {
  const scope = thread ? `${of(thread.factory)}/threads/${encodeURIComponent(thread.threadId)}` : "";
  const r = await fetch(`${DASHBOARD_API}${scope}/runs/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (r.status === 401) throw new SignedOut();
  if (r.status === 400 || r.status === 404 || r.status === 409)
    return { ok: false, status: r.status, error: ((await r.json()) as ApiError).error };
  if (!r.ok) throw new Error(`the factory answered ${r.status}`);
  return { ok: true, result: (await r.json()) as RunActionResult };
}

async function runLifecycleAction(
  id: string,
  action: "stop" | "continue" | "cancel" | "restart",
  body: StopRunRequest | ContinueRunRequest | CancelRunRequest | RestartRunRequest = {},
): Promise<RunActionResponse> {
  const r = await fetch(`${DASHBOARD_API}/runs/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (r.status === 401) throw new SignedOut();
  if (r.status === 400 || r.status === 404 || r.status === 409)
    return { ok: false, status: r.status, error: ((await r.json()) as ApiError).error };
  if (!r.ok) throw new Error(`the factory answered ${r.status}`);
  return { ok: true, result: (await r.json()) as RunActionResult };
}

export const stopRun = (id: string, body: StopRunRequest = {}) => runLifecycleAction(id, "stop", body);
export const continueRun = (id: string, body: ContinueRunRequest = {}) => runLifecycleAction(id, "continue", body);
export const cancelRun = (id: string, body: CancelRunRequest = {}) => runLifecycleAction(id, "cancel", body);
export const restartRun = (id: string, body: RestartRunRequest = {}) => runLifecycleAction(id, "restart", body);

/** Rewind or Rerun the run to `step`, a step state the run reached. */
async function runStepAction(
  id: string,
  action: "rewind" | "rerun",
  body: RewindRunRequest | RerunRunRequest,
): Promise<RunActionResponse> {
  const r = await fetch(`${DASHBOARD_API}/runs/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (r.status === 401) throw new SignedOut();
  if (r.status === 400 || r.status === 404 || r.status === 409)
    return { ok: false, status: r.status, error: ((await r.json()) as ApiError).error };
  if (!r.ok) throw new Error(`the factory answered ${r.status}`);
  return { ok: true, result: (await r.json()) as RunActionResult };
}

export const rewindRun = (id: string, body: RewindRunRequest) => runStepAction(id, "rewind", body);
export const rerunRun = (id: string, body: RerunRunRequest) => runStepAction(id, "rerun", body);

export async function createRun(factory: string, request: NewRunRequest): Promise<RunActionResult> {
  const response = await fetch(`${DASHBOARD_API}${of(factory)}/runs`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  if (response.status === 401) throw new SignedOut("Sign in again to continue.");
  if (!response.ok) {
    const { error } = (await response.json().catch(() => ({}))) as Partial<ApiError>;
    throw new Refused(response.status, error ?? "Could not start the run.");
  }
  return (await response.json()) as RunActionResult;
}

export function followUpUrl(factory: string, threadId: string): string {
  return `${DASHBOARD_API}${of(factory)}/threads/${encodeURIComponent(threadId)}/follow-ups`;
}

export async function postFollowUp(path: string, body: { text: string } | { approve: boolean }): Promise<void> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status === 401) throw new SignedOut("Sign in again to continue.");
  if (!response.ok) {
    const { error } = (await response.json().catch(() => ({}))) as Partial<ApiError>;
    throw new Refused(response.status, error ?? "The request failed. Try again.");
  }
}

/** The run's thread, created when it has none. Calling it again answers with the same thread. */
export async function getOrCreateRunThread(factory: string, runId: string): Promise<RunThreadSummary> {
  const r = await fetch(`${DASHBOARD_API}${of(factory)}/runs/${encodeURIComponent(runId)}/thread`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (r.status === 401) throw new SignedOut();
  if (!r.ok) throw new Error(`the factory answered ${r.status}`);
  return (await r.json()) as RunThreadSummary;
}

/** Start the GitHub sign-in; afterwards the backend returns the browser to `next` (a path on this site). */
export function signIn(next: string): never {
  window.location.assign(`/auth/signin?next=${encodeURIComponent(next)}`);
  throw new SignedOut();
}
