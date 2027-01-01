/**
 * Host setup commands: get a machine ready to run the factory (see docs/running.md).
 *
 *   node dist/src/setup.js doctor
 *   node dist/src/setup.js github-app --key PATH [--app-id N --installation-id N] [--move]
 *   node dist/src/setup.js github-app create [--name NAME] [--public-url URL] [--force]
 *   node dist/src/setup.js env [--claude-token-file PATH | --claude-token-stdin]
 *   node dist/src/setup.js prepare
 *
 * They run on the host, not in the factory container; scripts/setup.sh starts them. The target
 * repo, routing labels and runner image come from the definition. No command prints a secret.
 * Exit codes: 0 ok; 1 a check failed or a step failed; 2 bad arguments.
 */
import { createPrivateKey, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import type { HttpBindings } from "@hono/node-server";
import { createAppAuth } from "@octokit/auth-app";
import { Hono } from "hono";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { listen } from "./api.js";
import * as config from "./config.js";
import type { Config } from "./config.js";
import { appCredentialsFromDir } from "./github-app.js";
import type { AppCredentials } from "./github-app.js";
import { repoRoot } from "./paths.js";

export const USAGE = `usage: setup <command>
  doctor                                   check this machine; print what to fix next
  github-app --key PATH [--app-id N --installation-id N] [--move]
                                           store the GitHub App's key and ids in deploy/github-app/
  github-app create [--name NAME] [--public-url URL] [--force]
                                           create the GitHub App from a local page; store its id, key and client
  env [--claude-token-file PATH | --claude-token-stdin]
                                           write deploy/.env (asks for the Claude token when none is given)
  prepare                                  create the routing labels and pull the container images`;

export type SetupCommand =
  | { cmd: "doctor" }
  | { cmd: "prepare" }
  | { cmd: "env"; tokenFile: string | null; tokenStdin: boolean }
  | { cmd: "github-app"; key: string; appId: string | null; installationId: number | null; move: boolean }
  | { cmd: "github-app create"; name: string | null; publicUrl: string | null; force: boolean };

export class UsageError extends Error {}

/** Flags `--name value`, `--name=value` and bare `--name`; anything else is an error. */
function flags(
  rest: ReadonlyArray<string>,
  valued: ReadonlyArray<string>,
  bare: ReadonlyArray<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const [name, inline] = a.startsWith("--") ? a.slice(2).split(/=(.*)/s, 2) : [a, undefined];
    if (bare.includes(name) && inline === undefined) out.set(name, "");
    else if (valued.includes(name)) {
      const v = inline ?? rest[++i];
      if (v === undefined) throw new UsageError(`argument --${name}: expected one argument`);
      out.set(name, v);
    } else throw new UsageError(`unrecognized arguments: ${a}`);
  }
  return out;
}

export function parseArgs(argv: ReadonlyArray<string>): SetupCommand {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined:
      throw new UsageError("a command is required");
    case "doctor":
    case "prepare":
      flags(rest, [], []);
      return { cmd };
    case "env": {
      const f = flags(rest, ["claude-token-file"], ["claude-token-stdin"]);
      if (f.has("claude-token-file") && f.has("claude-token-stdin"))
        throw new UsageError("use --claude-token-file or --claude-token-stdin, not both");
      return { cmd, tokenFile: f.get("claude-token-file") ?? null, tokenStdin: f.has("claude-token-stdin") };
    }
    case "github-app": {
      if (rest[0] === "create") {
        const f = flags(rest.slice(1), ["name", "public-url"], ["force"]);
        return {
          cmd: "github-app create",
          name: f.get("name") ?? null,
          publicUrl: f.get("public-url") ?? null,
          force: f.has("force"),
        };
      }
      const f = flags(rest, ["key", "app-id", "installation-id"], ["move"]);
      const key = f.get("key");
      if (!key) throw new UsageError("the following arguments are required: --key");
      const appId = f.get("app-id") ?? null;
      if (appId !== null && !/^\d+$/.test(appId)) throw new UsageError("--app-id must be a number");
      const inst = f.get("installation-id");
      if (inst !== undefined && !/^\d+$/.test(inst)) throw new UsageError("--installation-id must be a number");
      if ((appId === null) !== (inst === undefined))
        throw new UsageError("give --app-id and --installation-id together, or neither");
      return { cmd, key, appId, installationId: inst === undefined ? null : Number(inst), move: f.has("move") };
    }
    default:
      throw new UsageError(`invalid choice: '${cmd}' (choose from doctor, github-app, env, prepare)`);
  }
}

/**
 * What the factory's GitHub App needs (docs/running.md, GitHub App), from the calls the core makes.
 * Metadata: read is implicit. Dashboard sign-in (GET /user with a user token) needs no permission.
 */
