/**
 * The backend the Playwright suite (apps/browser/e2e) drives: `cmdServe`, the factory's real `serve`
 * command, with the real step and dashboard server, a real Postgres (FACTORY_TEST_DATABASE_URL, from
 * test/with-postgres.sh) and a fixture definition directory. GitHub is replaced by an HTTP fake
 * (OAuth and API); the services the engine loop talks to are in-memory fakes.
 *
 * apps/browser/playwright.config.ts starts it and sets the E2E_* variables (apps/browser/e2e/world.ts).
 *
 *   E2E_PORT=4173 E2E_FACTORY_NAME=... E2E_ALLOWED=login:Name E2E_OTHER=login:Name \
 *     FACTORY_TEST_DATABASE_URL=postgres://... node dist/test/e2e/server.js
 */
import { cpSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serve } from "../../src/api.js";
import { cmdServe, type Services } from "../../src/cli.js";
import { load } from "../../src/config.js";
import type { Config } from "../../src/config.js";
import { dashboardFromDeployment, serveDashboard } from "../../src/dashboard.js";
import { PgDb } from "../../src/db.js";
import { repoRoot } from "../../src/paths.js";
import { FakeGitHub, LocalSandboxes } from "../fakes.js";
import { startGitHubFake } from "./github-fake.js";

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (apps/browser/playwright.config.ts sets it)`);
  return v;
}
/** "login:Display Name" */
function user(name: string): { login: string; name: string } {
  const [login, ...display] = need(name).split(":");
  return { login: login!, name: display.join(":") };
}

/** One fake repository's issues; the other factories' repositories have none. */
class OneRepoGitHub extends FakeGitHub {
  override async paged(path: string, params?: Parameters<FakeGitHub["paged"]>[1]): Promise<any[]> {
    return path.startsWith(`/repos/${this.repo}/`) ? super.paged(path, params) : [];
  }
}

/** The engine sees no open runs: the suite writes runs into the database (seed.ts) and owns their state. */
class SeededDb extends PgDb {
  override async openRuns(_factory: string): Promise<[]> {
    return [];
  }
}

const port = Number(need("E2E_PORT"));
/** Who may sign in, and another GitHub user. */
const ALLOWED = user("E2E_ALLOWED");
const OTHER = user("E2E_OTHER");
/** factory.yaml `name` of the fixture definition. */
const FACTORY_NAME = need("E2E_FACTORY_NAME");
/** factory.yaml `name` of the second fixture definition: the dashboard lists both. */
const SECOND_FACTORY_NAME = need("E2E_SECOND_FACTORY_NAME");
const databaseUrl = process.env.FACTORY_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("FACTORY_TEST_DATABASE_URL is not set: run under apps/backend/test/with-postgres.sh");

const scratch = mkdtempSync(join(tmpdir(), "factory-e2e-"));
const dir = (name: string) => {
  const d = join(scratch, name);
  mkdirSync(d);
  return d;
};

// The fixture definition: this repo's, renamed.
const definition = dir("definition");
cpSync(join(repoRoot(), "definitions", "factory-test"), definition, { recursive: true });
const factoryYaml = join(definition, "factory.yaml");
writeFileSync(factoryYaml, readFileSync(factoryYaml, "utf-8").replace(/^name: .*$/m, `name: ${FACTORY_NAME}`).replace(/^(\s+model): .*$/m, "$1: claude-e2e-default"));
const reviewer = join(definition, "agents", "reviewer", "agent.md");
writeFileSync(reviewer, readFileSync(reviewer, "utf-8").replace(/^model: .*$/m, "model: claude-e2e-review"));
const first = join(definition, "automations", "issue-assigned", "automation.md");
writeFileSync(
  first,
  readFileSync(first, "utf-8")
    .replace(/repos: .*/, "repos: [example-org/example-repo]")
    .replace(/assignees: .*/, "assignees: [e2e-assignee]")
    .replace(/labels: .*/, "labels: [e2e-label]"),
);

// Text in the definition that holds a secret: the dashboard shows it redacted.
const LEAKED = need("E2E_LEAKED_TOKEN");
const leak = (file: string, edit: (text: string) => string) => writeFileSync(file, edit(readFileSync(file, "utf-8")));
writeFileSync(
  factoryYaml,
  readFileSync(factoryYaml, "utf-8")
    .replace(/^(\s+)- owner: .*$/m, "$1- owner: example-org")
    .replace(/^(\s+)name: factory-test$/m, "$1name: example-repo")
    .replace(/^(git_author:\n\s+name): .*$/m, "$1: e2e-author")
    .replace(/^(\s+email): factory@.*$/m, "$1: e2e-author@example.com"),
);
leak(factoryYaml, (t) => t.replace(/^(\s+- "\.github\/CODEOWNERS")$/m, "$1\n  - \".github/CODEOWNERS\""));
leak(factoryYaml, (t) => t.replace(/^test_command: .*$/m, `test_command: "npm test --token ${LEAKED}"`));
const withDescription = (text: string) => text.replace(/^description: (.*)$/m, (_, d: string) => `description: ${d} See ${LEAKED}`);
for (const name of readdirSync(join(definition, "agents"))) {
  leak(join(definition, "agents", name, "agent.md"), (t) => `${withDescription(t).trimEnd()}\n\nThe deploy key is ${LEAKED}.\n`);
}
leak(join(definition, "skills", "plan", "SKILL.md"), withDescription);

// Agent-local skills: one only this agent has, and one that replaces the repo-wide skill of its name.
const localSkill = (name: string, description: string) => {
  const dir = join(definition, "agents", "implementer", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description} See ${LEAKED}\n---\n\n# ${name}\n`);
};
localSkill("local-check", "Only the implementer has this skill.");
localSkill("plan", "The implementer's own plan skill.");

