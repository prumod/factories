/**
 * GitHub's OAuth web flow, the one API call sign-in makes (GET /user), the App's installation
 * routes (a token, the account name, the repositories it can see) and the repositories' default
 * branch, tree and files, on the test HTTP fake. A suite sets what GitHub holds in a world file
 * (`FakeWorld`), which the fake reads on every request, so a spec in another process changes it.
 * Its authorize page asks for a username, the way GitHub's sign-in page does, so a browser test
 * chooses who signs in. One server stands in for both github.com and api.github.com.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";

import { HttpFake, json } from "../httpfake.js";
import type { Seen } from "../httpfake.js";

export interface FakeUser {
  login: string;
  name: string | null;
}

/** A 1x1 PNG: every user's avatar. */
const AVATAR = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkqPj/HwAEuAJ9Ixa4WQAAAABJRU5ErkJggg==",
  "base64",
);

const escape = (s: string) => s.replaceAll(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The GitHub App as GitHub knows it: its OAuth client and, when given, its registered Callback URL. */
export interface FakeApp {
  clientId: string;
  clientSecret: string;
  callbackUrl?: string;
  /** The App's Setup URL: where GitHub sends the browser after an installation, with `installation_id` and the `state` it was given. */
  setupUrl?: string;
}

/** The App's slug: the name in its install page's URL. */
export const APP_SLUG = "e2e-app";

/** The App's installations as GitHub answers for them. */
export interface FakeInstallations {
  /** The account name GitHub gives for an installation; null makes the lookup fail. */
  accountName: string | null;
  /** Called with each installation a token is minted for. */
  onTokenMinted(installationId: number): void;
}

/** What GitHub holds, as a suite sets it. */
export interface FakeWorld {
  /** The repositories (`owner/name`) each installation can see, by installation id. */
  installations?: Record<string, Array<string>>;
  /**
   * The account behind each installation: its name, and the logins that own it (who GitHub lists it
   * for, `GET /user/installations`; unset: every login). An installation without an entry is named
   * by the fake's default account name.
   */
  accounts?: Record<string, { name: string; owners?: Array<string> }>;
  /** The installation's repository listing answers 500. */
  listingFails?: boolean;
  /** The user's installation list, which the return from the install page is checked against, answers 500. */
  userInstallationsFail?: boolean;
  /** GitHub's id of each repository, by `owner/name`: a rename keeps the id, so two names can share one. A repository without an entry gets an id from its name. */
  ids?: Record<string, number>;
  /** The files of a repository's default branch, by repository. */
  repos?: Record<string, { defaultBranch?: string; files: Record<string, string> }>;
}

/** Where the fake appends one line per request that would change a repository (any method but GET). */
export const WRITES_FILE = "github-writes";

/** An id for a repository the world gives none: the same name always gets the same one. */
const idFromName = (name: string) => {
  const lower = name.toLowerCase();
  let hash = 7;
  for (let i = 0; i < lower.length; i++) hash = (hash * 31 + lower.charCodeAt(i)) % 1_000_000_007;
  return hash;
};

const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");

export async function startGitHubFake(
  app: FakeApp,
  users: Array<FakeUser>,
  installations: FakeInstallations = { accountName: "example-account", onTokenMinted: () => undefined },
  /** The world file and the directory the fake records writes in. */
  state?: { worldFile: string; dataDir: string },
): Promise<HttpFake> {
  const fake = new HttpFake();
  const codes = new Map<string, { login: string; redirectUri: string }>();
  const tokens = new Map<string, string>();
  /** The installation each token the fake minted belongs to. */
  const installationOf = new Map<string, number>();
  const world = (): FakeWorld =>
    state && existsSync(state.worldFile) ? (JSON.parse(readFileSync(state.worldFile, "utf8")) as FakeWorld) : {};
  const idOf = (name: string) => world().ids?.[name] ?? idFromName(name);
  const known = (login: string): FakeUser => users.find((u) => u.login === login) ?? { login, name: null };

  fake.on("GET", /^\/login\/oauth\/authorize$/, (req, res) => {
    if (req.query.get("client_id") !== app.clientId) return void res.writeHead(404).end("unknown client");
    // GitHub refuses a redirect_uri that is not the App's Callback URL.
    if (app.callbackUrl && req.query.get("redirect_uri") !== app.callbackUrl)
      return void res.writeHead(400).end("redirect_uri mismatch");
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
    const body = JSON.parse(req.body.toString("utf8") || "{}") as Record<string, string>;
    const grant = codes.get(body.code ?? "");
    codes.delete(body.code ?? "");
    if (
      body.client_id !== app.clientId ||
      body.client_secret !== app.clientSecret ||
      !grant ||
      grant.redirectUri !== body.redirect_uri
    ) {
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
    const installationId = Number(req.path.split("/")[3]);
    installations.onTokenMinted(installationId);
    const token = `ghs_${randomBytes(12).toString("hex")}`;
    installationOf.set(token, installationId);
    json(res, 201, {
      token,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      permissions: {},
      repository_selection: "selected",
    });
  });

  fake.on("GET", /^\/app\/installations\/\d+$/, (req, res) => {
    if (!signedByApp(req)) return json(res, 401, { message: "A JSON web token could not be decoded" });
    if (installations.accountName === null) return json(res, 500, { message: "Server Error" });
    const id = Number(req.path.split("/")[3]);
    json(res, 200, { id, account: { login: world().accounts?.[String(id)]?.name ?? installations.accountName } });
  });

  fake.on("GET", /^\/app$/, (req, res) => {
    if (!signedByApp(req)) return json(res, 401, { message: "A JSON web token could not be decoded" });
    json(res, 200, { slug: APP_SLUG, name: "Factory e2e" });
  });

  // GitHub's install page: the owner chooses an account (and, there, which repositories the App may see), then GitHub
  // sends the browser to the App's Setup URL with the installation and the `state` it was given. The App's
  // "Request user authorization during installation" is off, so no OAuth code comes with it.
  fake.on("GET", new RegExp(`^/apps/${APP_SLUG}/installations/new$`), (req, res) => {
    const options = Object.keys(world().installations ?? {})
      .map(
        (id) =>
          `<option value="${escape(id)}">${escape(world().accounts?.[id]?.name ?? installations.accountName ?? id)}</option>`,
      )
      .join("");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
      `<!doctype html><title>Install the factory's GitHub App</title><h1>Install the factory's GitHub App</h1>
       <form method="get" action="/apps/${APP_SLUG}/installations/install">
       <input type="hidden" name="state" value="${escape(req.query.get("state") ?? "")}">
       <label>Account <select name="installation_id">${options}</select></label>
       <button type="submit">Install</button></form>`,
    );
  });

  fake.on("GET", new RegExp(`^/apps/${APP_SLUG}/installations/install$`), (req, res) => {
    if (!app.setupUrl) return void res.writeHead(404).end("the App has no Setup URL");
    const to = new URL(app.setupUrl);
    to.searchParams.set("installation_id", req.query.get("installation_id") ?? "");
    to.searchParams.set("setup_action", "install");
    if (req.query.get("state")) to.searchParams.set("state", req.query.get("state")!);
    res.writeHead(302, { Location: to.toString() }).end();
  });

  // The installations the signed-in user can access: the user-to-server token the OAuth sign-in gives.
  fake.on("GET", /^\/user\/installations$/, (req, res) => {
    const login = tokens.get((req.headers.authorization ?? "").replace(/^bearer /i, ""));
    if (!login) return json(res, 401, { message: "Bad credentials" });
    if (world().userInstallationsFail) return json(res, 500, { message: "Server Error" });
    const mine = Object.keys(world().installations ?? {}).filter((id) => {
      const owners = world().accounts?.[id]?.owners;
      return !owners || owners.includes(login);
    });
    const perPage = Number(req.query.get("per_page") ?? 30);
    const page = Number(req.query.get("page") ?? 1);
    json(res, 200, {
      total_count: mine.length,
      installations: mine.slice((page - 1) * perPage, page * perPage).map((id) => ({
        id: Number(id),
        account: { login: world().accounts?.[id]?.name ?? installations.accountName },
      })),
    });
  });

  /** The installation whose token the request carries, and what it can see; null after answering 401. */
  const asInstallation = (req: Seen, res: ServerResponse) => {
    const id = installationOf.get((req.headers.authorization ?? "").replace(/^bearer /i, ""));
    if (id === undefined) {
      json(res, 401, { message: "Bad credentials" });
      return null;
    }
    return { id, visible: world().installations?.[String(id)] ?? [] };
  };

  fake.on("GET", /^\/installation\/repositories$/, (req, res) => {
    const installation = asInstallation(req, res);
    if (!installation) return;
    if (world().listingFails) return json(res, 500, { message: "Server Error" });
    const perPage = Number(req.query.get("per_page") ?? 30);
    const page = Number(req.query.get("page") ?? 1);
    const all = installation.visible;
    json(res, 200, {
      total_count: all.length,
      repositories: all.slice((page - 1) * perPage, page * perPage).map((full_name) => ({
        id: idOf(full_name),
        full_name,
        name: full_name.split("/")[1],
        owner: { login: full_name.split("/")[0] },
        default_branch: world().repos?.[full_name]?.defaultBranch ?? "main",
      })),
    });
  });

  /** A repository the installation can see, with its files; null after answering 404 or 401. */
  const repository = (req: Seen, res: ServerResponse) => {
    const installation = asInstallation(req, res);
    if (!installation) return null;
    const [, , owner, name] = req.path.split("/");
    const full = `${owner}/${name}`;
    const repo = world().repos?.[full];
    if (!repo || !installation.visible.includes(full)) {
      json(res, 404, { message: "Not Found" });
      return null;
    }
    const files = Object.entries(repo.files).sort(([a], [b]) => (a < b ? -1 : 1));
    return { full, defaultBranch: repo.defaultBranch ?? "main", files, commit: sha1(JSON.stringify(files)) };
  };

  fake.on("GET", /^\/repos\/[^/]+\/[^/]+$/, (req, res) => {
    const repo = repository(req, res);
    if (repo) json(res, 200, { id: idOf(repo.full), full_name: repo.full, default_branch: repo.defaultBranch });
  });

  // A repository by id, as GitHub answers it under whatever name the repository has now.
  fake.on("GET", /^\/repositories\/\d+$/, (req, res) => {
    const installation = asInstallation(req, res);
    if (!installation) return;
    const id = Number(req.path.split("/")[2]);
    const full = installation.visible.find((name) => idOf(name) === id);
    if (full === undefined) return json(res, 404, { message: "Not Found" });
    json(res, 200, { id, full_name: full, default_branch: world().repos?.[full]?.defaultBranch ?? "main" });
  });

  fake.on("GET", /^\/repos\/[^/]+\/[^/]+\/git\/ref\/heads\/.+$/, (req, res) => {
    const repo = repository(req, res);
    if (!repo) return;
    if (req.path.split("/").slice(7).join("/") !== repo.defaultBranch) return json(res, 404, { message: "Not Found" });
    json(res, 200, { object: { sha: repo.commit } });
  });

  fake.on("GET", /^\/repos\/[^/]+\/[^/]+\/git\/trees\/[0-9a-f]{40}$/, (req, res) => {
    const repo = repository(req, res);
    if (!repo) return;
    if (req.path.split("/")[6] !== repo.commit) return json(res, 404, { message: "Not Found" });
    json(res, 200, {
      sha: repo.commit,
      truncated: false,
      tree: repo.files.map(([path, content]) => ({ path, type: "blob", sha: sha1(content) })),
    });
  });

  fake.on("GET", /^\/repos\/[^/]+\/[^/]+\/git\/blobs\/[0-9a-f]{40}$/, (req, res) => {
    const repo = repository(req, res);
    if (!repo) return;
    const file = repo.files.find(([, content]) => sha1(content) === req.path.split("/")[6]);
    if (!file) return json(res, 404, { message: "Not Found" });
    json(res, 200, { sha: sha1(file[1]), encoding: "base64", content: Buffer.from(file[1]).toString("base64") });
  });

  // Registering must write nothing to a repository: the suite reads what lands here.
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    fake.on(method, /^\/repos\//, (req, res) => {
      if (state) appendFileSync(join(state.dataDir, WRITES_FILE), `${req.method} ${req.path}\n`);
      json(res, 403, { message: "the fake accepts no writes" });
    });
  }

  fake.on("GET", /^\/avatars\/[^/]+\.png$/, (_req, res) => {
    res.writeHead(200, { "Content-Type": "image/png" }).end(AVATAR);
  });

  return fake.start();
}