export const REQUIRED_PERMISSIONS: Readonly<Record<string, "read" | "write">> = {
  // GET /repos/{repo}/actions/runs: the wait for CI on the PR's head commit (steps.ts).
  actions: "read",
  // git fetch and push of factory/ branches over HTTPS with the installation token (gitops.ts).
  contents: "write",
  // Issue intake (list issues, events, comments), comments on the issue, labels on the PR (adapters/github.ts, steps.ts).
  issues: "write",
  // GET/POST/PATCH /repos/{repo}/pulls: find, open and update the PR (steps.ts).
  pull_requests: "write",
};

const LEVEL: Record<string, number> = { read: 1, write: 2, admin: 3 };

/** The required permissions that `granted` lacks or holds at a lower level, as "name: level". */
export function missingPermissions(granted: Readonly<Record<string, string>>): Array<string> {
  return Object.entries(REQUIRED_PERMISSIONS)
    .filter(([name, need]) => (LEVEL[granted[name] ?? ""] ?? 0) < LEVEL[need]!)
    .map(([name, need]) => `${name}: ${need}`);
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Host {
  /** Absolute path of the core checkout (deploy/ lives in it). */
  root: string;
  /** Every factory definition (config.loadAll). */
  cfgs(): Array<Config>;
  exec(cmd: string, args: ReadonlyArray<string>): Promise<ExecResult>;
  fetch: typeof fetch;
  out(text: string): void;
  err(text: string): void;
  /** Read one line without echoing it. */
  secret(prompt: string): Promise<string>;
  stdin(): Promise<string>;
  /** Process environment variables the commands look at. */
  env: Readonly<Record<string, string | undefined>>;
}

const paths = (h: Host) => ({
  env: join(h.root, "deploy", ".env"),
  appDir: join(h.root, "deploy", "github-app"),
  compose: join(h.root, "deploy", "docker-compose.yml"),
  sandboxToml: join(h.root, "deploy", "opensandbox.toml"),
});

/** KEY=value lines of a dotenv file; later lines win; comments and blanks are skipped. */
export function parseEnvFile(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of text.split("\n")) {
    const mt = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (mt) m.set(mt[1]!, mt[2]!.trim());
  }
  return m;
}

/** Set `key` to `value` in a dotenv file's text: replace the line, or append one. Other lines are kept. */
export function upsertEnv(text: string, key: string, value: string): string {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const at = lines.findIndex((l) => new RegExp(`^\\s*${key}=`).test(l));
  if (at >= 0) lines[at] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
  return lines.join("\n") + "\n";
}

function readEnvFile(h: Host): string {
  const p = paths(h).env;
  return existsSync(p) ? readFileSync(p, "utf8") : "";
}

/** The GitHub App settings directory: FACTORY_GITHUB_APP_DIR from deploy/.env, else deploy/github-app/. */
function appDirOf(h: Host): string {
  return parseEnvFile(readEnvFile(h)).get("FACTORY_GITHUB_APP_DIR") || paths(h).appDir;
}

function writeEnvKey(h: Host, key: string, value: string): void {
  const p = paths(h).env;
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, upsertEnv(readEnvFile(h), key, value), { mode: 0o600 });
  chmodSync(p, 0o600);
}

// --- GitHub App ---------------------------------------------------------------------------

type Json = Record<string, any>;

const GITHUB_REQUEST_TIMEOUT_MS = 15_000;
const GITHUB_MAX_GET_RETRIES = 2;

export async function github(
  h: Host,
  token: string,
  path: string,
  method = "GET",
  timeoutMs = GITHUB_REQUEST_TIMEOUT_MS,
): Promise<Json> {
  const canRetry = method === "GET";
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await h.fetch(`https://api.github.com${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!canRetry || ![408, 429, 502, 503, 504].includes(res.status) || attempt >= GITHUB_MAX_GET_RETRIES) break;
    } catch (error) {
      if (!canRetry || attempt >= GITHUB_MAX_GET_RETRIES) throw error;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 2 ** attempt * 250);
    });
  }
  const body = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status} ${body.message ?? ""}`.trim());
  return body;
}

/** A short-lived JWT that proves we hold the App's key. */
async function appJwt(appId: string, privateKey: string): Promise<string> {
  return (await createAppAuth({ appId, privateKey })({ type: "app" })).token;
}

export interface AppCheck {
  permissions: Record<string, string>;
  repositories: Array<string>;
}

/** Use the credentials as the factory does: mint an installation token, then list what it reaches. */
export async function verifyApp(h: Host, c: AppCredentials): Promise<AppCheck> {
  const jwt = await appJwt(c.appId, c.privateKey);
  const minted = await github(h, jwt, `/app/installations/${c.installationId}/access_tokens`, "POST");
  const repos = await github(h, String(minted.token), "/installation/repositories");
  return {
    permissions: minted.permissions ?? {},
    repositories: (repos.repositories ?? []).map((r: Json) => String(r.full_name)),
  };
}

function isPrivateKey(pem: string): boolean {
  try {
    return createPrivateKey(pem).asymmetricKeyType === "rsa";
  } catch {
    return false;
  }
}

