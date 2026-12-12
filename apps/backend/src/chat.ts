/**
 * The dashboard chat's model side: the Claude agent the AG-UI endpoint serves, and the read tools
 * it calls on the server.
 *
 * The agent is @ag-ui/claude-agent-sdk's ClaudeAgentAdapter, in-process: it runs Claude Code through
 * the Agent SDK on the subscription token only, with Claude Code's built-in tools off. A paused
 * approval (a frontend tool call that waits for the operator) is kept in the session binding store
 * on Postgres (chat-store.ts sessionBindings), so it survives a restart; resuming also reads the
 * session's transcript from the chat's own CLAUDE_CONFIG_DIR, in the persistent data dir. The HTTP
 * routes that serve the agent are chat-routes.ts.
 *
 * One chat serves every factory the process runs. The read tools are an in-process MCP server
 * (createSdkMcpServer) over the same run data the dashboard API serves (run-views.ts runViews): every
 * factory's runs, each redacted through its own factory's policy, so the model sees what the run page
 * shows. Actions that change a run (answer, approve, retry) are not here: they are frontend
 * tools the chat declares, and run only after the operator approves them in the browser.
 */
import { EventType } from "@ag-ui/client";
import type { AbstractAgent, BaseEvent, RunAgentInput } from "@ag-ui/client";
import { ClaudeAgentAdapter } from "@ag-ui/claude-agent-sdk";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { McpSdkServerConfigWithInstance, Query } from "@anthropic-ai/claude-agent-sdk";
import type { WorkerTry, RunDetail, RunSummary } from "@factory/api";
import {
  ACTION_STATES,
  CHAT_AGENT,
  describeRunState,
  isGateWait,
  READ_TOOL_NAMES,
  READ_TOOL_PREFIX,
  READ_TOOL_SERVER,
} from "@factory/api/chat";
import type { ReadToolName, RunAction, RunNeedAction } from "@factory/api/chat";
import { concatMap, from, switchMap } from "rxjs";
import type { Observable } from "rxjs";
import { z } from "zod";

import { chatHistory, sessionBindings } from "./chat-store.js";
import type { ChatSessionBindings } from "./chat-store.js";
import type { ChatServices } from "./chat-routes.js";
import type { Config } from "./config.js";
import type { TextRedactor } from "./ctx.js";
import type { Db } from "./db.js";
import { getLogger } from "./log.js";
import { redactJson } from "./redact.js";
import { runThreadScopes } from "./run-threads.js";
import type { RunThreadScope, RunThreadScopes } from "./run-threads.js";
import { redactAll, runViews } from "./run-views.js";
import type { RunViews, RunViewSettings } from "./run-views.js";

const log = getLogger("factory.chat");

/** The read tools' call names (mcp__<server>__<tool>), as the agent's allowedTools lists them: pre-approved, so they run without asking. */
export const READ_TOOL_CALL_NAMES: ReadonlyArray<string> = READ_TOOL_NAMES.map((name) => `${READ_TOOL_PREFIX}${name}`);

/** The run's page in the dashboard: the chat renders it as a link. */
const runPageUrl = (id: string) => `/runs/${id}`;

/**
 * What the operator does for a run that waits on them: the states each action accepts (@factory/api/chat
 * ACTION_STATES), except REJECTED, plus blueprint gates (`gate:*`, which accept route or reply).
 */
const NEEDS: Record<string, Array<RunNeedAction>> = {};
for (const action of Object.keys(ACTION_STATES) as Array<RunAction>) {
  for (const state of ACTION_STATES[action].filter((s) => s !== "REJECTED")) (NEEDS[state] ??= []).push(action);
}

const GATE_NEEDS: Array<RunNeedAction> = ["route", "reply"];

function needsForState(state: string): Array<RunNeedAction> | undefined {
  if (isGateWait(state)) return GATE_NEEDS;
  return NEEDS[state];
}

/**
 * What list_runs answers: every run, newest first, or with `needsMe` only the latest run of each
 * issue that waits for the operator. `needs` lists what the operator could do, on the latest runs.
 */
export function listRuns(
  runs: Array<RunSummary>,
  needsMe: boolean,
): Array<RunSummary & { page: string; needs?: Array<RunNeedAction> }> {
  const seen = new Set<string>();
  const latest = runs.filter((r) => !seen.has(r.issue.ref) && seen.add(r.issue.ref));
  const latestSet = new Set(latest);
  const listed = needsMe ? latest.filter((r) => describeRunState(r.state).needsOperator) : runs;
  return listed.map((r) => {
    const needs = latestSet.has(r) ? needsForState(r.state) : undefined;
    return { ...r, page: runPageUrl(r.id), ...(needs ? { needs } : {}) };
  });
}

