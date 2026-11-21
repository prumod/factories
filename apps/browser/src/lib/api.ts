/** The dashboard API client. Every call sends the session cookie; a 401 means "no session". */
import type { AgentDetail, AgentList, ApiError, AutomationList, CurrentUser, DefinitionFileContent, DefinitionList, FactoryList, FactorySettings, RunDetail, RunList, StakeList, TryTranscript } from "@factory/api";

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

/** The API path of one factory's screens. */
const of = (factory: string) => `/factories/${encodeURIComponent(factory)}`;

export const api = {
  me: () => get<CurrentUser>("/me"),
  factories: () => get<FactoryList>("/factories"),
  runs: () => get<RunList>("/runs"),
  run: (id: string) => get<RunDetail>(`/runs/${encodeURIComponent(id)}`),
  agents: (factory: string) => get<AgentList>(`${of(factory)}/agents`),
  agent: (factory: string, name: string) => get<AgentDetail>(`${of(factory)}/agents/${encodeURIComponent(name)}`),
  automations: (factory: string) => get<AutomationList>(`${of(factory)}/automations`),
  stakes: (factory: string) => get<StakeList>(`${of(factory)}/stakes`),
  definition: (factory: string) => get<DefinitionList>(`${of(factory)}/definition`),
  definitionFile: (factory: string, path: string) => get<DefinitionFileContent>(`${of(factory)}/definition/file?path=${encodeURIComponent(path)}`),
  settings: (factory: string) => get<FactorySettings>(`${of(factory)}/settings`),
  transcript: (runId: string, tryId: string) => get<TryTranscript>(`/runs/${encodeURIComponent(runId)}/tries/${encodeURIComponent(tryId)}/transcript`),
};

/** Start the GitHub sign-in; afterwards the backend returns the browser to `next` (a path on this site). */
export function signIn(next: string): never {
  window.location.assign(`/auth/signin?next=${encodeURIComponent(next)}`);
  throw new SignedOut();
}