// --- doctor ---------------------------------------------------------------------------------

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  /** What to do when the check fails: the exact command or action. */
  fix?: string;
}

function versionAtLeast(v: string, min: ReadonlyArray<number>): boolean {
  const parts = v
    .replace(/^v/, "")
    .split(".")
    .map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < min.length; i++) {
    if ((parts[i] ?? 0) !== min[i]) return (parts[i] ?? 0) > min[i]!;
  }
  return true;
}

/** Container images the stack needs: every factory's default runner's, and the ones deploy/opensandbox.toml names. */
export function requiredImages(h: Host): Array<string> {
  const images = h.cfgs().map((cfg) => cfg.runner(cfg.defaultRunner).image);
  const toml = existsSync(paths(h).sandboxToml) ? readFileSync(paths(h).sandboxToml, "utf8") : "";
  for (const m of toml.matchAll(/^\s*(?:execd_)?image\s*=\s*"([^"]+)"/gm)) images.push(m[1]!);
  return [...new Set(images)];
}

function routingLabels(cfg: Config): Array<string> {
  return [...new Set(cfg.githubTriggers().flatMap((t) => t.labels))];
}

/** Every factory's target repository, once each. */
function targetRepos(h: Host): Array<string> {
  return [...new Set(h.cfgs().map((cfg) => cfg.targetRepo))];
}

/** The account the GitHub App lives on: the owner of the factories' target repositories. */
function appOwner(h: Host): string {
  const owners = [...new Set(targetRepos(h).map((r) => r.split("/")[0]!))];
  if (owners.length > 1)
    throw new Error(
      `the factories' repositories have several owners (${owners.join(", ")}); one GitHub App serves one owner`,
    );
  return owners[0]!;
}

export async function runChecks(h: Host): Promise<Array<Check>> {
  const out: Array<Check> = [];
  const add = (name: string, ok: boolean, detail: string, fix?: string) =>
    out.push({ name, ok, detail, ...(fix && { fix }) });
  const repos = targetRepos(h);
  const p = paths(h);

  const node = process.versions.node;
  add("Node 22 or later", versionAtLeast(node, [22]), node, "install Node 22 or later");

  const docker = await h.exec("docker", ["version", "--format", "{{.Server.Version}}"]);
  add(
    "Docker Engine reachable",
    docker.code === 0,
    docker.code === 0 ? docker.stdout.trim() : (docker.stderr.trim().split("\n")[0] ?? ""),
    "install Docker Engine and add your user to the docker group, then log in again",
  );
  const compose = await h.exec("docker", ["compose", "version", "--short"]);
  add(
    "Docker Compose 2.17 or later",
    compose.code === 0 && versionAtLeast(compose.stdout.trim(), [2, 17]),
    compose.code === 0 ? compose.stdout.trim() : "not found",
    "install the Docker Compose plugin (2.17 or later)",
  );
  const jq = await h.exec("jq", ["--version"]);
  add("jq installed", jq.code === 0, jq.stdout.trim(), "install jq (sudo apt install jq)");
  const gh = await h.exec("gh", ["auth", "status"]);
  add("gh signed in", gh.code === 0, gh.code === 0 ? "ok" : "not signed in", "gh auth login");

  const env = parseEnvFile(readEnvFile(h));
  add(
    "ANTHROPIC_API_KEY not set",
    !h.env.ANTHROPIC_API_KEY && !env.get("ANTHROPIC_API_KEY"),
    "the factory runs Claude on the subscription token only",
    "unset ANTHROPIC_API_KEY and remove it from deploy/.env",
  );
  add(
    "Claude token in deploy/.env",
    (env.get("CLAUDE_CODE_OAUTH_TOKEN") ?? "") !== "",
    existsSync(p.env) ? "deploy/.env" : "deploy/.env is missing",
    "run `claude setup-token`, then scripts/setup.sh env",
  );
  add(
    "FACTORY_GITHUB_APP_DIR in deploy/.env",
    (env.get("FACTORY_GITHUB_APP_DIR") ?? "") !== "",
    env.get("FACTORY_GITHUB_APP_DIR") ?? "not set",
    "scripts/setup.sh github-app create (a new App), or scripts/setup.sh github-app --key PATH (an existing App)",
  );

  const appDir = appDirOf(h);
  let creds: AppCredentials | null;
  try {
    creds = appCredentialsFromDir(appDir);
    if (!isPrivateKey(creds.privateKey)) throw new Error("private-key.pem is not an RSA private key");
    add("GitHub App files", true, appDir);
  } catch (error) {
    creds = null;
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    const key = join(appDir, "private-key.pem");
    // github-app create stores the App but not its installation, which is made by hand afterwards.
    const created =
      existsSync(join(appDir, "app-id")) && existsSync(key) && !existsSync(join(appDir, "installation-id"));
    add(
      "GitHub App files",
      false,
      created ? "no installation-id yet" : missing ? `not set up (nothing in ${appDir})` : (error as Error).message,
      created
        ? `install the App on ${repos.join(", ")}, then scripts/setup.sh github-app --key ${key}`
        : "scripts/setup.sh github-app create, or for an existing App scripts/setup.sh github-app --key PATH (the key is generated on the App's settings page, under Private keys)",
    );
  }
  if (creds) {
    try {
      const v = await verifyApp(h, creds);
      add("GitHub App token works", true, `installation ${creds.installationId}`);
      for (const repo of repos) {
        add(
          `GitHub App reaches ${repo}`,
          v.repositories.includes(repo),
          v.repositories.join(", ") || "no repositories",
          `add ${repo} to the installation's repository access`,
        );
      }
      const missing = missingPermissions(v.permissions);
      add(
        "GitHub App permissions",
        missing.length === 0,
        missing.length === 0 ? "complete" : `missing ${missing.join(", ")}`,
        "App settings → Permissions & events, then accept the change on the installation page",
      );
    } catch (error) {
      add(
        "GitHub App token works",
        false,
        (error as Error).message,
        "check the key belongs to this App and the ids are right: scripts/setup.sh github-app --key PATH",
      );
    }
  }

  for (const cfg of h.cfgs()) {
    const repo = cfg.targetRepo;
    const labels = routingLabels(cfg);
    const found = await h.exec("gh", ["label", "list", "-R", repo, "--json", "name", "--limit", "200"]);
    const have =
      found.code === 0 ? (JSON.parse(found.stdout || "[]") as Array<{ name: string }>).map((l) => l.name) : [];
    const lacking = labels.filter((l) => !have.includes(l));
    add(
      `Routing label on ${repo}`,
      found.code === 0 && lacking.length === 0,
      found.code === 0 ? labels.join(", ") : "cannot list labels",
      "scripts/setup.sh prepare",
    );
  }

  for (const image of requiredImages(h)) {
    if (docker.code !== 0) {
      add(`Image ${image}`, false, "cannot tell: Docker is not reachable", "fix Docker first");
      continue;
    }
    const r = await h.exec("docker", ["image", "inspect", image]);
    add(`Image ${image}`, r.code === 0, r.code === 0 ? "present" : "not pulled", "scripts/setup.sh prepare");
  }
  return out;
}