/** Tries that did not succeed: what an explanation of a run's end is built from. */
const PROBLEM_RESULTS: ReadonlySet<WorkerTry["result"]> = new Set(["failed", "rejected", "interrupted"]);

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

const FACTORY = z
  .string()
  .optional()
  .describe(
    "The factory's name (`factory` on each run). An issue or PR number names a run only within one factory's repository.",
  );

/** How a tool names one run: by exactly one of run_id, issue or pr; `factory` narrows an issue or PR number to its repository. */
const RUN_REF = {
  run_id: z.string().optional().describe("The run's id."),
  issue: z.number().int().optional().describe("The issue number in the factory's repository: its latest run."),
  pr: z
    .number()
    .int()
    .optional()
    .describe("The pull request number in the factory's repository: the run that opened it."),
  factory: FACTORY,
};
type RunRef = z.infer<z.ZodObject<typeof RUN_REF>>;

/** The run a RunRef names, or why there is none. */
async function findRun(views: RunViews, ref: RunRef): Promise<RunDetail | string> {
  const given = [ref.run_id, ref.issue, ref.pr].filter((v) => v !== undefined);
  if (given.length !== 1) return "give exactly one of run_id, issue or pr";
  let id = ref.run_id;
  if (id === undefined) {
    const what = ref.issue !== undefined ? `issue #${ref.issue}` : `pull request #${ref.pr}`;
    const matches = (await views.runs()).filter(
      (r) =>
        (ref.factory === undefined || r.factory === ref.factory) &&
        (ref.issue !== undefined ? r.issue.number === ref.issue : r.pr?.number === ref.pr),
    );
    const factories = [...new Set(matches.map((r) => r.factory))];
    if (factories.length > 1) return `${what} has runs in the factories ${factories.join(", ")}: give the factory too`;
    // Newest first: an issue's first match is its latest run.
    const match = matches[0];
    if (!match) return `no run for ${what}${ref.factory === undefined ? "" : ` in the factory ${ref.factory}`}`;
    id = match.id;
  }
  const run = await views.run(id);
  if (!run) return `no run ${id}`;
  return ref.factory === undefined || run.factory === ref.factory
    ? run
    : `run ${id} belongs to the factory ${run.factory}, not ${ref.factory}`;
}

function summaryOf(run: RunDetail): RunSummary & { page: string } {
  const { id, factory, issue, state, stateSeq, stateClass, startedAt, endedAt, fixAttempts, pr } = run;
  return { id, factory, issue, state, stateSeq, stateClass, startedAt, endedAt, fixAttempts, pr, page: runPageUrl(id) };
}

/** The run page's data without the tool-call ticks, which only the timeline draws. */
function withoutTicks(run: RunDetail) {
  return {
    ...run,
    page: runPageUrl(run.id),
    phases: run.phases.map((p) => ({
      ...p,
      workers: p.workers.map((w) => ({ ...w, tries: w.tries.map(({ toolCalls: _, ...t }) => t) })),
    })),
  };
}

/** Why the run ended where it is: its moves with their reasons, and every try that did not succeed. */
async function explainRun(views: RunViews, run: RunDetail) {
  const history = run.phases
    .flatMap((p) => p.stays.map((s) => ({ state: p.state, at: s.startedAt, reason: s.reason })))
    .concat(run.end ? [{ state: run.end.state, at: run.end.at, reason: run.end.reason }] : [])
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const tries = run.phases
    .flatMap((p) => p.workers.flatMap((w) => w.tries.map((t) => ({ state: p.state, worker: w.worker, t }))))
    .filter(({ t }) => PROBLEM_RESULTS.has(t.result))
    .sort((a, b) => Date.parse(a.t.startedAt) - Date.parse(b.t.startedAt));
  const problems = await Promise.all(
    tries.map(async ({ state, worker, t }) => ({
      state,
      worker,
      try: t.try,
      model: t.model,
      result: t.result,
      startedAt: t.startedAt,
      endedAt: t.endedAt,
      error: t.error,
      outcome: t.outcome,
      failedToolCalls: (t.toolCalls?.calls ?? []).filter((c) => c.failed).map((c) => c.label),
      transcriptEnd: await views.transcriptEnd(run.id, t.id),
    })),
  );
  return { run: summaryOf(run), end: run.end, history, problems };
}

