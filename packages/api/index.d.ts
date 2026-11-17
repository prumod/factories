/**
 * The dashboard API's responses (apps/backend/src/dashboard.ts), as apps/browser reads them.
 * Every endpoint lives under DASHBOARD_API (/api/dashboard). Without a session each answers 401 with ApiError.
 */

/** GET /api/dashboard/me: the signed-in GitHub user. */
export interface CurrentUser {
  login: string;
  /** The user's GitHub display name; their login when they have none. */
  name: string;
  avatarUrl: string;
}

/** GET /api/dashboard/factory: the loaded factory definition's identity. */
export interface FactorySummary {
  /** `name` in factory.yaml. */
  name: string;
}

/** What a run is doing, in the words the Runs list shows: the machine's states grouped by what the operator should do. */
export type RunStateClass = "running" | "waiting" | "succeeded" | "rejected" | "escalated";

/** One row of the Runs list. */
export interface RunSummary {
  id: string;
  issue: {
    /** `owner/repo#12` */
    ref: string;
    number: number;
    title: string;
    /** The issue on GitHub. */
    url: string;
  };
  /** The state machine's state, e.g. IMPLEMENT. */
  state: string;
  stateClass: RunStateClass;
  /** ISO 8601. */
  startedAt: string;
  /** ISO 8601: when the run ended; null while it goes on. */
  endedAt: string | null;
  /** How many times VERIFY sent the run back to IMPLEMENT. */
  fixAttempts: number;
  /** The PR on GitHub, once one is open. */
  pr: {
    url: string;
    /** The PR's number in the target repository. */
    number: number;
  } | null;
}

/** GET /api/dashboard/runs: every run, newest first. */
export interface RunList {
  runs: RunSummary[];
}

/** GET /api/dashboard/runs/:id: one run, for its page. 404 when there is no such run. */
export interface RunDetail extends RunSummary {
  /** The repository the run works on, `owner/repo`. */
  repo: string;
  /** The run's branch on GitHub, once it has one. */
  branch: {
    name: string;
    url: string;
  } | null;
  /** Why a REJECTED or ESCALATED run ended; null for any other state. */
  reason: string | null;
}

/** The body of every error response. */
export interface ApiError {
  error: string;
}