/**
 * The dashboard's public origin, or why the value cannot be one. The session cookie is `Secure`, which
 * browsers send only over https or to a loopback host, so http is allowed only on loopback (local use).
 */
export function publicOrigin(value: string): { origin: string } | { problem: string } {
  if (!URL.canParse(value)) return { problem: `not a URL: ${value}; give an https URL` };
  const u = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol === "https:" || (u.protocol === "http:" && loopback)) return { origin: u.origin };
  return { problem: `${value} is not https (http is only for localhost); give an https URL` };
}

/** The compose project's secrets volume (deploy/docker-compose.yml: project `factory`, volume `secrets`). */
const SECRETS_VOLUME = "factory_secrets";

/**
 * The dashboard's settings (dashboard.ts, dashboardFromDeployment). The dashboard is optional: these never
 * fail doctor, and each missing one names its own next step.
 */
export async function dashboardChecks(h: Host): Promise<Array<Check>> {
  const out: Array<Check> = [];
  const add = (name: string, ok: boolean, detail: string, fix: string) => out.push({ name, ok, detail, fix });
  const env = parseEnvFile(readEnvFile(h));
  const setting = (key: string) => (h.env[key] || env.get(key) || "").trim();
  const appDir = appDirOf(h);
  const appFile = (name: string, label: string, how: string) => {
    const path = join(appDir, name);
    let detail: string;
    try {
      detail = readFileSync(path, "utf8").trim() !== "" ? "" : "empty";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      detail = code === "ENOENT" ? "not set" : `unreadable: ${path} (${code ?? (error as Error).message})`;
    }
    add(label, detail === "", detail || path, `scripts/setup.sh github-app create (a new App), or ${how} ${path}`);
  };
  appFile("client-id", "Dashboard client id", "write the App's Client ID into");
  appFile(
    "client-secret",
    "Dashboard client secret",
    "generate a client secret on the App's settings page and write it into",
  );
  const publicUrl = setting("FACTORY_PUBLIC_URL");
  const origin = publicUrl ? publicOrigin(publicUrl) : { problem: "not set" };
  add(
    "Dashboard public URL",
    "origin" in origin,
    "origin" in origin ? origin.origin : origin.problem,
    "set FACTORY_PUBLIC_URL=https://<dashboard hostname> in deploy/.env (docs/running.md, Dashboard)",
  );
  const login = setting("FACTORY_DASHBOARD_LOGIN");
  add(
    "Dashboard allowed login",
    login !== "",
    login || "not set",
    "set FACTORY_DASHBOARD_LOGIN=<your GitHub login> in deploy/.env",
  );
  // The init service generates the secret into the secrets volume on start. Inspect first: `docker run -v`
  // would create a missing volume.
  const start =
    "start the stack, whose init service generates it: docker compose -f deploy/docker-compose.yml up -d --build --wait";
  if ((await h.exec("docker", ["volume", "inspect", SECRETS_VOLUME])).code !== 0)
    add("Dashboard session secret", false, `no ${SECRETS_VOLUME} volume yet`, start);
  else {
    const r = await h.exec("docker", [
      "run",
      "--rm",
      "--network",
      "none",
      "-v",
      `${SECRETS_VOLUME}:/s:ro`,
      "--entrypoint",
      "sh",
      "factory:local",
      "-c",
      '[ "$(tr -d "[:space:]" < /s/dashboard-session-secret | wc -c)" -ge 32 ]',
    ]);
    // Exit 1 is the test's answer; any other failure is Docker's (125: no factory:local image, for one).
    const detail =
      r.code === 0
        ? `${SECRETS_VOLUME}/dashboard-session-secret`
        : r.code === 1
          ? "missing or shorter than 32 characters"
          : `cannot tell: ${r.stderr.trim().split("\n")[0] ?? ""}`;
    add("Dashboard session secret", r.code === 0, detail, start);
  }
  return out;
}

