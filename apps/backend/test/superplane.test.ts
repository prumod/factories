/** The SuperPlane client (src/superplane.ts) against a local fake of SuperPlane CE's API. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { load, loadYaml, type Config } from "../src/config.js";
import type { Db } from "../src/db.js";
import { FACTORY_KEY, LINES, OWNER_EMAIL, renderStepApp, SuperPlane, SuperPlaneError } from "../src/superplane.js";
import { MemDb, tmp } from "./fakes.js";
import { HttpFake, json, type Seen } from "./httpfake.js";

let fake: HttpFake;
let cfg: Config;
let mem: MemDb;
let sp: SuperPlane;
const slept: number[] = [];
let logins = 0;

beforeEach(async () => {
  cfg = load();
  mem = new MemDb();
  slept.length = 0;
  logins = 0;
  const dir = tmp();
  writeFileSync(join(dir, "pw"), "owner-pass\n");
  writeFileSync(join(dir, "tok"), "step-token\n");
  fake = await new HttpFake().start();
  fake.on("POST", /^\/login$/, (r, res) => {
    logins++;
    const f = new URLSearchParams(r.body.toString());
    if (f.get("email") !== OWNER_EMAIL || f.get("password") !== "owner-pass") return void res.writeHead(401).end();
    res.writeHead(302, { Location: "/", "Set-Cookie": [`session=s${logins}; Path=/; HttpOnly`, "other=1"] }).end();
  });
  sp = new SuperPlane(cfg, mem.asDb() as Db, fake.url + "/", join(dir, "pw"), "http://factory:8080", join(dir, "tok"), {
    sleep: async (ms) => void slept.push(ms),
    healthTimeoutS: 5,
  });
});

afterEach(async () => {
  await fake.stop();
});

function decoded(s: Seen): string {
  return Buffer.from(JSON.parse(s.body.toString()).operations[0].content, "base64").toString();
}

describe("render_step_app", () => {
  test("one app per state; the wait outlasts the state's timeout", () => {
    const text = renderStepApp("VERIFY", "verify", 30 * 60);
    const app = loadYaml(text) as any;
    expect(app.metadata.name).toBe("factory-verify");
    expect(app.spec.nodes[0].name).toBe("VERIFY");
    expect(app.spec.nodes[1].configuration.json).toEqual({ state: "VERIFY", work_order_id: "{{ order().id }}" });
    expect(app.spec.nodes[2].configuration.retry.maxAttempts).toBe(25); // ceil(1800 / 120) + 10
    expect((loadYaml(renderStepApp("TRIAGE", "triage", 15 * 60)) as any).spec.nodes[2].configuration.retry.maxAttempts).toBe(20); // at least 20
    expect(text).toContain("${FACTORY_URL}/api/steps/start"); // filled in by bootstrap
    expect(text).not.toMatch(/\$\{(STATE|LINE|WAIT_ATTEMPTS)\}/);
  });
});

describe("bootstrap", () => {
  test("creates the owner, logs in, enables factories, creates the factory and one line per step state", async () => {
    let health = 0;
    let createdCanvases = 0;
    fake.on("GET", /^\/health$/, (_r, res) => void res.writeHead(++health < 2 ? 503 : 200).end());
    fake.on("GET", /^\/api\/v1\/setup-owner\/status$/, (_r, res) => json(res, 200, { status: "required" }));
    fake.on("POST", /^\/api\/v1\/setup-owner$/, (_r, res) => json(res, 200, {}));
    fake.on("PATCH", /^\/api\/v1\/setup-owner\/progress$/, (_r, res) => json(res, 200, {}));
    fake.on("GET", /^\/admin\/api\/organizations$/, (r, res) =>
      String(r.headers.cookie).includes("session=") ? json(res, 200, { items: [{ id: "org-1" }] }) : void res.writeHead(401).end(),
    );
    fake.on("POST", /^\/admin\/api\/organizations\/org-1\/experimental-features\/factories$/, (_r, res) => void res.writeHead(409).end());
    fake.on("GET", /^\/api\/v1\/factories$/, (_r, res) => json(res, 200, { factories: [{ key: "OTHER", id: "f-0" }] }));
    fake.on("POST", /^\/api\/v1\/factories$/, (_r, res) => json(res, 201, { factory: { id: "f-1" } }));
    fake.on("GET", /^\/api\/v1\/factories\/f-1$/, (_r, res) =>
      json(res, 200, { factory: { lines: [{ name: "triage", id: "l-1", steps: [{ app: { app: "c-known" } }] }] } }),
    );
    fake.on("GET", /^\/api\/v1\/canvases$/, (_r, res) => json(res, 200, { canvases: [{ name: "factory-plan", id: "c-plan" }] }));
    fake.on("POST", /^\/api\/v1\/canvases$/, (_r, res) => json(res, 200, { canvas: { metadata: { id: `c-new-${++createdCanvases}` } } }));
    fake.on("PUT", /^\/api\/v1\/canvases\/[^/]+\/staging$/, (_r, res) => json(res, 200, {}));
    fake.on("POST", /^\/api\/v1\/canvases\/[^/]+\/staging\/commit$/, (_r, res) => json(res, 400, { error: "nothing to commit" }));
    fake.on("PATCH", /^\/api\/v1\/factories\/f-1\/lines\/l-1$/, (_r, res) => json(res, 200, {}));
    fake.on("POST", /^\/api\/v1\/factories\/f-1\/lines$/, (_r, res) => json(res, 201, {}));

    await sp.bootstrap();

    expect(sp.orgId).toBe("org-1");
    expect(sp.factoryId).toBe("f-1");
    expect(sp.lines).toEqual({ TRIAGE: "triage", PLAN: "plan", IMPLEMENT: "implement", VERIFY: "verify", OPEN_PR: "open-pr" });
    expect(slept).toEqual([3000]); // one failed health check
    const owner = JSON.parse(fake.seen.find((s) => s.path === "/api/v1/setup-owner")!.body.toString());
    expect(owner).toEqual({ email: OWNER_EMAIL, first_name: "Factory", last_name: "Owner", password: "owner-pass", share_owner_identity: false });
    const created = JSON.parse(fake.seen.find((s) => s.method === "POST" && s.path === "/api/v1/factories")!.body.toString());
    expect(created).toEqual({ name: cfg.name, description: cfg.description.slice(0, 500), key: FACTORY_KEY });
    // After the organization is known every call names it, with the session cookie.
    const after = fake.seen.filter((s) => s.path.startsWith("/api/v1/factories"));
    for (const s of after) {
      expect(s.headers["x-organization-id"]).toBe("org-1");
      expect(s.headers.cookie).toBe("session=s1; other=1");
    }
    // Apps: triage keeps the app its line runs, plan reuses the listed canvas, the rest are created.
    const staged = fake.seen.filter((s) => s.method === "PUT").map((s) => s.path.split("/")[4]);
    expect(staged).toEqual(["c-known", "c-plan", "c-new-1", "c-new-2", "c-new-3"]);
    const triageApp = decoded(fake.seen.find((s) => s.method === "PUT")!);
    expect(triageApp).toContain('url: "http://factory:8080/api/steps/start"');
    expect(triageApp).toContain('value: "step-token"');
    expect(triageApp).toContain("name: factory-triage");
    const newCanvas = JSON.parse(fake.seen.find((s) => s.method === "POST" && s.path === "/api/v1/canvases")!.body.toString());
    expect(newCanvas).toEqual({ name: "factory-implement", description: "Factory IMPLEMENT step", factoryId: "f-1" });
    const commits = fake.seen.filter((s) => s.path.endsWith("/staging/commit")).map((s) => JSON.parse(s.body.toString()));
    expect(commits).toEqual(Array(5).fill({ commitMessage: `factory ${cfg.version}` }));
    expect(JSON.parse(fake.seen.find((s) => s.method === "PATCH" && s.path.includes("/lines/"))!.body.toString())).toEqual({
      name: "triage",
      steps: [{ type: "runApp", app: { app: "c-known", entrypoint: "on-run" }, maxParallelism: 10 }],
    });
    expect(fake.seen.filter((s) => s.method === "POST" && s.path.endsWith("/lines")).map((s) => JSON.parse(s.body.toString()).name)).toEqual([
      "plan", "implement", "verify", "open-pr",
    ]);
    expect(mem.effects.get(`superplane:bootstrap:${cfg.version}`)).toMatchObject({
      run_id: "-",
      kind: "superplane",
      value: { org_id: "org-1", factory_id: "f-1", lines: sp.lines },
    });
    expect(Object.keys(LINES)).toEqual(["TRIAGE", "PLAN", "IMPLEMENT", "VERIFY", "OPEN_PR"]);
  });

  test("an existing owner and factory are reused", async () => {
    fake.on("GET", /^\/health$/, (_r, res) => void res.writeHead(200).end());
    fake.on("GET", /^\/api\/v1\/setup-owner\/status$/, (_r, res) => json(res, 200, { status: "done" }));
    fake.on("PATCH", /^\/api\/v1\/setup-owner\/progress$/, (_r, res) => json(res, 200, {}));
    fake.on("GET", /^\/admin\/api\/organizations$/, (_r, res) => json(res, 200, [{ id: "org-9" }]));
    fake.on("POST", /experimental-features/, (_r, res) => void res.writeHead(204).end());
    fake.on("GET", /^\/api\/v1\/factories$/, (_r, res) => json(res, 200, { factories: [{ key: FACTORY_KEY, id: "f-9" }] }));
    fake.on("GET", /^\/api\/v1\/factories\/f-9$/, (_r, res) =>
      json(res, 200, { factory: { lines: Object.values(LINES).map((n) => ({ name: n, id: `l-${n}`, steps: [{ app: { app: `c-${n}` } }] })) } }),
    );
    fake.on("GET", /^\/api\/v1\/canvases$/, (_r, res) => json(res, 200, {}));
    fake.on("PUT", /staging$/, (_r, res) => json(res, 200, {}));
    fake.on("POST", /staging\/commit$/, (_r, res) => json(res, 201, {}));
    fake.on("PATCH", /\/lines\//, (_r, res) => json(res, 200, {}));
    await sp.bootstrap();
    expect(sp.factoryId).toBe("f-9");
    expect(fake.seen.some((s) => s.path === "/api/v1/setup-owner")).toBe(false);
    expect(fake.seen.some((s) => s.method === "POST" && (s.path === "/api/v1/factories" || s.path === "/api/v1/canvases"))).toBe(false);
    expect(fake.seen.filter((s) => s.method === "PATCH" && s.path.includes("/lines/"))).toHaveLength(5);
  });

  test("no organization, a failed login, or a login without a cookie stop the bootstrap", async () => {
    fake.on("GET", /^\/health$/, (_r, res) => void res.writeHead(200).end());
    fake.on("GET", /^\/api\/v1\/setup-owner\/status$/, (_r, res) => json(res, 200, { status: "done" }));
    fake.on("PATCH", /progress$/, (_r, res) => json(res, 200, {}));
    fake.on("GET", /^\/admin\/api\/organizations$/, (_r, res) => json(res, 200, { organizations: [] }));
    await expect(sp.bootstrap()).rejects.toThrow("no SuperPlane organization found");
    fake.on("POST", /^\/login$/, (_r, res) => void res.writeHead(200).end());
    sp.cookies.clear();
    await expect(sp.login()).rejects.toThrow("login returned no session cookie");
    fake.on("POST", /^\/login$/, (_r, res) => void res.writeHead(403).end());
    await expect(sp.login()).rejects.toThrow("login: HTTP 403");
  });

  test("SuperPlane that never gets healthy", async () => {
    fake.on("GET", /^\/health$/, (_r, res) => void res.writeHead(503).end());
    const quick = new SuperPlane(cfg, mem.asDb(), fake.url, "/nope", "u", "/nope", { sleep: () => new Promise((r) => setTimeout(r, 5)), healthTimeoutS: 0.05 });
    await expect(quick.waitHealthy()).rejects.toThrow("SuperPlane did not become healthy");
  });
});

describe("work orders", () => {
  beforeEach(() => {
    sp.orgId = "org-1";
    sp.factoryId = "f-1";
    sp.lines = { ...LINES };
  });

  test("create, dispatch, comment, artifact, PR mirror and close", async () => {
    const O = "/api/v1/factories/f-1/orders";
    fake.on("POST", new RegExp(`^${O}$`), (_r, res) => json(res, 201, { order: { id: "wo-1" } }));
    fake.on("PATCH", /\/dispatch$/, (_r, res) => json(res, 200, {}));
    fake.on("POST", /\/comments$/, (_r, res) => json(res, 200, {}));
    fake.on("POST", /\/artifacts$/, (_r, res) => json(res, 200, {}));
    fake.on("POST", /\/prs$/, (_r, res) => json(res, 409, { error: "exists" }));
    fake.on("PATCH", /\/close$/, (_r, res) => json(res, 400, { error: "already closed" }));
    expect(await sp.createWorkOrder("t", "d")).toBe("wo-1");
    await sp.dispatch("wo-1", "OPEN_PR");
    await sp.comment("wo-1", "hello");
    await sp.artifact("wo-1", "markdown", { title: "Plan", body: "b" });
    await sp.pullRequest("wo-1", "acme/app", 12, "https://pr", "Title");
    await sp.close("wo-1", "failed");
    const bodies = fake.seen.map((s) => [s.method, s.path, JSON.parse(s.body.toString() || "null")]);
    expect(bodies).toEqual([
      ["POST", O, { title: "t", description: "d" }],
      ["PATCH", `${O}/wo-1/dispatch`, { lineName: "open-pr", replaceActive: true }],
      ["POST", `${O}/wo-1/comments`, { body: "hello" }],
      ["POST", `${O}/wo-1/artifacts`, { type: "TYPE_MARKDOWN", data: { title: "Plan", body: "b" } }],
      ["POST", "/api/v1/factories/f-1/prs", {
        workOrderId: "wo-1", provider: "PROVIDER_GITHUB", externalId: "12", repository: "acme/app", number: "12", url: "https://pr", title: "Title", state: "STATE_OPEN",
      }],
      ["PATCH", `${O}/wo-1/close`, { result: "RESULT_FAILED" }],
    ]);
    await expect(sp.dispatch("wo-1", "RECEIVED")).rejects.toThrow("no SuperPlane line for RECEIVED");
  });

  test("a 401 logs in again and retries; a third 401 fails", async () => {
    let n = 0;
    fake.on("POST", /\/comments$/, (r, res) => (++n === 1 ? void res.writeHead(401).end() : json(res, 200, { ok: String(r.headers.cookie) })));
    await sp.comment("wo-1", "x");
    expect(logins).toBe(1);
    expect(fake.seen.at(-1)!.headers.cookie).toBe("session=s1; other=1");
    fake.on("POST", /\/comments$/, (_r, res) => void res.writeHead(401).end("nope"));
    await expect(sp.comment("wo-1", "x")).rejects.toThrow(`POST /api/v1/factories/f-1/orders/wo-1/comments: HTTP 401: nope`);
    expect(logins).toBe(3);
  });

  test("an HTTP error names the call; a connection failure is retried twice, 3 s apart", async () => {
    fake.on("POST", /\/comments$/, (_r, res) => void res.writeHead(500).end("y".repeat(500)));
    await expect(sp.comment("wo-1", "x")).rejects.toThrow(new SuperPlaneError(`POST /api/v1/factories/f-1/orders/wo-1/comments: HTTP 500: ${"y".repeat(400)}`));
    const down = new SuperPlane(cfg, mem.asDb(), "http://127.0.0.1:1", "/nope", "u", "/nope", { sleep: async (ms) => void slept.push(ms) });
    down.factoryId = "f-1";
    await expect(down.comment("wo-1", "x")).rejects.toThrow("POST /api/v1/factories/f-1/orders/wo-1/comments: TypeError");
    expect(slept).toEqual([3000, 3000]);
  });
});
