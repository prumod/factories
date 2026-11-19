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

/** The body of every error response. */
export interface ApiError {
  error: string;
}