export async function cmdDoctor(h: Host): Promise<number> {
  const line = (c: Check) => `${c.ok ? "✓" : "✗"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`;
  const checks = await runChecks(h);
  for (const c of checks) h.out(`${line(c)}\n`);
  h.out("\nDashboard (optional; it stays off until every setting is present):\n");
  for (const c of await dashboardChecks(h)) h.out(`${line(c)}${c.ok ? "" : ` → ${c.fix}`}\n`);
  const bad = checks.filter((c) => !c.ok);
  if (bad.length === 0) {
    h.out(`\nReady. Start the factory:\n  docker compose -f deploy/docker-compose.yml up -d --build --wait\n`);
    return 0;
  }
  h.out(`\n${bad.length} to fix. Next: ${bad[0]!.name} → ${bad[0]!.fix ?? "see docs/running.md"}\n`);
  return 1;
}

// --- github-app -----------------------------------------------------------------------------

/** Which installation the key belongs to: the owner's installation whose App the key signs for. */
async function discover(h: Host, key: string): Promise<{ appId: string; installationId: number }> {
  const owner = appOwner(h);
  const r = await h.exec("gh", [
    "api",
    `/orgs/${owner}/installations`,
    "--paginate",
    "--jq",
    ".installations[] | {id, app_id}",
  ]);
  if (r.code !== 0)
    throw new Error(
      `cannot list ${owner}'s App installations (${r.stderr.trim().split("\n")[0]}); pass --app-id and --installation-id`,
    );
  const candidates = r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { id: number; app_id: number });
  const errors = new Set<string>();
  for (const c of candidates) {
    try {
      await github(h, await appJwt(String(c.app_id), key), "/app");
      return { appId: String(c.app_id), installationId: c.id };
    } catch (error) {
      // GitHub answers 401 when this App is not the key's; any other error is a real failure.
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      errors.add(cause ? `${(error as Error).message} (${cause})` : (error as Error).message);
    }
  }
  const real = [...errors].filter((m) => !/: 401\b/.test(m));
  if (real.length > 0) throw new Error(`cannot check the key against GitHub: ${real[0]}`);
  throw new Error(
    `the key matches none of the ${candidates.length} App(s) installed on ${owner}; check it is the key of the factory's App`,
  );
}

export async function cmdGithubApp(h: Host, a: Extract<SetupCommand, { cmd: "github-app" }>): Promise<number> {
  const src = resolve(a.key);
  if (!existsSync(src)) {
    h.err(`setup: ${src} does not exist\n`);
    return 1;
  }
  const pem = readFileSync(src, "utf8");
  if (!isPrivateKey(pem)) {
    h.err(`setup: ${src} is not an RSA private key in PEM form\n`);
    return 1;
  }
  const ids =
    a.appId !== null && a.installationId !== null
      ? { appId: a.appId, installationId: a.installationId }
      : await discover(h, pem);
  const dir = appDirOf(h);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "app-id"), `${ids.appId}\n`, { mode: 0o600 });
  writeFileSync(join(dir, "installation-id"), `${ids.installationId}\n`, { mode: 0o600 });
  copyFileSync(src, join(dir, "private-key.pem"));
  chmodSync(join(dir, "private-key.pem"), 0o600);
  if (a.move && realpathSync(src) !== realpathSync(join(dir, "private-key.pem"))) unlinkSync(src);
  writeEnvKey(h, "FACTORY_GITHUB_APP_DIR", dir);
  h.out(
    `Stored app ${ids.appId}, installation ${ids.installationId} and the key in ${dir}; FACTORY_GITHUB_APP_DIR is set in deploy/.env.\n`,
  );
  if (!a.move) h.out(`The key is still at ${src}. Delete it, or run again with --move.\n`);

  const checks = (await runChecks(h)).filter((c) => c.name.startsWith("GitHub App"));
  for (const c of checks) h.out(`${c.ok ? "✓" : "✗"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}\n`);
  return checks.every((c) => c.ok) ? 0 : 1;
}

