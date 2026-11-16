/**
 * SuperPlane Community Edition: bootstrap and the calls the factory makes (orchestrator/superplane.py).
 *
 * Every run is a SuperPlane work order. Each state step is one factory line whose
 * single runApp step is a factory app rendered from step-app.canvas.yaml. The app calls
 * back into the factory's step API, so the step runs, and is recorded, as a
 * SuperPlane execution.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { HOME, loadYaml, type Config } from "./config.js";
import type { StepWorkOrders } from "./ctx.js";
import type { Db } from "./db.js";
import { getLogger } from "./log.js";

const log = getLogger("factory.superplane");

type Dict = Record<string, any>;

/** One SuperPlane line per state that has a step; each runs the step app rendered for that state. */
export const LINES: Readonly<Record<string, string>> = {
  TRIAGE: "triage",
  PLAN: "plan",
  IMPLEMENT: "implement",
  VERIFY: "verify",
  OPEN_PR: "open-pr",
};
export const STEP_APP = join(HOME, "src", "step-app.canvas.yaml");
/** The app's status poll interval (see step-app.canvas.yaml). */
export const WAIT_INTERVAL_S = 120;

export const OWNER_EMAIL = "factory-owner@example.com";
export const FACTORY_KEY = "FAC";

export class SuperPlaneError extends Error {
  override name = "SuperPlaneError";
}

/** Python's s[:n] by code points. */
function head(s: string, n: number): string {
  return Array.from(s).slice(0, n).join("");
}

export interface SuperPlaneOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** How long bootstrap() waits for /health (default 600 s). */
  healthTimeoutS?: number;
}

interface Resp {
  status: number;
  text: string;
  contentType: string;
}

export class SuperPlane implements StepWorkOrders {
  readonly baseUrl: string;
  orgId: string | null = null;
  factoryId: string | null = null;
  lines: Record<string, string> = {};
  /** The session cookie jar (httpx.Client.cookies). */
  readonly cookies = new Map<string, string>();
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #healthTimeoutS: number;

  constructor(
    readonly cfg: Config,
    readonly db: Db,
    baseUrl: string,
    readonly ownerPasswordFile: string,
    readonly factoryUrl: string,
    readonly stepTokenFile: string,
    opts: SuperPlaneOptions = {},
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.#fetch = opts.fetch ?? fetch;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#healthTimeoutS = opts.healthTimeoutS ?? 600;
  }

  // ---- plumbing ----

