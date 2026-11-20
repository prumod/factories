/** The dashboard API client. Every call sends the session cookie; a 401 means "no session". */
import type { AgentDetail, AgentList, AnswerRunRequest, ApiError, AutomationList, CurrentUser, DefinitionFileContent, DefinitionList, FactorySettings, FactorySummary, RetryRunRequest, RunActionResult, RunDetail, RunList, TryTranscript } from "@factory/api";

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
  const r = await fetch(`${DASHBOARD_API}${path}`, { credentials: "same-origin", headers: { Accept: "application/json" } });
  if (r.status === 401) throw new SignedOut();
  if (r.status === 404) throw new NotFound(path);
  if (r.status === 413) throw new TooLarge(((await r.json()) as ApiError).error);
  if (!r.ok) {
    const body = (await r.json().catch(() => ({ error: r.statusText }))) as ApiError;
    throw new Error(`${path}: ${r.status} ${body.error}`);
  }
  return (await r.json()) as T;
}

export const api = {
  me: () => get<CurrentUser>("/me"),
  factory: () => get<FactorySummary>("/factory"),
  runs: () => get<RunList>("/runs"),
  run: (id: string) => get<RunDetail>(`/runs/${encodeURIComponent(id)}`),
  agents: () => get<AgentList>("/agents"),
  agent: (name: string) => get<AgentDetail>(`/agents/${encodeURIComponent(name)}`),
  automations: () => get<AutomationList>("/automations"),
  definition: () => get<DefinitionList>("/definition"),
  definitionFile: (path: string) => get<DefinitionFileContent>(`/definition/file?path=${encodeURIComponent(path)}`),
  settings: () => get<FactorySettings>("/settings"),
  transcript: (runId: string, tryId: string) => get<TryTranscript>(`/runs/${encodeURIComponent(runId)}/tries/${encodeURIComponent(tryId)}/transcript`),
};

/** An operator action on a run (the chat's approval cards). */
export type RunAction = "answer" | "approve" | "retry";

/** The action's outcome, or the factory's refusal: 404 no such run, 409 wrong state, 400 a body it cannot take. */
export type RunActionResponse = { ok: true; result: RunActionResult } | { ok: false; status: 400 | 404 | 409; error: string };

/** Run an action; throws on anything but its outcome or a refusal (no session, a server error). */
export async function runAction(id: string, action: "answer", body: AnswerRunRequest): Promise<RunActionResponse>;
export async function runAction(id: string, action: "approve"): Promise<RunActionResponse>;
export async function runAction(id: string, action: "retry", body: RetryRunRequest): Promise<RunActionResponse>;
export async function runAction(id: string, action: RunAction, body: object = {}): Promise<RunActionResponse> {
  const r = await fetch(`${DASHBOARD_API}/runs/${encodeURIComponent(id)}/${action}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (r.status === 401) throw new SignedOut();
  if (r.status === 400 || r.status === 404 || r.status === 409) return { ok: false, status: r.status, error: ((await r.json()) as ApiError).error };
  if (!r.ok) throw new Error(`the factory answered ${r.status}`);
  return { ok: true, result: (await r.json()) as RunActionResult };
}

/** Start the GitHub sign-in;afterwards the backend returns the browser to `next` (a path on this site). */
export function signIn(next: string): never {
  window.location.assign(`/auth/signin?next=${encodeURIComponent(next)}`);
  throw new SignedOut();
}
