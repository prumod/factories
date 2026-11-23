/**
 * GitHub's OAuth web flow, the one API call sign-in makes (GET /user) and the App's installation
 * routes (a token, the account name), on the test HTTP fake.
 * Its authorize page asks for a username, the way GitHub's sign-in page does, so a browser test
 * chooses who signs in. One server stands in for both github.com and api.github.com.
 */
import { randomBytes } from "node:crypto";

import { HttpFake, json, type Seen } from "../httpfake.js";

export interface FakeUser {
  login: string;
  name: string | null;
}

/** A 1x1 PNG: every user's avatar. */
const AVATAR = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkqPj/HwAEuAJ9Ixa4WQAAAABJRU5ErkJggg==", "base64");

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The GitHub App as GitHub knows it: its OAuth client and, when given, its registered Callback URL. */
export interface FakeApp {
  clientId: string;
  clientSecret: string;
  callbackUrl?: string;
}

/** The App's installations as GitHub answers for them. */
export interface FakeInstallations {
  /** The account name GitHub gives for an installation; null makes the lookup fail. */
  accountName: string | null;
  /** Called with each installation a token is minted for. */
  onTokenMinted(installationId: number): void;
}

export async function startGitHubFake(app: FakeApp, users: FakeUser[], installations: FakeInstallations = { accountName: "example-account", onTokenMinted: () => undefined }): Promise<HttpFake> {
  const fake = new HttpFake();
  const codes = new Map<string, { login: string; redirectUri: string }>();
  const tokens = new Map<string, string>();
  const known = (login: string): FakeUser => users.find((u) => u.login === login) ?? { login, name: null };

  fake.on("GET", /^\/login\/oauth\/authorize$/, (req, res) => {
    if (req.query.get("client_id") !== app.clientId) return void res.writeHead(404).end("unknown client");
    // GitHub refuses a redirect_uri that is not the App's Callback URL.
    if (app.callbackUrl && req.query.get("redirect_uri") !== app.callbackUrl) return void res.writeHead(400).end("redirect_uri mismatch");
    const hidden = ["client_id", "redirect_uri", "state"]
      .map((k) => `<input type="hidden" name="${k}" value="${escape(req.query.get(k) ?? "")}">`)
      .join("");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
      `<!doctype html><title>Sign in to GitHub</title><h1>Sign in to GitHub</h1>
       <form method="get" action="/login/oauth/authorize/grant">${hidden}
       <label>Username <input name="login" autocomplete="off"></label>
       <button type="submit">Authorize</button></form>`,
    );
  });

  fake.on("GET", /^\/login\/oauth\/authorize\/grant$/, (req, res) => {
    const code = randomBytes(8).toString("hex");
    const redirectUri = req.query.get("redirect_uri") ?? "";
    codes.set(code, { login: req.query.get("login") ?? "", redirectUri });
    const to = new URL(redirectUri);
    to.searchParams.set("code", code);
    to.searchParams.set("state", req.query.get("state") ?? "");
    res.writeHead(302, { Location: to.toString() }).end();
  });

  fake.on("POST", /^\/login\/oauth\/access_token$/, (req, res) => {
    const body = JSON.parse(req.body.toString("utf-8") || "{}") as Record<string, string>;
    const grant = codes.get(body.code ?? "");
    codes.delete(body.code ?? "");
    if (body.client_id !== app.clientId || body.client_secret !== app.clientSecret || !grant || grant.redirectUri !== body.redirect_uri) {
      return json(res, 200, { error: "bad_verification_code" });
    }
    const token = `gho_${randomBytes(12).toString("hex")}`;
    tokens.set(token, grant.login);
    json(res, 200, { access_token: token, token_type: "bearer", scope: "" });
  });

  fake.on("GET", /^\/user$/, (req, res) => {
    const login = tokens.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
    if (!login) return json(res, 401, { message: "Bad credentials" });
    const u = known(login);
    json(res, 200, { login: u.login, name: u.name, avatar_url: `${fake.url}/avatars/${u.login}.png` });
  });

  /** GitHub accepts only the App's own JWT on its /app routes. */
  const signedByApp = (req: Seen) => /^bearer ey/i.test(req.headers.authorization ?? "");

  fake.on("POST", /^\/app\/installations\/\d+\/access_tokens$/, (req, res) => {
    if (!signedByApp(req)) return json(res, 401, { message: "A JSON web token could not be decoded" });
    installations.onTokenMinted(Number(req.path.split("/")[3]));
    json(res, 201, { token: `ghs_${randomBytes(12).toString("hex")}`, expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: {}, repository_selection: "selected" });
  });

  fake.on("GET", /^\/app\/installations\/\d+$/, (req, res) => {
    if (!signedByApp(req)) return json(res, 401, { message: "A JSON web token could not be decoded" });
    if (installations.accountName === null) return json(res, 500, { message: "Server Error" });
    json(res, 200, { id: Number(req.path.split("/")[3]), account: { login: installations.accountName } });
  });

  fake.on("GET", /^\/avatars\/[^/]+\.png$/, (_req, res) => {
    res.writeHead(200, { "Content-Type": "image/png" }).end(AVATAR);
  });

  return fake.start();
}