// A second automation; the first one's filter holds generic values.
const second = join(definition, "automations", "label-bug");
mkdirSync(second, { recursive: true });
writeFileSync(
  join(second, "automation.md"),
  `---\ntriggers:\n  - provider: github\n    event: issue_assigned\n    filter:\n      repos: [example-org/example-repo, example-org/other-repo]\n      assignees: [alice, bob]\n      labels: [bug, urgent]\n---\nFix the bug the issue describes.\nThe deploy key is ${LEAKED}.\n`,
);
leak(join(definition, "automations", "issue-assigned", "automation.md"), (t) => `${t.trimEnd()}\nThe deploy key is ${LEAKED}.\n`);

// Six stakes covering every lifecycle state when the e2e suite seeds their schedules.
const stakesDir = join(definition, "stakes");
mkdirSync(stakesDir, { recursive: true });
const writeStake = (name: string, check: string, suspended: boolean, rule: string) =>
  writeFileSync(join(stakesDir, `${name}.md`), `---\ncheck: ${check}\nsuspended: ${suspended}\n---\n${rule}\n`);
writeStake("learning-rule", `"Every exported handler validates its input before calling the store."`, false, `Validate request inputs at the handler boundary. See ${LEAKED}.`);
writeStake("review-rule", `{ run: "npm run check:queries --token ${LEAKED}" }`, false, "Use parameterized queries for every database call.");
writeStake("relearning-rule", `"Avoid silent catch blocks in async handlers."`, false, "Log or rethrow errors in every async catch block.");
writeStake("suspended-rule", `"Use named exports instead of default exports."`, true, "Prefer named exports across modules.");
writeStake("stuck-rule", `{ run: "npm run check:cycles" }`, false, "Keep module imports acyclic.");
writeStake("throwout-rule", `"Keep helper functions under 40 lines."`, false, "Split long helpers into small composable units.");