// --- github-app create ----------------------------------------------------------------------

/** GitHub's addresses; tests point them at a fake (the dashboard reads the same variables). */
function githubUrls(h: Host): { web: string; api: string } {
  const trim = (u: string) => u.replace(/\/+$/, "");
  return {
    web: trim(h.env.FACTORY_GITHUB_WEB_URL || "https://github.com"),
    api: trim(h.env.FACTORY_GITHUB_API_URL || "https://api.github.com"),
  };
}

/** The files of the App settings directory (github-app.ts; client-id and client-secret are the dashboard's). */
const APP_FILES = ["app-id", "installation-id", "private-key.pem", "client-id", "client-secret"] as const;

/** Why the App files cannot go into `dir`, or null: a symbolic link is never followed, and an App is replaced only with --force. */
function appDirRefusal(dir: string, force: boolean): string | null {
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink())
    return `${dir} is a symbolic link; point FACTORY_GITHUB_APP_DIR in deploy/.env at the real directory`;
  const existing = APP_FILES.filter((f) => existsSync(join(dir, f)));
  if (existing.length > 0 && !force)
    return `${dir} already holds a GitHub App (${existing.join(", ")}); run again with --force to replace it`;
  return null;
}

/**
 * Replace the App's files all together: each is staged as `.<name>.new` (mode 600) and renamed into place
 * only once every one is written, so a failed write leaves the old files as they were. The old
 * installation-id goes too: it does not belong to the new App.
 */
function storeAppFiles(dir: string, files: Readonly<Record<string, string>>): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const staged: Array<[string, string]> = [];
  try {
    for (const [name, value] of Object.entries(files)) {
      const tmp = join(dir, `.${name}.new`);
      // wx: never write through a file or link that is already there.
      writeFileSync(tmp, value, { mode: 0o600, flag: "wx" });
      staged.push([tmp, join(dir, name)]);
    }
  } catch (error) {
    for (const [tmp] of staged) rmSync(tmp, { force: true });
    throw error;
  }
  for (const [tmp, final] of staged) renameSync(tmp, final);
  rmSync(join(dir, "installation-id"), { force: true });
}

const escapeHtml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

type Ctx = Context<{ Bindings: HttpBindings }>;

/** Answer with a small HTML page; `body` is HTML, so escape what goes into it. */
function sendPage(c: Ctx, status: ContentfulStatusCode, title: string, body: string): Response {
  return c.body(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui;max-width:40rem;margin:4rem auto">${body}</body></html>`,
    status,
    {
      "Content-Type": "text/html; charset=utf-8",
    },
  );
}

/**
 * GitHub's App manifest flow (docs.github.com, "Registering a GitHub App from a manifest"): a local page posts
 * the manifest to GitHub, GitHub sends the browser back with a code, and the code is exchanged for the App's
 * id, key and OAuth client.
 */