/** The read tools, as an in-process MCP server. Build one per agent run: a server serves one connection. */
export function readTools(views: RunViews): McpSdkServerConfigWithInstance {
  const readOnly = { annotations: { readOnlyHint: true } };
  return createSdkMcpServer({
    name: READ_TOOL_SERVER,
    version: "1.0.0",
    tools: [
      tool(
        "list_runs" satisfies ReadToolName,
        "List the runs of every factory (each names its `factory`), newest first, each with its dashboard page. With factory, only that factory's runs. " +
          "With needs_me, only the runs that wait for the operator: " +
          "NEEDS_INFO (questions to answer), AWAIT_ANSWER (a Worker's Question to answer: a choice or free text), AWAIT_APPROVAL (a Worker's Approval request to approve or decline), AWAIT_PLAN_APPROVAL (a plan to approve), blueprint gates (gate:<stage>, to route or reply) and ESCALATED (to retry; only when no newer run of the issue replaced it). " +
          "`needs` lists what the operator could do: for a plan, approve or request-changes; for a gate, route or reply.",
        { needs_me: z.boolean().optional().describe("Only the runs that wait for the operator."), factory: FACTORY },
        async ({ needs_me, factory }) =>
          json({
            runs: listRuns(
              (await views.runs()).filter((r) => factory === undefined || r.factory === factory),
              needs_me === true,
            ),
          }),
        readOnly,
      ),
      tool(
        "get_run" satisfies ReadToolName,
        "One run's details, as its dashboard page shows them: its state, issue, PR, branch, how it ended, and its timeline of phases with each agent try's status, outcome and error. " +
          "Name the run by exactly one of run_id, issue (its latest run) or pr, and give its factory with an issue or pr.",
        RUN_REF,
        async (ref) => {
          const run = await findRun(views, ref);
          return typeof run === "string" ? refuse(run) : json(withoutTicks(run));
        },
        readOnly,
      ),
      tool(
        "why_escalated" satisfies ReadToolName,
        "Why a run ended ESCALATED or REJECTED, or why it is stuck: its state history with the engine's reasons, and every agent try that did not succeed, " +
          "with its error, its outcome (a verifier's verdict), its failed tool calls and how its transcript ends: the agent's final message when it finished (finished: true), " +
          "or, for a try that was killed or timed out, the last things it said, the tool calls it made and the tool errors it got. " +
          "Name the run by exactly one of run_id, issue or pr, and give its factory with an issue or pr.",
        RUN_REF,
        async (ref) => {
          const run = await findRun(views, ref);
          return typeof run === "string" ? refuse(run) : json(await explainRun(views, run));
        },
        readOnly,
      ),
    ],
  });
}

/** What the chat agent runs with: from the chat definition (model, prompt) and the deployment (the rest). */
export interface ChatAgentSettings {
  /** The chat definition's workerDefaults model. */
  model: string;
  /** The chat definition's chat-prompt template, rendered for every factory. */
  systemPrompt: string;
  /** The subscription token (CLAUDE_CODE_OAUTH_TOKEN): the only credential Claude Code gets. */
  oauthToken: string;
  /**
   * The chat's own CLAUDE_CONFIG_DIR, <FACTORY_DATA_DIR>/chat/claude: Claude Code's session
   * transcripts, which resuming a paused approval reads. Writable, and persistent with the data dir.
   */
  claudeConfigDir: string;
}

/** The trusted execution profile every chat session runs under; a binding naming another is refused. */
const PROFILE = "chat";

/** Carries a turn's Run Thread scope on its input: the adapter copies the input before buildOptions reads it. */
const SCOPE = Symbol("run thread scope");
type ScopedInput = RunAgentInput & { [SCOPE]?: RunThreadScope };

/**
 * ClaudeAgentAdapter with a Stop, and a thread that recovers from a failed resume.
 *
 * Stop: the CopilotKit runtime's stop route calls abortRun() on the run's per-request clone, which
 * carries the thread id. 0.0.9 has none: the answer went on, and the next message failed with
 * "Thread already running" (issue #48, Scope).
 *
 * A failed resume: the adapter reports it (RUN_ERROR) but keeps the binding with its paused call, so
 * every later message on the thread would retry the same resume. When a run that started fails while
 * its thread's binding holds a paused call, the binding is dropped before the error reaches the
 * client: the next message starts a new Claude session, and the model can ask again (issue #48).
 */