// Deployment secrets and the GitHub App's sign-in settings, as deploy/init.sh and scripts/setup.sh write them.
const secrets = dir("secrets");
writeFileSync(join(secrets, "dashboard-session-secret"), `${need("E2E_SESSION_SECRET")}\n`);
const app = { clientId: "Iv23e2eclient", clientSecret: need("E2E_CLIENT_SECRET") };
const appDir = dir("github-app");
writeFileSync(join(appDir, "client-id"), `${app.clientId}\n`);
writeFileSync(join(appDir, "client-secret"), `${app.clientSecret}\n`);
writeFileSync(join(appDir, "app-id"), `${need("E2E_GITHUB_APP_ID")}\n`);
writeFileSync(join(appDir, "private-key.pem"), `-----BEGIN RSA PRIVATE KEY-----\n${need("E2E_GITHUB_APP_PRIVATE_KEY")}\n-----END RSA PRIVATE KEY-----\n`);

// The dashboard's own secrets in a definition text, and a file over the size limit.
const PRIVATE_KEY_PEM = readFileSync(join(appDir, "private-key.pem"), "utf-8");
leak(join(definition, "skills", "implement", "SKILL.md"), (t) =>
  `${t.trimEnd()}\n\nsession: ${readFileSync(join(secrets, "dashboard-session-secret"), "utf-8").trim()}\nclient: ${app.clientSecret}\nhook: ${process.env.FACTORY_SLACK_WEBHOOK_URL}\nkey:\n${PRIVATE_KEY_PEM}\n`,
);
writeFileSync(join(definition, "policies", "large-notes.txt"), `${"a line of notes\n".repeat(80_000)}`);

// A file that links out of the definition to a deployment secret: the dashboard must not follow it.
symlinkSync(join(secrets, "dashboard-session-secret"), join(definition, "policies", "stray-link.yaml"));

const github = await startGitHubFake({ ...app, callbackUrl: `http://127.0.0.1:${port}/auth/callback` }, [ALLOWED, OTHER]);
const env = {
  FACTORY_SECRETS_DIR: secrets,
  FACTORY_PUBLIC_URL: `http://127.0.0.1:${port}`,
  FACTORY_DASHBOARD_LOGIN: ALLOWED.login,
  FACTORY_GITHUB_WEB_URL: github.url,
  FACTORY_GITHUB_API_URL: github.url,
};
Object.assign(process.env, env);

// The second factory: this repo's definition for another repository, untouched but for its name.
const secondDefinition = dir("second-definition");
cpSync(join(repoRoot(), "definitions", "factory-test"), secondDefinition, { recursive: true });
const secondYaml = join(secondDefinition, "factory.yaml");
writeFileSync(secondYaml, readFileSync(secondYaml, "utf-8").replace(/^name: .*$/m, `name: ${SECOND_FACTORY_NAME}`).replace(/^(\s+)name: factory-test$/m, "$1name: second-repo").replace(/^(\s+)- owner: .*$/m, "$1- owner: example-org"));

const cfg = load(definition);
const cfgs: Config[] = [cfg, load(secondDefinition)];
mkdirSync(need("FACTORY_DATA_DIR"), { recursive: true });
writeFileSync(join(need("FACTORY_DATA_DIR"), "definition-dir"), definition);
writeFileSync(join(need("FACTORY_DATA_DIR"), "factory-version"), cfg.version);
const svc: Services = {
  configs: () => cfgs,
  db: () => new SeededDb({ connectionString: databaseUrl }),
  githubTokens: () => async () => "ghs_e2e_installation_token",
  github: () => new OneRepoGitHub(cfg.targetRepo),
  sandboxes: () => new LocalSandboxes(() => undefined),
  notifier: () => ({ notify: async () => undefined }),
  dashboard: (c) => dashboardFromDeployment(c, { env: process.env, appDir }),
  // The health check on any free port: the suite reaches only the dashboard, as a browser through a tunnel would.
  api: (db, ready) => serve(db, ready, 0, "127.0.0.1"),
  dashboardServer: (settings, db) => serveDashboard(settings, db, port, "127.0.0.1"),
};

const stop = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => stop.abort());
process.exitCode = await cmdServe(svc, stop.signal);
await github.stop();
