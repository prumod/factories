/** The dashboard API client. Every call sends the session cookie; a 401 means "no session". */
import type { ApiError, CurrentUser, FactorySummary, RunDetail, RunList } from "@factory/api";

export const DASHBOARD_API = "/api/dashboard";

/** The API answered 401: the browser has no valid session. */
export class SignedOut extends Error {
  override name = "SignedOut";
}

async function get<T>(path: string): Promise<T> {
  const r = await fetch(`${DASHBOARD_API}${path}`, { credentials: "same-origin", headers: { Accept: "application/json" } });
  if (r.status === 401) throw new SignedOut();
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
};

/** Start the GitHub sign-in; afterwards the backend returns the browser to `next` (a path on this site). */
export function signIn(next: string): never {
  window.location.assign(`/auth/signin?next=${encodeURIComponent(next)}`);
  throw new SignedOut();
}
