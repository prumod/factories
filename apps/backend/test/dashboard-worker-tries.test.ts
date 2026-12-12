/**
 * GET /api/dashboard/factories/:factory/workers/:name: the Worker's recent tries are the newest steps of its own
 * states, up to the page size, even when other Workers' steps of the same role are newer.
 */
import { describe, expect, vi } from "vitest";

import type { Ticket } from "../src/adapters/intake.js";
import * as config from "../src/config.js";
import { createDashboardApp } from "../src/dashboard.js";
import { Redactor } from "../src/redact.js";
import { DASHBOARD_STATIC, sessionCookie, TEST_SESSION_SECRET } from "./stakes-harness.js";
import { ENGINE_DEF } from "./engine-definition.js";
import { REDACTION, tmpPath } from "./helpers.js";
import { roleFor, usePostgres } from "./step-harness.js";

const { dbTest, freshDb } = usePostgres("dashboard-worker-tries.test.ts");

/** The page size of the Worker's recent tries (src/dashboard.ts RECENT_TRIES). */
const PAGE = 25;

const refuse = async (): Promise<never> => {
  throw new Error("no operator actions in these tests");
};

function ticket(n: number): Ticket {
  return {
    source: "github",
    ref: `acme/api#${n}`,
    repo: "acme/api",
    number: n,
    title: `issue ${n}`,
    body: "please do it",
    url: `https://example.test/acme/api/issues/${n}`,
    author: "alice",
    labels: ["factory"],
    state: "open",
    created_at: new Date(Date.now() - 60_000).toISOString(),
    comments: [],
  };
}

describe("a Worker's recent tries", () => {
  dbTest("fill the page with its own steps even when newer steps of other states share its role", async () => {
    vi.setConfig({ testTimeout: 30_000 });
    const cfg = config.load(ENGINE_DEF);
    const role = roleFor(cfg, "implement")!;
    const { db } = await freshDb();

    // The older steps: 30 tries of the implementer's own state, IMPLEMENT.
    const mine = (await db.createRun("run-mine", "f", ticket(1), "v", "issue-assigned"))!;
    await db.move(mine.id, "implement", "plan ready", 1, {});
    const atImplement = (await db.getRun(mine.id))!;
    for (let i = 1; i <= 30; i++) await db.createStep(atImplement, role, "m", i, "claude");

    // The newer steps: 100 tries of another state (triage) that share the implementer's role.
    const other = (await db.createRun("run-other", "f", ticket(2), "v", "issue-assigned"))!;
    await db.move(other.id, "triage", "picked from the queue", 1, {});
    const atTriage = (await db.getRun(other.id))!;
    for (let i = 1; i <= 100; i++) await db.createStep(atTriage, role, "m", i, "claude");

    const app = createDashboardApp(
      {
        factories: [{ name: "f", redactor: new Redactor(REDACTION), definition: cfg, definitionFiles: new Map() }],
        publicUrl: "http://127.0.0.1",
        allowedLogin: "ada",
        clientId: "id",
        clientSecret: "secret",
        sessionSecret: TEST_SESSION_SECRET,
        githubWebUrl: "http://127.0.0.1",
        githubApiUrl: "http://127.0.0.1",
        staticDir: DASHBOARD_STATIC,
        githubAppId: null,
        notifierConfigured: false,
        dataDir: tmpPath(),
      },
      {
        db,
        actions: {
          createOperatorRun: refuse,
          sendFollowUp: refuse,
          decideFollowUp: refuse,
          answerRun: refuse,
          approveRun: refuse,
          declineRun: refuse,
          requestChangesRun: refuse,
          routeRun: refuse,
          replyRun: refuse,
          retryRun: refuse,
          stopRun: refuse,
          continueRun: refuse,
          cancelRun: refuse,
          restartRun: refuse,
          rewindRun: refuse,
          rerunRun: refuse,
        },
      },
    );
    const cookie = sessionCookie;
    const res = await app.request("/api/dashboard/factories/f/workers/implementer", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tries: Array<{ state: string }> };
    expect(body.tries.map((t) => t.state)).toEqual(Array(PAGE).fill("implement"));
  });
});