export async function cmdCreateGithubApp(
  h: Host,
  a: Extract<SetupCommand, { cmd: "github-app create" }>,
): Promise<number> {
  const dir = appDirOf(h);
  const refusal = appDirRefusal(dir, a.force);
  if (refusal) {
    h.err(`setup: ${refusal}\n`);
    return 1;
  }
  const repos = targetRepos(h).join(", ");
  const gh = githubUrls(h);
  const env = parseEnvFile(readEnvFile(h));
  const given = a.publicUrl ?? (h.env.FACTORY_PUBLIC_URL || env.get("FACTORY_PUBLIC_URL") || "");
  const origin = given ? publicOrigin(given) : { problem: "none set" };
  if (!("origin" in origin)) {
    h.err(
      `setup: the App's callback URL needs the dashboard's public address (${origin.problem}); pass --public-url https://factory.example.com or set FACTORY_PUBLIC_URL in deploy/.env\n`,
    );
    return 1;
  }
  const publicUrl = origin.origin;
  const owner = appOwner(h);
  const ownerRes = await h.fetch(`${gh.api}/users/${owner}`, { headers: { Accept: "application/vnd.github+json" } });
  const ownerType = (await ownerRes.json().catch(() => ({}))) as Json;
  if (!ownerRes.ok) throw new Error(`GitHub GET /users/${owner}: ${ownerRes.status} ${ownerType.message ?? ""}`.trim());
  const newAppUrl =
    ownerType.type === "Organization"
      ? `${gh.web}/organizations/${owner}/settings/apps/new`
      : `${gh.web}/settings/apps/new`;
  const state = randomBytes(32).toString("hex");

  let exchanging = false;
  return new Promise<number>((done) => {
    let server: Awaited<ReturnType<typeof listen>>;
    /** End the command after this response: stop listening, and drop the browser's keep-alive socket once it is sent. */
    const finish = (c: Ctx, code: number) => {
      server.close(() => done(code));
      c.env.outgoing.on("finish", () => server.closeAllConnections());
    };
    const router = new Hono<{ Bindings: HttpBindings }>({ strict: true });
    // A web page whose DNS name is rebound to 127.0.0.1 reaches this port too, but with its own Host.
    router.use(async (c, next) => {
      const local = `http://127.0.0.1:${c.env.incoming.socket.localPort}`;
      if (c.req.header("host") !== new URL(local).host)
        return c.body(`open ${local}/\n`, 421, { "Content-Type": "text/plain" });
      await next();
    });
    router.notFound((c) => c.body(null, 404));
    router.all("/", (c) => {
      const local = `http://127.0.0.1:${c.env.incoming.socket.localPort}`;
      const manifest = {
        name: a.name ?? `${owner}-factory`,
        url: publicUrl,
        redirect_url: `${local}/created`,
        callback_urls: [`${publicUrl}/auth/callback`],
        // No webhook: the factory polls. GitHub's manifest parameters: hook_attributes needs `url`, and
        // `active` defaults to true (docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest#github-app-manifest-parameters).
        hook_attributes: { url: publicUrl, active: false },
        public: false,
        default_permissions: REQUIRED_PERMISSIONS,
        default_events: [],
      };
      return sendPage(
        c,
        200,
        "Create GitHub App",
        `<form method="post" action="${escapeHtml(`${newAppUrl}?state=${state}`)}"><input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}"><button type="submit">Create GitHub App</button></form>`,
      );
    });
    router.all("/created", async (c) => {
      // Only GitHub's redirect for the form this page sent carries our state (CSRF, docs: "state").
      const got = Buffer.from(c.req.query("state") ?? "");
      if (got.length !== state.length || !timingSafeEqual(got, Buffer.from(state))) {
        return sendPage(
          c,
          400,
          "Wrong state",
          "<p>This redirect does not belong to this page. Start again from the page's button.</p>",
        );
      }
      const code = c.req.query("code") ?? "";
      if (code === "") {
        return sendPage(
          c,
          400,
          "No code",
          "<p>GitHub's redirect carries a code; this one has none. Start again from the page's button.</p>",
        );
      }
      if (exchanging)
        return sendPage(c, 409, "Already in progress", "<p>The App is being created; see the terminal.</p>");
      exchanging = true;
      try {
        // The code is good for one exchange, within the hour (docs: "complete all three steps within one hour").
        const r = await h.fetch(`${gh.api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
          method: "POST",
          headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
        });
        const app = (await r.json().catch(() => ({}))) as Json;
        if (!r.ok)
          throw new Error(`GitHub POST /app-manifests/{code}/conversions: ${r.status} ${app.message ?? ""}`.trim());
        const invalid = [
          ...(Number.isInteger(app.id) && app.id > 0 ? [] : ["id"]),
          ...["pem", "client_id", "client_secret", "slug", "html_url"].filter(
            (k) => typeof app[k] !== "string" || app[k] === "",
          ),
        ];
        if (invalid.length > 0)
          throw new Error(`GitHub's answer has no valid ${invalid.join(", ")}; nothing was stored`);
        // Files may have appeared while the page was open.
        const late = appDirRefusal(dir, a.force);
        if (late) throw new Error(late);
        storeAppFiles(dir, {
          "app-id": `${app.id}\n`,
          "private-key.pem": String(app.pem),
          "client-id": `${app.client_id}\n`,
          "client-secret": `${app.client_secret}\n`,
        });
        writeEnvKey(h, "FACTORY_GITHUB_APP_DIR", dir);
        finish(c, 0);
        const install = `${app.html_url}/installations/new`;
        const record = `scripts/setup.sh github-app --key ${join(dir, "private-key.pem")}`;
        h.out(
          `Created the GitHub App ${app.slug} (id ${app.id}) and stored its id, key, client id and client secret in ${dir}; FACTORY_GITHUB_APP_DIR is set in deploy/.env.\n` +
            `Next: install it on ${repos} only: ${install}\nThen record the installation: ${record}\n`,
        );
        return sendPage(
          c,
          200,
          "GitHub App created",
          `<h1>GitHub App created</h1><p>The App's id, key, client id and client secret are stored in <code>${escapeHtml(dir)}</code>.</p>` +
            `<p>Next: <a href="${escapeHtml(install)}">install the App</a> on <code>${escapeHtml(repos)}</code> only, then run <code>${escapeHtml(record)}</code>.</p>`,
        );
      } catch (error) {
        // One try: a code cannot be exchanged twice, so a failure ends the command.
        const message = (error as Error).message;
        h.err(`setup: ${message}\n`);
        finish(c, 1);
        return sendPage(
          c,
          502,
          "GitHub App not created",
          `<p>${escapeHtml(message)}</p><p>See the terminal, then run the command again.</p>`,
        );
      }
    });
    listen(router, 0, "127.0.0.1").then(
      (s) => {
        server = s;
        s.on("error", (e) => {
          h.err(`setup: cannot serve the local page: ${e.message}\n`);
          done(1);
        });
        h.out(
          `Open http://127.0.0.1:${(s.address() as AddressInfo).port}/ in your browser and click "Create GitHub App".\n`,
        );
      },
      (error: unknown) => {
        h.err(`setup: cannot serve the local page: ${(error as Error).message}\n`);
        done(1);
      },
    );
  });
}

// --- env ------------------------------------------------------------------------------------

export async function cmdEnv(h: Host, a: Extract<SetupCommand, { cmd: "env" }>): Promise<number> {
  const existing = parseEnvFile(readEnvFile(h)).get("CLAUDE_CODE_OAUTH_TOKEN") ?? "";
  let token: string;
  if (a.tokenFile !== null) token = readFileSync(resolve(a.tokenFile), "utf8").trim();
  else if (a.tokenStdin) token = (await h.stdin()).trim();
  else if (existing !== "") {
    h.out(
      "deploy/.env already holds a Claude token; pass --claude-token-file or --claude-token-stdin to replace it.\n",
    );
    token = existing;
  } else token = await h.secret("Claude token (from `claude setup-token`)");
  if (token === "" || /\s/.test(token)) {
    h.err("setup: the Claude token is empty or contains whitespace\n");
    return 1;
  }
  writeEnvKey(h, "CLAUDE_CODE_OAUTH_TOKEN", token);
  h.out("Wrote CLAUDE_CODE_OAUTH_TOKEN to deploy/.env (mode 600).\n");
  return 0;
}

// --- prepare --------------------------------------------------------------------------------

export async function cmdPrepare(h: Host): Promise<number> {
  let ok = true;
  const step = async (name: string, cmd: string, args: Array<string>) => {
    const r = await h.exec(cmd, args);
    h.out(`${r.code === 0 ? "✓" : "✗"} ${name}${r.code === 0 ? "" : ` — ${r.stderr.trim().split("\n")[0]}`}\n`);
    ok &&= r.code === 0;
  };
  for (const cfg of h.cfgs()) {
    for (const label of routingLabels(cfg)) {
      // --force updates the label when it exists, so a second run changes nothing.
      await step(`label ${label} on ${cfg.targetRepo}`, "gh", [
        "label",
        "create",
        label,
        "-R",
        cfg.targetRepo,
        "--description",
        "Factory picks this up",
        "--force",
      ]);
    }
  }
  for (const image of requiredImages(h)) {
    if ((await h.exec("docker", ["image", "inspect", image])).code === 0) h.out(`✓ image ${image} already present\n`);
    else await step(`pull ${image}`, "docker", ["pull", image]);
  }
  return ok ? 0 : 1;
}

// --- main -----------------------------------------------------------------------------------

function run(cmd: string, args: ReadonlyArray<string>): Promise<ExecResult> {
  return new Promise((done) => {
    const child = spawn(cmd, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => done({ code: 127, stdout, stderr: e.message }));
    child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
  });
}

export const realHost = (): Host => ({
  root: repoRoot(),
  // The definitions in FACTORY_DEFINITIONS_DIR, when it names one: the image holds none, and without one
  // `prepare` and `doctor` skip the routing labels.
  cfgs: () => {
    try {
      return config.loadAll();
    } catch (error) {
      if (error instanceof config.NoDefinitionsError) return [];
      throw error;
    }
  },
  exec: run,
  fetch: globalThis.fetch,
  out: (t) => void process.stdout.write(t),
  err: (t) => void process.stderr.write(t),
  secret: async (prompt) => {
    const rl = createInterface({
      input: process.stdin,
      output: new Writable({ write: (_c, _e, cb) => cb() }),
      terminal: true,
    });
    process.stderr.write(`${prompt}: `);
    const v = await new Promise<string>((r) => {
      rl.question("", r);
    });
    rl.close();
    process.stderr.write("\n");
    return v.trim();
  },
  stdin: async () => {
    let s = "";
    for await (const chunk of process.stdin) s += chunk;
    return s;
  },
  env: process.env,
});

export async function main(argv: ReadonlyArray<string>, host: Host = realHost()): Promise<number> {
  let c: SetupCommand;
  try {
    c = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    host.err(`${USAGE}\nsetup: error: ${error.message}\n`);
    return 2;
  }
  try {
    switch (c.cmd) {
      case "doctor":
        return await cmdDoctor(host);
      case "github-app":
        return await cmdGithubApp(host, c);
      case "github-app create":
        return await cmdCreateGithubApp(host, c);
      case "env":
        return await cmdEnv(host, c);
      case "prepare":
        return await cmdPrepare(host);
    }
  } catch (error) {
    host.err(`setup: ${(error as Error).message}\n`);
    return 1;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(import.meta.filename);
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error: unknown) {
    process.stderr.write(`setup failed: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