  #secret(path: string): string {
    return readFileSync(path, "utf-8").trim();
  }

  /** One HTTP request with the session cookies; stores the cookies the response sets. */
  async #http(method: string, path: string, opts: { json?: unknown; form?: Record<string, string>; headers?: Record<string, string>; manual?: boolean } = {}): Promise<Resp> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (this.cookies.size > 0) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    let body: string | undefined;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(opts.form).toString();
    }
    const r = await this.#fetch(this.baseUrl + path, {
      method,
      headers,
      body,
      redirect: opts.manual ? "manual" : "follow",
      signal: AbortSignal.timeout(60_000),
    });
    for (const c of r.headers.getSetCookie()) {
      const pair = c.split(";", 1)[0]!;
      const i = pair.indexOf("=");
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
    return { status: r.status, text: await r.text(), contentType: r.headers.get("content-type") ?? "" };
  }

  async call(method: string, path: string, opts: { json?: unknown; ok?: readonly number[] } = {}): Promise<any> {
    const ok = opts.ok ?? [200, 201];
    const headers: Record<string, string> = {};
    if (this.orgId) headers["x-organization-id"] = this.orgId;
    for (let attempt = 0; attempt < 3; attempt++) {
      let r: Resp;
      try {
        r = await this.#http(method, path, { json: opts.json, headers });
      } catch (e) {
        if (attempt === 2) throw new SuperPlaneError(`${method} ${path}: ${e instanceof Error ? e.name : "Error"}`);
        await this.#sleep(3000);
        continue;
      }
      if (r.status === 401 && attempt < 2) {
        await this.login();
        continue;
      }
      if (!ok.includes(r.status)) throw new SuperPlaneError(`${method} ${path}: HTTP ${r.status}: ${head(r.text, 400)}`);
      return r.text && r.contentType.startsWith("application/json") ? JSON.parse(r.text) : null;
    }
    throw new SuperPlaneError(`${method} ${path}: unauthorized`);
  }

  async waitHealthy(timeoutS = this.#healthTimeoutS): Promise<void> {
    const deadline = Date.now() + timeoutS * 1000;
    while (Date.now() < deadline) {
      try {
        if ((await this.#http("GET", "/health")).status === 200) return;
      } catch {
        // not up yet
      }
      await this.#sleep(3000);
    }
    throw new SuperPlaneError("SuperPlane did not become healthy");
  }

  async login(): Promise<void> {
    const r = await this.#http("POST", "/login", {
      form: { email: OWNER_EMAIL, password: this.#secret(this.ownerPasswordFile) },
      manual: true,
    });
    if (r.status >= 400) throw new SuperPlaneError(`login: HTTP ${r.status}`);
    if (this.cookies.size === 0) throw new SuperPlaneError("login returned no session cookie");
  }

  // ---- bootstrap ----

  async bootstrap(): Promise<void> {
    await this.waitHealthy();
    const status = JSON.parse((await this.#http("GET", "/api/v1/setup-owner/status")).text).status;
    if (status === "required") {
      const r = await this.#http("POST", "/api/v1/setup-owner", {
        json: {
          email: OWNER_EMAIL,
          first_name: "Factory",
          last_name: "Owner",
          password: this.#secret(this.ownerPasswordFile),
          share_owner_identity: false,
        },
      });
      if (r.status !== 200) throw new SuperPlaneError(`setup-owner: HTTP ${r.status}: ${head(r.text, 300)}`);
      log.info("SuperPlane owner account created");
    }
    await this.login();
    // Close the owner wizard (license, SMTP and fleet steps are optional for this install).
    await this.#http("PATCH", "/api/v1/setup-owner/progress", { json: { step: "" } });

    let orgs = await this.call("GET", "/admin/api/organizations");
    orgs = orgs !== null && typeof orgs === "object" && !Array.isArray(orgs) ? orgs.items || orgs.organizations || [] : orgs;
    if (!orgs || orgs.length === 0) throw new SuperPlaneError("no SuperPlane organization found");
    this.orgId = orgs[0].id;
    await this.call("POST", `/admin/api/organizations/${this.orgId}/experimental-features/factories`, { ok: [200, 201, 204, 409] });
    log.info(`SuperPlane experimental feature 'factories' enabled for organization ${this.orgId}`);

    const factories: Dict[] = (await this.call("GET", "/api/v1/factories")).factories ?? [];
    // One factory per deployment, found by its fixed key. It keeps the definition name it
    // was created with (SuperPlane CE cannot rename a factory); a reset recreates it.
    const mine = factories.filter((f) => f.key === FACTORY_KEY);
    const factory: Dict = mine.length
      ? mine[0]!
      : (
          await this.call("POST", "/api/v1/factories", {
            json: { name: this.cfg.name, description: head(this.cfg.description, 500), key: FACTORY_KEY },
          })
        ).factory;
    this.factoryId = factory.id;
    const existingLines = new Map<string, Dict>(
      ((await this.call("GET", `/api/v1/factories/${this.factoryId}`)).factory.lines ?? []).map((ln: Dict) => [ln.name, ln]),
    );
    const canvases = new Map<string, Dict>(((await this.call("GET", "/api/v1/canvases")).canvases ?? []).map((c: Dict) => [c.name, c]));

    for (const [state, name] of Object.entries(LINES)) {
      const line = { name, state };
      const known: Dict[] = existingLines.get(name)?.steps || [{}];
      const canvasId = await this.ensureApp(line, canvases, (known[0]?.app || {}).app ?? null);
      const steps = [{ type: "runApp", app: { app: canvasId, entrypoint: "on-run" }, maxParallelism: 10 }];
      const existing = existingLines.get(name);
      if (existing) {
        await this.call("PATCH", `/api/v1/factories/${this.factoryId}/lines/${existing.id}`, { json: { name, steps } });
      } else {
        await this.call("POST", `/api/v1/factories/${this.factoryId}/lines`, { json: { name, steps } });
      }
      this.lines[state] = name;
    }
    await this.db.recordEffect(`superplane:bootstrap:${this.cfg.version}`, "-", "superplane", {
      org_id: this.orgId,
      factory_id: this.factoryId,
      lines: this.lines,
    });
    log.info(`SuperPlane factory ${this.factoryId} ready with lines ${JSON.stringify(Object.values(this.lines).sort())}`);
  }

  /**
   * Create or update the line's app. Factory apps are not listed by GET /canvases,
   * so an existing app is found through the line that runs it.
   */
  async ensureApp(line: { name: string; state: string }, canvases: Map<string, Dict>, knownId: string | null): Promise<string> {
    let text = renderStepApp(line.state, line.name, this.cfg.timeoutS(line.state));
    text = text.replaceAll("${FACTORY_URL}", this.factoryUrl).replaceAll("${FACTORY_STEP_TOKEN}", this.#secret(this.stepTokenFile));
    const name: string = (loadYaml(text) as Dict).metadata.name;
    let cid: string;
    if (knownId) cid = knownId;
    else if (canvases.has(name)) cid = canvases.get(name)!.id;
    else {
      cid = (
        await this.call("POST", "/api/v1/canvases", {
          json: { name, description: `Factory ${line.state} step`, factoryId: this.factoryId },
        })
      ).canvas.metadata.id;
    }
    await this.call("PUT", `/api/v1/canvases/${cid}/staging`, {
      json: { operations: [{ path: "canvas.yaml", content: Buffer.from(text).toString("base64") }] },
    });
    await this.call("POST", `/api/v1/canvases/${cid}/staging/commit`, {
      json: { commitMessage: `factory ${this.cfg.version}` },
      ok: [200, 201, 400, 409],
    });
    return cid;
  }

  // ---- work orders ----

  #orders(): string {
    return `/api/v1/factories/${this.factoryId}/orders`;
  }

  async createWorkOrder(title: string, description: string): Promise<string> {
    const r = await this.call("POST", this.#orders(), { json: { title, description } });
    return r.order.id;
  }

  async dispatch(orderId: string, state: string): Promise<void> {
    const lineName = this.lines[state];
    if (lineName === undefined) throw new SuperPlaneError(`no SuperPlane line for ${state}`);
    await this.call("PATCH", `${this.#orders()}/${orderId}/dispatch`, { json: { lineName, replaceActive: true } });
  }

  async comment(orderId: string, body: string): Promise<void> {
    await this.call("POST", `${this.#orders()}/${orderId}/comments`, { json: { body } });
  }

  async artifact(orderId: string, kind: string, data: Record<string, unknown>): Promise<void> {
    await this.call("POST", `${this.#orders()}/${orderId}/artifacts`, { json: { type: `TYPE_${kind.toUpperCase()}`, data } });
  }

  async pullRequest(orderId: string, repo: string, number: number, url: string, title: string): Promise<void> {
    await this.call("POST", `/api/v1/factories/${this.factoryId}/prs`, {
      json: {
        workOrderId: orderId,
        provider: "PROVIDER_GITHUB",
        externalId: String(number),
        repository: repo,
        number: String(number),
        url,
        title,
        state: "STATE_OPEN",
      },
      ok: [200, 201, 409],
    });
  }

  async close(orderId: string, result: string): Promise<void> {
    await this.call("PATCH", `${this.#orders()}/${orderId}/close`, { json: { result: `RESULT_${result.toUpperCase()}` }, ok: [200, 400, 409] });
  }
}

/** The step app for one state. The wait step polls long enough to outlast the state's timeout. */
export function renderStepApp(state: string, line: string, timeoutS: number): string {
  const text = readFileSync(STEP_APP, "utf-8");
  const attempts = Math.max(20, Math.ceil(timeoutS / WAIT_INTERVAL_S) + 10);
  return text.replaceAll("${STATE}", state).replaceAll("${LINE}", line).replaceAll("${WAIT_ATTEMPTS}", String(attempts));
}