export class FactoryChatAgent extends ClaudeAgentAdapter {
  private store: ChatSessionBindings;
  private redactor: TextRedactor;
  private scopes: RunThreadScopes;

  constructor(
    config: ConstructorParameters<typeof ClaudeAgentAdapter>[0] & { sessionRecovery: { store: ChatSessionBindings } },
    redactor: TextRedactor,
    scopes: RunThreadScopes,
  ) {
    super(config);
    this.store = config.sessionRecovery.store;
    this.redactor = redactor;
    this.scopes = scopes;
  }

  /** The runtime runs a clone per request; AbstractAgent.clone() skips constructors and field initializers. */
  override clone(): FactoryChatAgent {
    const cloned = super.clone() as FactoryChatAgent;
    cloned.store = this.store;
    cloned.redactor = this.redactor;
    cloned.scopes = this.scopes;
    return cloned;
  }

  override abortRun(): void {
    // Private in the adapter, and shared by every clone (its clone()): the thread's running query.
    const query = (this as unknown as { activeQueries: Map<string, Pick<Query, "interrupt">> }).activeQueries.get(
      this.threadId,
    );
    query
      ?.interrupt()
      .catch((error: unknown) =>
        log.warning(
          `chat: could not interrupt thread ${this.threadId}: ${this.redactor.text(error instanceof Error ? error.message : String(error))}`,
        ),
      );
  }

  override run(input: RunAgentInput): Observable<BaseEvent> {
    // A refusal ("a run is already active") comes without RUN_STARTED: that thread's run goes on.
    let started = false;
    // The browser sends the whole conversation, including the operator's words in an action's result:
    // the model reads them redacted, as the stored history does.
    const safe: RunAgentInput = {
      ...input,
      messages: redactJson(input.messages, (t) => this.redactor.text(t)) as RunAgentInput["messages"],
    };
    // A scope that cannot be read fails the turn: it never runs with every factory's runs.
    return from(this.scopes(input.threadId)).pipe(
      switchMap((scope) => super.run(scope ? ({ ...safe, [SCOPE]: scope } as ScopedInput) : safe)),
      concatMap(async (event) => {
        if (event.type === EventType.RUN_STARTED) started = true;
        else if (event.type === EventType.RUN_ERROR && started) await this.forgetPausedCall(input.threadId);
        return event;
      }),
    );
  }

  /** In a Run Thread: the read tools see only its run, and the prompt says so. */
  override buildOptions(
    ...[input, profileOptions, resolveFrontendResult]: Parameters<ClaudeAgentAdapter["buildOptions"]>
  ): ReturnType<ClaudeAgentAdapter["buildOptions"]> {
    const scope = (input as ScopedInput)[SCOPE];
    if (!scope) return super.buildOptions(input, profileOptions, resolveFrontendResult);
    const options = super.buildOptions(
      input,
      { ...profileOptions, mcpServers: { ...profileOptions?.mcpServers, [READ_TOOL_SERVER]: readTools(scope.views) } },
      resolveFrontendResult,
    );
    return { ...options, systemPrompt: `${options.systemPrompt as string}\n\n${scope.prompt}` };
  }

  private async forgetPausedCall(threadId: string): Promise<void> {
    const binding = await this.store.load(threadId);
    if (!binding?.pending && !binding?.unsupportedPendingTools?.length) return;
    await this.store.delete(threadId);
    this.clearSession(threadId);
    log.info(`chat: thread ${threadId}: resuming its paused call failed; its next message starts a new session`);
  }
}

/** The process environment Claude Code needs, without anything else of the factory's. */
function claudeEnv(settings: ChatAgentSettings): Record<string, string> {
  const pass = (name: string) => (process.env[name] ? { [name]: process.env[name] } : {});
  return {
    ...pass("PATH"),
    ...pass("HOME"),
    CLAUDE_CODE_OAUTH_TOKEN: settings.oauthToken,
    CLAUDE_CONFIG_DIR: settings.claudeConfigDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
  };
}

