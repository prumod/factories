/**
 * The backend the Playwright suite (apps/browser/e2e) drives: `cmdServe`, the factory's real `serve`
 * command, with the real step and dashboard server, a real Postgres (FACTORY_TEST_DATABASE_URL, from
 * test/with-postgres.sh) and a fixture definition directory. GitHub is replaced by an HTTP fake
 * (OAuth and API); the services the engine loop talks to are in-memory fakes, and the chat's model is
 * a scripted AG-UI agent (fake-chat-agent.ts). With FACTORY_E2E_LIVE_CHAT=1 the chat is the real one
 * (chat.ts chatServices: Claude on CLAUDE_CODE_OAUTH_TOKEN, the fixture definition's own model) and the
 * rest stays fake: the live check, apps/browser/playwright.live.config.ts.
 *
 * apps/browser/playwright.config.ts starts it and sets the E2E_* variables (apps/browser/e2e/world.ts).
 *
 *   E2E_PORT=4173 E2E_FACTORY_NAME=... E2E_ALLOWED=login:Name E2E_OTHER=login:Name \
 *     FACTORY_TEST_DATABASE_URL=postgres://... node dist/test/e2e/server.js
 */
import { generateKeyPairSync } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EventType } from "@ag-ui/client";
import type { CustomEvent } from "@ag-ui/client";
import { CHAT_AGENT } from "@factory/api/chat";
import { request } from "@octokit/request";
import pg from "pg";
import { tap } from "rxjs";

import { GitHub } from "../../src/adapters/github.js";
import { serve } from "../../src/api.js";
import { chatServices, FactoryChatAgent } from "../../src/chat.js";
import { chatHistory } from "../../src/chat-store.js";
import { cmdServe, exitIfStopped, stopOnShutdownSignals } from "../../src/cli.js";
import type { Services } from "../../src/cli.js";
import { load, loadFolders } from "../../src/config.js";
import type { Config } from "../../src/config.js";
import { dashboardFromDeployment, serveDashboard } from "../../src/dashboard.js";
import { PgDb } from "../../src/db.js";
import { gitHubAppFromDir } from "../../src/github-app.js";
import type { TokenSource } from "../../src/github-app.js";
import { runThreadScopes } from "../../src/run-threads.js";
import { redactAll, runViews } from "../../src/run-views.js";
import { FakeGitHub, makeRemote } from "../fakes.js";
import { DurableSandboxes } from "../fakes/durable-sandboxes.js";
import { LocalSandboxes } from "../fakes/local-sandboxes.js";
import { FACTORY_FOLDER } from "./factory-folder.js";
import { fakeChatAgent } from "./fake-chat-agent.js";
import { startGitHubFake } from "./github-fake.js";
import { ENGINE_DEF, nested, variant } from "../engine-definition.js";
import { flatOfs, nestedOfs } from "../ofs-definition.js";
import { REPO } from "./seed.js";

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
  /** The factory's token source: like the real adapter, each request asks it for a token. */
  tokens: TokenSource = async () => "";

  override async paged(path: string, params?: Parameters<FakeGitHub["paged"]>[1]): Promise<Array<any>> {
    await this.tokens();
    return path.startsWith(`/repos/${this.repo}/`) ? super.paged(path, params) : [];
  }
}

/**
 * With E2E_RUNS_DRIVEN=1 the engine drives the runs the suite seeds, with sandboxes that outlive the process
 * (fakes/durable-sandboxes.ts): a spec restarts the server on the same database and the same sandboxes (spec #282).
 */
const RUNS_DRIVEN = process.env.E2E_RUNS_DRIVEN === "1";
const HOLD_STAGE = process.env.E2E_HOLD_STAGE;

/** The engine sees no open runs: the suite writes runs into the database (seed.ts) and owns their state. */
class SeededDb extends PgDb {
  override async openRuns(_factory: string): Promise<[]> {
    return [];
  }
}

