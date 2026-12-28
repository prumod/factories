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
  TryTranscript,
} from "@factory/api";
import type { RunAction } from "@factory/api/run-states";

export const DASHBOARD_API = "/api/dashboard";

/** The API answered 401: the browser has no valid session. */
export class SignedOut extends Error {
  override name = "SignedOut";
  constructor(message = "Your session ended. Reload the page to sign in again.") {
    super(message);
  }
}

/** The API answered 404: what was asked for does not exist. */
export class NotFound extends Error {
  override name = "NotFound";
}

// The API answered 413: what was asked for is too large to send; the message says so.
export class TooLarge extends Error {
  override name = "TooLarge";
}

async function readError(response: Response, fallback?: string): Promise<string> {
  const body = (await response.json().catch(() => null)) as Partial<ApiError> | null;
  if (typeof body?.error === "string" && body.error !== "") return body.error;
  if (fallback) return fallback;
  return response.statusText || `the factory answered ${response.status}`;
}

async function get<T>(path: string): Promise<T> {
  const response = await fetch(`${DASHBOARD_API}${path}`, {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (response.status === 401) throw new SignedOut();
  if (response.status === 404) throw new NotFound(path);
  if (response.status === 413) throw new TooLarge(await readError(response));
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await readError(response)}`);
  return (await response.json()) as T;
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
  const response = await fetch(`${DASHBOARD_API}${path}`, {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (response.status === 401) throw new SignedOut();
  if (!response.ok) throw new Refused(response.status, await readError(response));
  return (await response.json()) as T;
}

async function postOrRefuse(
  path: string,
  opts: { body?: unknown; signedOutMessage?: string; fallbackError?: string } = {},
): Promise<Response> {
  const hasBody = opts.body !== undefined;
  const response = await fetch(`${DASHBOARD_API}${path}`, {
    method: "POST",
    credentials: "same-origin",
    headers: hasBody
      ? { Accept: "application/json", "Content-Type": "application/json" }
      : { Accept: "application/json" },
    ...(hasBody ? { body: JSON.stringify(opts.body) } : {}),
  });
  if (response.status === 401) throw new SignedOut(opts.signedOutMessage);
  if (!response.ok) throw new Refused(response.status, await readError(response, opts.fallbackError));
  return response;
}

/** Register `repo`; throws `Refused` with the factory's reason (not listed, already registered) or `SignedOut`. */
export async function registerRepository(repo: string): Promise<void> {
  await postOrRefuse("/repositories", { body: { repo } satisfies RegisterRepositoryRequest });
}

/** Start connecting a GitHub account: the URL of the App's install page on GitHub. Throws `Refused` with the factory's reason or `SignedOut`. */
export async function startConnect(): Promise<string> {
  const response = await postOrRefuse("/connections");
  return ((await response.json()) as ConnectStarted).url;
}

/** Sync GitHub accounts where the App is already installed: the local URL that starts the GitHub check. Throws `Refused` or `SignedOut`. */
export async function syncConnections(): Promise<string> {
  const response = await postOrRefuse("/connections/sync");
  return ((await response.json()) as ConnectStarted).url;
}

/** Approve or deny a pending access request; throws `Refused` with the factory's reason or `SignedOut`. */
export async function decideAccessRequest(login: string, action: "approve" | "deny"): Promise<AccessRequest> {
  const response = await postOrRefuse(`/access-requests/${encodeURIComponent(login)}/${action}`);
  return (await response.json()) as AccessRequest;
}

/** The API path of one factory's screens. */
const of = (factory: string) => `/factories/${encodeURIComponent(factory)}`;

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
};

/** The action's outcome, or the factory's refusal: 404 no such run, 409 wrong state, 400 a body it cannot take. */
export type RunActionResponse =
  | { ok: true; result: RunActionResult }
  | { ok: false; status: 400 | 404 | 409; error: string };

/** Operator actions available from a Run Thread. */
export type RunThreadAction = RunAction;

async function postRunAction(path: string, body: unknown): Promise<RunActionResponse> {
  const response = await fetch(`${DASHBOARD_API}${path}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status === 401) throw new SignedOut();
  if (response.status === 400 || response.status === 404 || response.status === 409)
    return { ok: false, status: response.status, error: await readError(response) };
  if (!response.ok) throw new Error(`the factory answered ${response.status}`);
  return { ok: true, result: (await response.json()) as RunActionResult };
}

/**
 * Run an action with its body;
 * throws on anything but its outcome or a refusal (no session, a server error).
 *
 * @param thread the Run Thread the action comes from; the backend then acts only on that thread's own run.
 */
export function runAction(
  id: string,
  action: RunThreadAction,
  body: Partial<AnswerRunRequest & RetryRunRequest & ReplyRunRequest> = {},
  thread?: { factory: string; threadId: string },
): Promise<RunActionResponse> {
  const scope = thread ? `${of(thread.factory)}/threads/${encodeURIComponent(thread.threadId)}` : "";
  return postRunAction(`${scope}/runs/${encodeURIComponent(id)}/${action}`, body);
}

export const stopRun = (id: string, body: StopRunRequest = {}) =>
  postRunAction(`/runs/${encodeURIComponent(id)}/stop`, body);
export const continueRun = (id: string, body: ContinueRunRequest = {}) =>
  postRunAction(`/runs/${encodeURIComponent(id)}/continue`, body);
export const cancelRun = (id: string, body: CancelRunRequest = {}) =>
  postRunAction(`/runs/${encodeURIComponent(id)}/cancel`, body);
export const restartRun = (id: string, body: RestartRunRequest = {}) =>
  postRunAction(`/runs/${encodeURIComponent(id)}/restart`, body);

/** Rewind or Rerun the run to `step`, a step state the run reached. */
export const rewindRun = (id: string, body: RewindRunRequest) =>
  postRunAction(`/runs/${encodeURIComponent(id)}/rewind`, body);
export const rerunRun = (id: string, body: RerunRunRequest) =>
  postRunAction(`/runs/${encodeURIComponent(id)}/rerun`, body);

export async function createRun(factory: string, request: NewRunRequest): Promise<RunActionResult> {
  const response = await postOrRefuse(`${of(factory)}/runs`, {
    body: request,
    signedOutMessage: "Sign in again to continue.",
    fallbackError: "Could not start the run.",
  });
  return (await response.json()) as RunActionResult;
}

export function followUpUrl(factory: string, threadId: string): string {
  return `${DASHBOARD_API}${of(factory)}/threads/${encodeURIComponent(threadId)}/follow-ups`;
}

export async function postFollowUp(path: string, body: { text: string } | { approve: boolean }): Promise<void> {
  const relative = path.startsWith(DASHBOARD_API) ? path.slice(DASHBOARD_API.length) : path;
  await postOrRefuse(relative, {
    body,
    signedOutMessage: "Sign in again to continue.",
    fallbackError: "The request failed. Try again.",
  });
}

/** The run's thread, created when it has none. Calling it again answers with the same thread. */
export async function getOrCreateRunThread(factory: string, runId: string): Promise<RunThreadSummary> {
  const response = await fetch(`${DASHBOARD_API}${of(factory)}/runs/${encodeURIComponent(runId)}/thread`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (response.status === 401) throw new SignedOut();
  if (!response.ok) throw new Error(`the factory answered ${response.status}`);
  return (await response.json()) as RunThreadSummary;
}

/** Start the GitHub sign-in; afterwards the backend returns the browser to `next` (a path on this site). */
export function signIn(next: string): never {
  window.location.assign(`/auth/signin?next=${encodeURIComponent(next)}`);
  throw new SignedOut();
}