/** The chat's agent: the read tools, no built-in tools, paused approvals kept in `bindings`, and what it logs redacted. */
export function chatAgent(
  settings: ChatAgentSettings,
  views: RunViews,
  bindings: ChatSessionBindings,
  redactor: TextRedactor,
  scopes: RunThreadScopes = async () => null,
): FactoryChatAgent {
  return new FactoryChatAgent(
    {
      agentId: CHAT_AGENT,
      description: "Answers questions about the factory's runs, and proposes actions the operator approves.",
      model: settings.model,
      systemPrompt: settings.systemPrompt,
      // Claude Code's built-in tools (Bash, Read, Edit, ...) are off; the read tools run without asking.
      tools: [],
      allowedTools: [...READ_TOOL_CALL_NAMES],
      // An explicit environment: no ANTHROPIC_API_KEY, whatever the factory's own holds.
      env: claudeEnv(settings),
      // Sessions are stored by working directory: a fixed one, so a restarted backend finds them.
      cwd: settings.claudeConfigDir,
      sessionRecovery: {
        profile: PROFILE,
        store: bindings,
        // A fresh read-tools server per run: one MCP server serves one connection.
        resolveProfile: async (profile) => {
          if (profile !== PROFILE) throw new Error(`unknown chat profile ${profile}`);
          return { mcpServers: { [READ_TOOL_SERVER]: readTools(views) } };
        },
      },
    },
    redactor,
    scopes,
  );
}

/**
 * The definition that supplies the dashboard chat's model and system prompt: the one with
 * `chat: true` in factory.yaml, or the sole definition when only one is loaded. Null when several
 * are loaded and none sets it: the chat is then off, and every factory still starts.
 */
export function chatDefinition(cfgs: ReadonlyArray<Config>): Config | null {
  if (cfgs.length === 0) throw new Error("the chat needs at least one factory definition");
  const chosen = cfgs.filter((c) => c.chat);
  if (chosen.length > 1) {
    throw new Error(`at most one definition may set chat: true (found: ${chosen.map((c) => c.name).join(", ")})`);
  }
  if (chosen.length === 1) return chosen[0]!;
  return cfgs.length === 1 ? cfgs[0]! : null;
}

/**
 * The chat agent's settings from the definitions and the deployment, or the names of the missing ones.
 * One chat serves every factory; the definition with `chat: true` (or the only definition) gives its
 * model and writes its prompt.
 *   CLAUDE_CODE_OAUTH_TOKEN   the subscription token (required)
 *   `dataDir`                 FACTORY_DATA_DIR: the chat's CLAUDE_CONFIG_DIR is <dataDir>/chat/claude
 */
export function chatFromDeployment(
  cfgs: ReadonlyArray<Config>,
  env: NodeJS.ProcessEnv,
  dataDir: string,
): ChatAgentSettings | { missing: Array<string> } {
  const cfg = chatDefinition(cfgs);
  if (!cfg) return { missing: ["chat: true in one factory.yaml"] };
  const oauthToken = env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (!oauthToken) return { missing: ["CLAUDE_CODE_OAUTH_TOKEN"] };
  return {
    model: cfg.defaultModel,
    systemPrompt: cfg.chatPrompt(cfgs),
    oauthToken,
    claudeConfigDir: join(dataDir, "chat", "claude"),
  };
}

/**
 * The dashboard's chat on the factory's database: the history, and the agent with its paused
 * approvals. Creates the chat's CLAUDE_CONFIG_DIR. Nothing else in this process runs Claude Code:
 * agent steps run in sandboxes with their own environment. A chat's own text (its history, paused
 * calls and logs) belongs to no one factory, so every factory's policy redacts it.
 */
export function chatServices(
  cfgs: ReadonlyArray<Config>,
  dashboard: RunViewSettings,
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): ChatServices | { missing: Array<string> } {
  const settings = chatFromDeployment(cfgs, env, dashboard.dataDir);
  if ("missing" in settings) return settings;
  mkdirSync(settings.claudeConfigDir, { recursive: true });
  // The Agent SDK's getSessionInfo/getSessionMessages, which the adapter calls in this process to resume, read process.env.CLAUDE_CONFIG_DIR.
  env.CLAUDE_CONFIG_DIR = settings.claudeConfigDir;
  // A fixed policy, not a setting: CopilotKit's runtime (chat-routes.ts) sends no telemetry, in compose or not.
  env.COPILOTKIT_TELEMETRY_DISABLED = "true";
  const redactor = { text: redactAll(dashboard) };
  const views = runViews(dashboard, db);
  return {
    history: chatHistory(db, redactor),
    // The adapter ships CommonJS typings (no `exports`), so its AbstractAgent is @ag-ui/client's
    // CommonJS declaration and the runtime's is the ESM one: the same class to TypeScript's eyes
    // only through this cast. The runtime calls agents by their methods, not by instanceof.
    agent: chatAgent(
      settings,
      views,
      sessionBindings(db, redactor),
      redactor,
      runThreadScopes(cfgs, views, db),
    ) as unknown as AbstractAgent,
  };
}