/** Let the engine Move into the held Stage, and leave its Steps for the next server. */
class DrivenDb extends PgDb {
  override async openRuns(factory: string) {
    return (await super.openRuns(factory)).filter((run) => run.state !== HOLD_STAGE);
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
/** The real chat agent in place of the scripted one. */
const LIVE_CHAT = process.env.FACTORY_E2E_LIVE_CHAT === "1";
if (LIVE_CHAT && !process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim())
  throw new Error("FACTORY_E2E_LIVE_CHAT=1 needs CLAUDE_CODE_OAUTH_TOKEN");
if (LIVE_CHAT) {
  // The live check's record, in its server log, of what each Claude session started with: tool names and MCP status only.
  const run = Reflect.get(FactoryChatAgent.prototype, "run");
  FactoryChatAgent.prototype.run = function (this: FactoryChatAgent, input) {
    return run.call(this, input).pipe(
      tap((event) => {
        if (event.type !== EventType.CUSTOM || (event as CustomEvent).name !== "system:init") return;
        const { tools, mcp_servers } = (event as CustomEvent).value as {
          tools?: Array<string>;
          mcp_servers?: Array<{ name: string; status: string }>;
        };
        const mcpServers = mcp_servers?.map(({ name, status }) => ({ name, status }));
        console.log(
          `chat session init: ${JSON.stringify({ thread: input.threadId, afterDecision: input.messages.at(-1)?.role === "tool", tools, mcpServers })}`,
        );
      }),
    );
  };
}
const databaseUrl = process.env.FACTORY_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("FACTORY_TEST_DATABASE_URL is not set: run under apps/backend/test/with-postgres.sh");

/**
 * Creates the database the URL names, unless it exists. Each Playwright worker has its own server and database
 * (apps/browser/e2e/world.ts), and the config starts the servers before anything else runs, so each creates its own.
 */
async function createDatabase(url: string): Promise<void> {
  const maintenance = new URL(url);
  const name = maintenance.pathname.slice(1);
  maintenance.pathname = "/postgres";
  const client = new pg.Client({ connectionString: maintenance.toString() });
  await client.connect();
  try {
    await client.query(`CREATE DATABASE "${name}"`);
  } catch (error) {
    // 42P04: duplicate_database.
    if ((error as { code?: string }).code !== "42P04") throw error;
  } finally {
    await client.end();
  }
}
await createDatabase(databaseUrl);

const scratch = mkdtempSync(join(tmpdir(), "factory-e2e-"));
const dir = (name: string) => {
  const d = join(scratch, name);
  mkdirSync(d);
  return d;
};

// The fixture definition: this repo's, renamed.
const definition = dir("definition");
cpSync(ENGINE_DEF, definition, { recursive: true });
const factoryYaml = join(definition, "factory.yaml");
// The live chat runs on the definition's default model, a real one.
const named = readFileSync(factoryYaml, "utf8").replace(/^name: .*$/m, `name: ${FACTORY_NAME}`);
const configured = LIVE_CHAT ? named : named.replace(/^(\s+model): .*$/m, "$1: claude-e2e-default");
writeFileSync(factoryYaml, `${configured.trimEnd()}\nchat: true\n`);
const reviewer = join(definition, "workers", "reviewer", "worker.md");
writeFileSync(reviewer, readFileSync(reviewer, "utf8").replace(/^model: .*$/m, "model: claude-e2e-review"));
const first = join(definition, "automations", "issue-assigned", "automation.md");
writeFileSync(
  first,
  readFileSync(first, "utf8")
    .replace(/repos: .*/, "repos: [example-org/example-repo]")
    .replace(/assignees: .*/, "assignees: [e2e-assignee]")
    .replace(/labels: .*/, "labels: [e2e-label]"),
);

// Text in the definition that holds a secret: the dashboard shows it redacted.
const LEAKED = need("E2E_LEAKED_TOKEN");
const leak = (file: string, edit: (text: string) => string) => writeFileSync(file, edit(readFileSync(file, "utf8")));
writeFileSync(
  factoryYaml,
  readFileSync(factoryYaml, "utf8")
    .replace(/^(\s+)- owner: .*$/m, "$1- owner: example-org")
    .replace(/^(\s+)name: factory-test$/m, "$1name: example-repo")
    .replace(/^(git_author:\n\s+name): .*$/m, "$1: e2e-author")
    .replace(/^(\s+email): factory@.*$/m, "$1: e2e-author@example.com"),
);
leak(factoryYaml, (t) => t.replace(/^(\s+- "\.github\/CODEOWNERS")$/m, '$1\n  - ".github/CODEOWNERS"'));
leak(factoryYaml, (t) => t.replace(/^test_command: .*$/m, `test_command: "npm test --token ${LEAKED}"`));
const withDescription = (text: string) =>
  text.replace(/^description: (.*)$/m, (_, d: string) => `description: ${d} See ${LEAKED}`);
for (const name of readdirSync(join(definition, "workers"))) {
  leak(
    join(definition, "workers", name, "worker.md"),
    (t) => `${withDescription(t).trimEnd()}\n\nThe deploy key is ${LEAKED}.\n`,
  );
}
leak(join(definition, "skills", "plan", "SKILL.md"), withDescription);

// Worker-local skills: one only this Worker has, and one that replaces the repo-wide skill of its name.
const localSkill = (name: string, description: string) => {
  const dir = join(definition, "workers", "implementer", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description} See ${LEAKED}\n---\n\n# ${name}\n`,
  );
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
leak(
  join(definition, "automations", "issue-assigned", "automation.md"),
  (t) => `${t.trimEnd()}\nThe deploy key is ${LEAKED}.\n`,
);

// Six stakes covering every lifecycle state when the e2e suite seeds their schedules.
const stakesDir = join(definition, "stakes");
mkdirSync(stakesDir, { recursive: true });
const writeStake = (name: string, check: string, suspended: boolean, rule: string) =>
  writeFileSync(join(stakesDir, `${name}.md`), `---\ncheck: ${check}\nsuspended: ${suspended}\n---\n${rule}\n`);
writeStake(
  "learning-rule",
  `"Every exported handler validates its input before calling the store."`,
  false,
  `Validate request inputs at the handler boundary. See ${LEAKED}.`,
);
writeStake(
  "review-rule",
  `{ run: "npm run check:queries --token ${LEAKED}" }`,
  false,
  "Use parameterized queries for every database call.",
);
writeStake(
  "relearning-rule",
  `"Avoid silent catch blocks in async handlers."`,
  false,
  "Log or rethrow errors in every async catch block.",
);
writeStake(
  "suspended-rule",
  `"Use named exports instead of default exports."`,
  true,
  "Prefer named exports across modules.",
);
writeStake("stuck-rule", `{ run: "npm run check:cycles" }`, false, "Keep module imports acyclic.");
writeStake(
  "throwout-rule",
  `"Keep helper functions under 40 lines."`,
  false,
  "Split long helpers into small composable units.",
);

// Deployment secrets and the GitHub App's sign-in settings, as deploy/init.sh and scripts/setup.sh write them.
const secrets = dir("secrets");
writeFileSync(join(secrets, "dashboard-session-secret"), `${need("E2E_SESSION_SECRET")}\n`);
const app = { clientId: "Iv23e2eclient", clientSecret: need("E2E_CLIENT_SECRET") };
const appDir = dir("github-app");
writeFileSync(join(appDir, "client-id"), `${app.clientId}\n`);
writeFileSync(join(appDir, "client-secret"), `${app.clientSecret}\n`);
writeFileSync(join(appDir, "app-id"), `${need("E2E_GITHUB_APP_ID")}\n`);
writeFileSync(
  join(appDir, "private-key.pem"),
  `-----BEGIN RSA PRIVATE KEY-----\n${need("E2E_GITHUB_APP_PRIVATE_KEY")}\n-----END RSA PRIVATE KEY-----\n`,
);

// The dashboard's own secrets in a definition text, and a file over the size limit.
const PRIVATE_KEY_PEM = readFileSync(join(appDir, "private-key.pem"), "utf8");
leak(
  join(definition, "skills", "implement", "SKILL.md"),
  (t) =>
    `${t.trimEnd()}\n\nsession: ${readFileSync(join(secrets, "dashboard-session-secret"), "utf8").trim()}\nclient: ${app.clientSecret}\nhook: ${process.env.FACTORY_SLACK_WEBHOOK_URL}\nkey:\n${PRIVATE_KEY_PEM}\n`,
);
writeFileSync(join(definition, "policies", "large-notes.txt"), `${"a line of notes\n".repeat(80_000)}`);

// A file that links out of the definition to a deployment secret: the dashboard must not follow it.
symlinkSync(join(secrets, "dashboard-session-secret"), join(definition, "policies", "stray-link.yaml"));

// The App as the factory reads it, with a key that can sign: the key above is a marker the redaction specs look for.
const signingAppDir = dir("github-app-signing");
writeFileSync(join(signingAppDir, "app-id"), `${need("E2E_GITHUB_APP_ID")}\n`);
writeFileSync(
  join(signingAppDir, "private-key.pem"),
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey,
);
if (process.env.E2E_INSTALLATION_ID)
  writeFileSync(join(signingAppDir, "installation-id"), `${process.env.E2E_INSTALLATION_ID}\n`);

mkdirSync(need("FACTORY_DATA_DIR"), { recursive: true });
const github = await startGitHubFake(
  {
    ...app,
    callbackUrl: `http://127.0.0.1:${port}/auth/callback`,
    setupUrl: `http://127.0.0.1:${port}/auth/github-app/setup`,
  },
  [ALLOWED, OTHER],
  {
    accountName: process.env.E2E_ACCOUNT_LOOKUP === "fail" ? null : "e2e-account",
    // Where the suite reads which installation the factory's GitHub calls used.
    onTokenMinted: (installationId) =>
      appendFileSync(join(need("FACTORY_DATA_DIR"), "token-installations"), `${installationId}\n`),
  },
  { worldFile: join(need("FACTORY_DATA_DIR"), "github-world.json"), dataDir: need("FACTORY_DATA_DIR") },
);
const env = {
  FACTORY_SECRETS_DIR: secrets,
  FACTORY_PUBLIC_URL: `http://127.0.0.1:${port}`,
  FACTORY_DASHBOARD_LOGIN: ALLOWED.login,
  FACTORY_GITHUB_WEB_URL: github.url,
  FACTORY_GITHUB_API_URL: github.url,
  FACTORY_DEFINITIONS_PATH: FACTORY_FOLDER,
  // The registry's poll, so a spec waits seconds for a registered factory to start.
  FACTORY_DEFINITIONS_POLL_SECONDS: "1",
  // As chat.ts chatServices sets it for the real chat: the runtime sends no telemetry.
  COPILOTKIT_TELEMETRY_DISABLED: "true",
};
Object.assign(process.env, env);

// The second factory: this repo's definition for another repository, but for its name with implement and verify nested in a `work` Stage group.
const secondDefinition = dir("second-definition");
cpSync(variant(nested), secondDefinition, { recursive: true });
const secondYaml = join(secondDefinition, "factory.yaml");
writeFileSync(
  secondYaml,
  readFileSync(secondYaml, "utf8")
    .replace(/^name: .*$/m, `name: ${SECOND_FACTORY_NAME}`)
    .replace(/^(\s+)name: factory-test$/m, "$1name: second-repo")
    .replace(/^(\s+)- owner: .*$/m, "$1- owner: example-org"),
);

const inlineStages = process.env.E2E_INLINE_STAGES === "1";
const nestedScopes = process.env.E2E_NESTED_SCOPES === "1";
if (inlineStages || nestedScopes) appendFileSync(secondYaml, "\nchat: true\n");
const activeDefinition = nestedScopes
  ? nestedOfs((factory) => {
      const [owner, name] = REPO.split("/") as [string, string];
      factory.name = FACTORY_NAME;
      factory.repositories = [{ owner, name }];
      factory.blueprint.stages.work.displayName = "Build loop";
    }, dir("nested-ofs-definition"))
  : inlineStages
    ? flatOfs((factory) => {
        const [owner, name] = REPO.split("/") as [string, string];
        factory.name = FACTORY_NAME;
        factory.repositories = [{ owner, name }];
        factory.blueprint.start.to = "read";
        const stages: Record<string, unknown> = factory.blueprint.stages;
        delete stages.implement;
        delete stages.verify;
        stages.read = { worker: "driver", prompt: "Read the issue.", to: "decide" };
        stages.release = {
          worker: "driver",
          prompt: "Assess the release.",
          gates: { "Release approval": { prompt: "Is the release ready?", outputs: "Approval or feedback" } },
          to: [
            { stage: "rejected", when: "The release is declined" },
            { stage: "end", when: "The release is approved" },
          ],
        };
        stages.decide = {
          worker: "driver",
          prompt: "Decide what to do.",
          to: [
            { stage: "rejected", when: "out of scope" },
            { stage: "end", when: "in scope" },
          ],
        };
      }, dir("inline-definition"))
    : definition;
const cfg = load(activeDefinition);
const cfgs: Array<Config> = [cfg, load(secondDefinition)];
const e2eGit = makeRemote();
mkdirSync(need("FACTORY_DATA_DIR"), { recursive: true });
writeFileSync(join(need("FACTORY_DATA_DIR"), "definition-dir"), activeDefinition);
writeFileSync(join(need("FACTORY_DATA_DIR"), "factory-version"), cfg.version);
writeFileSync(join(need("FACTORY_DATA_DIR"), "e2e-git-remote"), e2eGit.remote);
writeFileSync(join(need("FACTORY_DATA_DIR"), "e2e-git-seed"), e2eGit.seed);
writeFileSync(join(need("FACTORY_DATA_DIR"), "e2e-git-base"), e2eGit.base);
/**
 * GitHub's issues for the runs the suite seeded for the fixture factory: each meets the first
 * automation's trigger, so a retry (chat.spec.ts) finds its issue. Only issues that have a run are
 * listed, so the engine's intake starts no run of its own. The comments it receives are kept in the
 * database for the suite.
 */
class RunsIssues extends OneRepoGitHub {
  private readonly db = new PgDb({ connectionString: databaseUrl });

  override async json(
    method: string,
    path: string,
    opts: { params?: Record<string, unknown>; json?: unknown } = {},
  ): Promise<any> {
    // A read of one issue too: a driven run, seeded after the last list, reads its own issue (spec #282).
    if (method === "GET" && (path === `/repos/${this.repo}/issues` || path.startsWith(`/repos/${this.repo}/issues/`))) {
      // Before every seeded run: an assignment after a finished run would make the intake start a new run of the issue.
      const at = "2020-01-01T00:00:00.000Z";
      const rows = await this.db.q<{ issue_ref: string }>(
        "SELECT DISTINCT issue_ref FROM runs WHERE factory = $1",
        FACTORY_NAME,
      );
      const withRuns = new Set(rows.map(({ issue_ref }) => Number(issue_ref.split("#")[1])));
      // A test's reset removes its runs: their issues go too, or the intake would start runs of them.
      for (const n of this.issues.keys()) if (!withRuns.has(n)) this.issues.delete(n);
      for (const n of withRuns) {
        if (this.issues.has(n)) continue;
        this.issue(n, {
          labels: ["e2e-label"],
          assignees: ["e2e-assignee"],
          events: [
            { event: "labeled", label: { name: "e2e-label" }, created_at: at },
            { event: "assigned", assignee: { login: "e2e-assignee" }, actor: { type: "User" }, created_at: at },
          ],
        });
      }
    }
    const result = await super.json(method, path, opts as never);
    // The comments the factory posts on an issue, where the suite reads them (Seed.issueComments).
    const posted = /\/issues\/(\d+)\/comments$/.exec(path);
    if (method === "POST" && posted) {
      await this.db.q(
        "INSERT INTO effects (key, run_id, kind, value) VALUES ($1, $2, 'e2e-issue-comment', $3)",
        `e2e-comment:${result.id}`,
        `issue#${posted[1]}`,
        JSON.stringify({ body: result.body }),
      );
    }
    return result;
  }
}
const githubApi = new RunsIssues(cfg.targetRepo);
const svc: Services = {
  // The fixture factories at start (none with E2E_NO_FACTORIES: a fresh deployment); a fetched folder (a registered repository) loads for real.
  configs: (from) =>
    from
      ? loadFolders(from.map(({ dir, ...githubFolder }) => ({ dir, githubFolder })))
      : process.env.E2E_NO_FACTORIES
        ? []
        : cfgs,
  db: () =>
    RUNS_DRIVEN ? new DrivenDb({ connectionString: databaseUrl }) : new SeededDb({ connectionString: databaseUrl }),
  githubApp: () => gitHubAppFromDir(signingAppDir, request.defaults({ baseUrl: github.url })),
  // The fixture factory's repository is in memory; any other repository (a registered one) is on the HTTP fake.
  github: (tokens) => {
    const remote = new GitHub(tokens, { apiUrl: github.url });
    const inMemory = () => {
      githubApi.tokens = tokens;
      return githubApi;
    };
    // A driven engine also reads the repository itself, by name and by the id it pinned (Engine.followTarget).
    const isFixture = (path: string) =>
      path.startsWith(`/repos/${githubApi.repo}/`) ||
      (RUNS_DRIVEN && (path === `/repos/${githubApi.repo}` || path === `/repositories/${githubApi.id}`));
    return {
      paged: (path, params) => inMemory().paged(path, params),
      json: (method, path, opts) =>
        isFixture(path) ? inMemory().json(method, path, opts) : remote.json(method, path, opts),
      text: (path) => (path.startsWith(`/repos/${githubApi.repo}/`) ? inMemory().text(path) : remote.text(path)),
    };
  },
  sandboxes: () =>
    RUNS_DRIVEN
      ? new DurableSandboxes(join(need("FACTORY_DATA_DIR"), "sandboxes"))
      : new LocalSandboxes(() => undefined),
  notifier: () => ({ notify: async () => undefined }),
  dashboard: (c) => dashboardFromDeployment(c, { env: process.env, appDir }),
  // The health check on any free port: the suite reaches only the dashboard, as a browser through a tunnel would.
  api: (db, ready) => serve(db, ready, 0, "127.0.0.1"),
  // The real history store, and a scripted AG-UI agent in place of the model (fake-chat-agent.ts); live, the real chat.
  chat: (chatCfgs, dashboard, db) => {
    if (LIVE_CHAT) return chatServices(chatCfgs, dashboard, db);
    const views = runViews(dashboard, db);
    return {
      history: chatHistory(db, { text: redactAll(dashboard) }),
      agent: fakeChatAgent(views, CHAT_AGENT, runThreadScopes(chatCfgs, views, db)),
    };
  },
  dashboardServer: (settings, services) => serveDashboard(settings, services, port, "127.0.0.1"),
  gitRemote: () => e2eGit.remote,
};

const stop = new AbortController();
stopOnShutdownSignals(stop);
const code = await cmdServe(svc, stop.signal);
await github.stop();
// As the real `serve` entry does: a stop does not wait for running steps.
exitIfStopped(stop.signal, code);
process.exitCode = code;
