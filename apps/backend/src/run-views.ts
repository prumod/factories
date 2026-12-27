/**
 * The run read model: the runs as the dashboard shows them (the Runs list and the run page, the HTTP
 * API) and as the Foreman's read tools see them. Everything stored passes through the redactor
 * first. Depends on the database and the run data directory only, so both the dashboard and the Foreman
 * can use it.
 */
import { z } from "zod";
import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

import type {
  WorkerLane,
  WorkerTry,
  PhaseKind,
  RunDetail,
  RunList,
  RunMilestone,
  RunStakeAttachment,
  RunStateClass,
  RunSummary,
  RunThreadPrompt,
  TimelinePhase,
  TryResult,
  TryToolCalls,
  WorkspaceEvent,
} from "@factory/api";
import {
  CORE_PHASES,
  describeRunState,
  isTerminalState,
  looksLikeStepState,
  QUEUED_STATE,
  STAGE_NAME_PATTERN,
} from "@factory/api/run-states";

import { isTransitionRole, scopeForStep, scopeWorker } from "./blueprint.js";
import type { Config, Harness } from "./config.js";
import type { Db, Run, RunCursor, RunState, RunStateFilter, RunSummaryRow, StakeAttachment, Step } from "./db.js";
import { isStepState, runPhase } from "./engine.js";
import type { RunPhase } from "./engine.js";
import { getLogger } from "./log.js";
import { redactJson } from "./redact.js";
import { askingStep, gateVerdicts, questionOf, requestText } from "./waits.js";
import { redactStakeCheck } from "./stakes.js";
import { readTranscript, toolCalls as transcriptToolCalls } from "./transcript.js";
import type { EventRow } from "./events.js";
import { pullRequestOf, pushOf } from "./push-broker.js";
import { readStageOutputs } from "./worker-session.js";

const log = getLogger("factory.dashboard");

/**
 * The browser holds a whole transcript in memory to pair calls with results, and the Raw tab draws
 * every line, so a larger file is refused rather than streamed: streaming would not shrink what the
 * browser keeps. A step of 80 turns writes a few MB; this leaves room for long tool outputs.
 */
export const TRANSCRIPT_LIMIT_BYTES = 16 * 1024 * 1024;

/** Default and maximum page size for `GET /api/dashboard/runs`. */
export const DEFAULT_RUNS_PAGE_LIMIT = 100;
export const MAX_RUNS_PAGE_LIMIT = 100;

export const RUN_STATE_CLASS_NAMES = [
  "running",
  "waiting",
  "stopped",
  "succeeded",
  "rejected",
  "escalated",
  "cancelled",
] as const satisfies ReadonlyArray<RunStateClass>;

/** Single source of truth for both `stateClass()` and `stateClassFilter()` so SQL filtering cannot drift from UI badges. */
const EXACT_STATE_CLASSES = {
  stopped: "STOPPED",
  cancelled: "CANCELLED",
  rejected: "REJECTED",
  escalated: "ESCALATED",
  succeeded: "DONE",
} as const satisfies Partial<Record<RunStateClass, string>>;

const EXACT_CLASS_BY_STATE = new Map<string, RunStateClass>(
  Object.entries(EXACT_STATE_CLASSES).map(([klass, state]) => [state, klass as RunStateClass]),
);

const RUNNING_EXACT_STATES: ReadonlyArray<string> = [QUEUED_STATE, ...CORE_PHASES];

/** The group of states a run's state belongs to, in the words the Runs list shows. */
export function stateClass(run: Pick<Run, "state">): RunStateClass {
  const exact = EXACT_CLASS_BY_STATE.get(run.state);
  if (exact) return exact;
  return runPhase(run) === "waiting" ? "waiting" : "running";
}

/** SQL filter predicate for `klass`, derived from the same state-classification rules as `stateClass()` / `runPhase()`. */
export function stateClassFilter(klass: RunStateClass): RunStateFilter {
  if (klass in EXACT_STATE_CLASSES) {
    return { kind: "exact", state: EXACT_STATE_CLASSES[klass as keyof typeof EXACT_STATE_CLASSES] };
  }
  if (klass === "running") {
    return { kind: "running", exactStates: RUNNING_EXACT_STATES, pattern: STAGE_NAME_PATTERN.source };
  }
  return {
    kind: "waiting",
    excludedStates: [...Object.values(EXACT_STATE_CLASSES), ...RUNNING_EXACT_STATES],
    excludedPattern: STAGE_NAME_PATTERN.source,
  };
}

export const runTimestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/)
  .refine((value) => !Number.isNaN(Date.parse(value)));

const encodedCursorSchema = z.object({
  createdAt: runTimestampSchema,
  arrivalAt: runTimestampSchema,
  id: z.string().min(1),
});

export function encodeRunCursor(cursor: RunCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeRunCursor(token: string): RunCursor | null {
  try {
    const decoded = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as unknown;
    const parsed = encodedCursorSchema.safeParse(decoded);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The ticket fields the dashboard shows (intake.ts Ticket, stored as JSON on the run). */
export const ticketOf = (run: Pick<Run, "ticket">) =>
  run.ticket as { repo: string; number: number; title: string; url: string };

/** A run as the dashboard shows it. The ticket and the PR link are agent- and issue-authored text: they pass through `redact` here, so no route that lists or acts on a run can leak them. */
export function summary(
  run: Omit<RunSummaryRow, "created_at_cursor" | "arrival_at_cursor">,
  redact: (text: string) => string,
): RunSummary {
  const ticket = ticketOf(run);
  const klass = stateClass(run);
  const endedAt = isTerminalState(run.state) ? run.state_entered_at : null;
  const pr =
    run.pr && typeof run.pr.url === "string" && typeof run.pr.number === "number"
      ? { url: redact(run.pr.url), number: run.pr.number }
      : null;
  return {
    id: run.id,
    ...(run.ticket.source === "question" ? { kind: "question" as const } : {}),
    factory: run.factory,
    issue: { ref: redact(run.issue_ref), number: ticket.number, title: redact(ticket.title), url: redact(ticket.url) },
    state: run.state,
    stateSeq: run.state_seq,
    stateClass: klass,
    startedAt: run.created_at.toISOString(),
    endedAt: endedAt?.toISOString() ?? null,
    fixAttempts: run.fix_attempts,
    pr,
  };
}

/** How the timeline draws a phase, by what a run in its state is doing (the engine's runPhase). */
const PHASE_KIND: Record<Exclude<RunPhase, "done">, PhaseKind> = { queued: "queued", active: "work", waiting: "wait" };

/** What the dashboard does to stored text before it leaves the factory, how it names Workers, and what a try's transcript records. */
interface Disclosure {
  redact: (text: string) => string;
  workerName: (role: string, state: string) => string;
  /** Whether a step runs in the state: a leaf stage of the factory's blueprint, or a core phase. */
  isStep: (state: string) => boolean;
  /** The blueprint Stage that runs in the state: its label and its parent Scope. Null for any other state (a wait, a core phase, a factory this process does not load). */
  stage: (state: string) => { label: string; group: string | null; scope: boolean } | null;
  /** The tool calls of a step's stored transcript (null: none, or too large to read). */
  toolCalls: (stepId: string) => TryToolCalls | null;
}

export function tryResult(step: Step): TryResult {
  switch (step.status) {
    case "pending":
      return "queued";
    case "running":
      return "running";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    case "succeeded":
      // A verifier's verdict that did not pass rejects the candidate.
      return step.role === "verifier" && typeof step.outcome?.verdict === "string" && step.outcome.verdict !== "pass"
        ? "rejected"
        : "succeeded";
  }
}

function workerTry(step: Step, position: number, { redact, toolCalls }: Disclosure): WorkerTry {
  return {
    id: step.id,
    position,
    try: step.try,
    model: step.model,
    status: step.status,
    result: tryResult(step),
    startedAt: (step.started_at ?? step.created_at).toISOString(),
    endedAt: step.finished_at?.toISOString() ?? null,
    outcome: step.outcome === null ? null : redactJson(step.outcome, redact),
    error: step.error && redact(step.error),
    reattaches: step.reattaches.map((at) => at.toISOString()),
    toolCalls: toolCalls(step.id),
  };
}

/** The Worker sub-lanes of each state: one per Worker, ordered by first try. Steps without a Worker (OPEN_PR) have none. */
function workerLanes(steps: Array<Step>, disclosure: Disclosure): Map<string, Array<WorkerLane>> {
  const byState = new Map<string, Map<string, WorkerLane>>();
  const ordered = [...steps].sort(
    (a, b) => (a.started_at ?? a.created_at).getTime() - (b.started_at ?? b.created_at).getTime(),
  );
  for (const step of ordered) {
    if (!step.role) continue;
    const worker = disclosure.workerName(step.role, step.state);
    const lanes = byState.get(step.state) ?? new Map<string, WorkerLane>();
    const lane = lanes.get(worker) ?? { worker, models: [], tries: [] };
    if (step.model && !lane.models.includes(step.model)) lane.models.push(step.model);
    lane.tries.push(workerTry(step, lane.tries.length + 1, disclosure));
    lanes.set(worker, lane);
    byState.set(step.state, lanes);
  }
  return new Map([...byState].map(([state, lanes]) => [state, [...lanes.values()]]));
}

/**
 * The timeline's phases from the run's run_states rows: each row starts a stay that lasts until the
 * next row, or until `endedAt` (null: still there) for the last. A terminal state is no stay.
 */
function timelinePhases(
  states: Array<RunState>,
  steps: Array<Step>,
  endedAt: string | null,
  disclosure: Disclosure,
  readOnly: boolean,
): Array<TimelinePhase> {
  const { redact } = disclosure;
  const workers = workerLanes(steps, disclosure);
  const phases = new Map<string, TimelinePhase>();
  states.forEach((move, i) => {
    const phase = runPhase({ state: move.state });
    if (phase === "done") return;
    const next = states[i + 1];
    const stay = {
      startedAt: move.at.toISOString(),
      endedAt: next ? next.at.toISOString() : endedAt,
      reason: move.reason && redact(move.reason),
      attempt: move.attempt,
    };
    const stage = disclosure.stage(move.state);
    const isStep = disclosure.isStep(move.state);
    const lifecycle = describeRunState(move.state).lifecycle;
    const historical = lifecycle === "Historical" || (readOnly && lifecycle === "Active" && !isStep && !stage);
    const entry = phases.get(move.state) ?? {
      state: move.state,
      label: stage && redact(stage.label),
      group: stage?.group ?? null,
      step: !readOnly && isStep && !stage?.scope,
      kind: historical ? "historical" : PHASE_KIND[phase],
      stays: [],
      workers: workers.get(move.state) ?? [],
    };
    entry.stays.push(stay);
    phases.set(move.state, entry);
  });
  // The blueprint decides the order, not the code: phases stand in the order the run first entered them, and a state outside the pipeline (STOPPED) goes last.
  const first = new Map<string, number>();
  states.forEach((move, i) => first.has(move.state) || first.set(move.state, i));
  const order = (state: string) => (state === "STOPPED" ? Infinity : (first.get(state) ?? Infinity));
  return [...phases.values()].sort((a, b) => order(a.state) - order(b.state));
}

/** The repository on the GitHub the ticket lives on; null for a ticket with no such page, like a question's `urn:` URL. */
function repoUrlOf(ticket: { url: string; repo: string }): string | null {
  const url = URL.parse(ticket.url);
  return url?.protocol === "https:" || url?.protocol === "http:" ? `${url.origin}/${ticket.repo}` : null;
}

/**
 * The workspace lane's markers: the run branch's pushes, and the PR's opening, from the events the
 * step handlers record (push-broker.ts). The PR marker links the run's PR. A run from before
 * those events were recorded has none for its PR: its marker stands where the run first entered OPEN_PR.
 */
function workspaceEvents(
  events: Array<EventRow>,
  states: Array<RunState>,
  repoUrl: string | null,
  pr: RunSummary["pr"],
  redact: (text: string) => string,
): Array<WorkspaceEvent> {
  const markers: Array<WorkspaceEvent> = [];
  for (const e of events) {
    const push = pushOf(e);
    if (push && repoUrl)
      markers.push({
        kind: "push",
        at: e.created_at.toISOString(),
        branch: redact(push.branch),
        sha: push.sha,
        url: `${repoUrl}/commit/${push.sha}`,
      });
  }
  const prOpened = pullRequestOpenedAt(events, states, pr);
  if (pr && prOpened)
    markers.push({ kind: "pull_request", at: prOpened.toISOString(), number: pr.number, url: pr.url });
  return markers.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** When the run's PR opened: its recorded event, or where a run from before those events first entered OPEN_PR. */
function pullRequestOpenedAt(events: Array<EventRow>, states: Array<RunState>, pr: RunSummary["pr"]): Date | null {
  if (!pr) return null;
  return (
    events.find((e) => pullRequestOf(e)?.number === pr.number)?.created_at ??
    states.find((s) => s.state === "OPEN_PR")?.at ??
    null
  );
}

function gateMilestones(step: Step, redact: (text: string) => string): Array<RunMilestone> {
  if (step.status !== "succeeded" || step.finished_at === null) return [];
  const parsed = gateVerdicts.safeParse(step.outcome?.gate_verdicts ?? step.outcome?.implement?.gate_verdicts);
  if (!parsed.success) return [];
  const at = step.finished_at.toISOString();
  return parsed.data.map(({ name, opened, reason }) => ({
    kind: "gate_verdict",
    at,
    stage: step.state,
    name: redact(name),
    opened,
    reason: redact(reason),
  }));
}

const undeliveredComment = z.object({ output: z.string(), reason: z.string() });

/** A comment the Code host refused for good, recorded by the Stage's Step. */
function undeliveredCommentMilestones(step: Step, redact: (text: string) => string): Array<RunMilestone> {
  const parsed = undeliveredComment.safeParse(step.comment_undelivered);
  if (step.finished_at === null || !parsed.success) return [];
  return [
    {
      kind: "comment_undelivered",
      at: step.finished_at.toISOString(),
      stage: step.state,
      output: redact(parsed.data.output),
      reason: redact(parsed.data.reason),
    },
  ];
}

/** A run's milestones from its moves, completed Steps and PR record, in recorded order. */
export function runMilestones(
  run: Run,
  states: Array<RunState>,
  events: Array<EventRow>,
  redact: (text: string) => string,
  steps: Array<Step> = [],
): Array<RunMilestone> {
  const milestones: Array<RunMilestone> = [];
  let from: string | null = null;
  for (const move of states) {
    milestones.push({
      kind: "state",
      at: move.at.toISOString(),
      from,
      to: move.state,
      reason: move.reason && redact(move.reason),
    });
    from = move.state;
  }
  const { pr } = summary(run, redact);
  const opened = pullRequestOpenedAt(events, states, pr);
  if (pr && opened) {
    const milestone: RunMilestone = { kind: "pull_request", at: opened.toISOString(), number: pr.number, url: pr.url };
    // State moves keep their recorded order: a clock that stepped back must not reorder them. The PR
    // follows the move into OPEN_PR; a run without one places it by time.
    const into = states.findLastIndex((s) => s.state === "OPEN_PR");
    const index = into >= 0 ? into + 1 : states.findIndex((s) => s.at > opened);
    milestones.splice(index < 0 ? milestones.length : index, 0, milestone);
  }
  const verdictsBySequence = new Map<number, Array<RunMilestone>>();
  const discardedBySequence = new Map<number, Array<RunMilestone>>();
  for (const step of steps) {
    const found = [...gateMilestones(step, redact), ...undeliveredCommentMilestones(step, redact)];
    if (found.length > 0)
      verdictsBySequence.set(step.state_seq, [...(verdictsBySequence.get(step.state_seq) ?? []), ...found]);
    if (step.follow_up_id && step.outcome?.repo_changes_discarded === true && step.finished_at) {
      const milestones = discardedBySequence.get(step.state_seq) ?? [];
      discardedBySequence.set(step.state_seq, [
        ...milestones,
        { kind: "follow_up_discarded", at: step.finished_at.toISOString(), reason: null },
      ]);
    }
  }
  // The initial RECEIVED move is sequence 1. PR milestones do not advance it.
  let sequence = 0;
  return milestones.flatMap((milestone) =>
    milestone.kind === "state"
      ? [milestone, ...(verdictsBySequence.get(++sequence) ?? []), ...(discardedBySequence.get(sequence) ?? [])]
      : [milestone],
  );
}

function gatePrompt(asked: Step | undefined, redact: (text: string) => string): RunThreadPrompt {
  const outcome = asked?.outcome;
  const parts = [redact(requestText(outcome))];
  if (typeof outcome?.reask_reason === "string") parts.push(redact(outcome.reask_reason));
  if (outcome?.pending_result) {
    const outputs = redactJson(readStageOutputs(outcome.pending_result), redact);
    parts.push(`Stage outputs\n${JSON.stringify(outputs, null, 2)}`);
  }
  return {
    kind: "gate",
    stage: asked?.state ?? "",
    label: redact(outcome?.gate ?? "Gate"),
    text: parts.join("\n\n"),
  };
}

/** Render the current Gate, Question or escalation from the recorded run. */
export function runPrompt(
  run: Run,
  states: Array<RunState>,
  steps: Array<Step>,
  redact: (text: string) => string,
): RunThreadPrompt | null {
  switch (run.state) {
    case "AWAIT_GATE":
      return gatePrompt(askingStep(steps, run.state), redact);
    case "AWAIT_ANSWER": {
      // The Worker's Question is its step's result: what it asks, and the options it offers.
      const asked = askingStep(steps, run.state);
      const { prompt, choices } = questionOf(asked?.outcome);
      return { kind: "question", stage: asked?.state ?? "", prompt: redact(prompt), choices: choices.map(redact) };
    }
    case "ESCALATED": {
      const reason = states.findLast((s) => s.state === "ESCALATED")?.reason;
      return { kind: "escalation", reason: reason ? redact(reason) : "" };
    }
    default:
      return null;
  }
}

export interface StoredFile {
  path: string;
  size: number;
  mtimeMs: number;
}

/**
 * The transcript and stderr files a step recorded in `steps.transcripts`, as they are on disk: only
 * a path that stays inside the run's own transcripts directory once symlinks are resolved. The
 * request names the try, never a path.
 */
export async function recordedFiles(
  dataDir: string,
  runId: string,
  step: Step,
): Promise<{ transcript?: StoredFile; stderr?: StoredFile }> {
  const exists = (e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  };
  const dir = await realpath(resolve(dataDir, "runs", runId, "transcripts")).catch(exists);
  if (!dir) return {};
  const out: { transcript?: StoredFile; stderr?: StoredFile } = {};
  for (const recorded of step.transcripts ?? []) {
    const path = await realpath(resolve(recorded)).catch(exists);
    if (!path) continue;
    if (!path.startsWith(dir + sep)) {
      log.warning(`dashboard: step ${step.id} records a transcript outside its run's directory; not served`);
      continue;
    }
    const kind = path.endsWith(".stderr.txt") ? "stderr" : path.endsWith(".jsonl") ? "transcript" : null;
    if (!kind) continue;
    const st = await stat(path);
    out[kind] = { path, size: st.size, mtimeMs: st.mtimeMs };
  }
  return out;
}

export const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** A transcript's tool calls by file and version: a stored transcript does not change, so each is read once. */
const toolCallsCache = new Map<string, { key: string; value: TryToolCalls }>();
const TOOL_CALLS_CACHE_SIZE = 1000;

async function storedToolCalls(
  file: StoredFile | undefined,
  provider: Harness,
  limit: number,
): Promise<TryToolCalls | null> {
  if (!file || file.size > limit) return null;
  const key = `${provider} ${file.mtimeMs} ${file.size}`;
  const cached = toolCallsCache.get(file.path);
  if (cached?.key === key) return cached.value;
  const value = transcriptToolCalls(readTranscript(provider, await readFile(file.path, "utf8")));
  toolCallsCache.delete(file.path);
  toolCallsCache.set(file.path, { key, value });
  if (toolCallsCache.size > TOOL_CALLS_CACHE_SIZE) toolCallsCache.delete(toolCallsCache.keys().next().value!);
  return value;
}

function runAttachment(a: StakeAttachment, redact: (text: string) => string): RunStakeAttachment {
  return {
    stake: a.stake,
    kind: a.kind,
    rule: redact(a.rule),
    check: redactStakeCheck(a.stake_check, redact),
    attachedAt: a.attached_at.toISOString(),
    grade: a.grade,
    violationCount: a.violation_count,
    citedLines: (a.cited_lines ?? []).map((c) => ({ path: redact(c.path), line: c.line })),
    reason: a.reason === null ? null : redact(a.reason),
  };
}

/** Recorded reasons, outcomes and errors can hold agent text: they are redacted like everything else the factory shows. */
function detail(
  run: Run,
  states: Array<RunState>,
  steps: Array<Step>,
  events: Array<EventRow>,
  attachments: Array<StakeAttachment>,
  disclosure: Disclosure,
): RunDetail {
  const { redact } = disclosure;
  const ticket = ticketOf(run);
  const repoUrl = repoUrlOf(ticket);
  const last = states.at(-1);
  const base = summary(run, redact);
  const readOnly = run.definition_format === null;
  return {
    ...base,
    ...(readOnly ? { readOnly } : {}),
    repo: ticket.repo,
    branch: run.branch && repoUrl ? { name: redact(run.branch), url: `${repoUrl}/tree/${redact(run.branch)}` } : null,
    end:
      isTerminalState(run.state) && last?.state === run.state
        ? { state: last.state, at: last.at.toISOString(), reason: last.reason && redact(last.reason) }
        : null,
    resumeState: run.resume_state ?? null,
    stop:
      run.state === "STOPPED" && last?.state === "STOPPED"
        ? { at: last.at.toISOString(), reason: last.reason && redact(last.reason) }
        : null,
    phases: timelinePhases(states, steps, base.endedAt, disclosure, readOnly),
    workspace: workspaceEvents(events, states, repoUrl, base.pr, redact),
    attachments: attachments.map((a) => runAttachment(a, redact)),
  };
}

export interface RunListQuery {
  factory?: string;
  state?: RunStateClass;
  cursor?: RunCursor;
  limit?: number;
  updatedSince?: string;
  refreshUntil?: RunCursor;
}

export interface RunListResponse extends RunList {
  syncedAt?: string;
}

/**
 * The dashboard's Runs list and run details.
 */
export interface RunViews {
  /** One page of runs, newest first. */
  runs(query?: RunListQuery): Promise<RunListResponse>;
  /** One run with its timeline; null when there is no such run. */
  run(id: string): Promise<RunDetail | null>;
}

/** One loaded factory as the views need it. */
export interface RunViewFactory {
  /** `name` in factory.yaml: the `factory` its runs carry. */
  name: string;
  /** The definition's redaction policy: its runs' recorded text passes through it before it leaves the factory. */
  redactor: { text(text: string): string };
  /** A Worker sub-lane is named after the Worker that has the step's role. */
  definition: Pick<Config, "workerForRole"> & Partial<Pick<Config, "blueprint">>;
}

/** What the views need of the dashboard's settings. */
export interface RunViewSettings {
  /** Every factory the process runs. */
  factories: ReadonlyArray<RunViewFactory>;
  /** The run data root (FACTORY_DATA_DIR): a try's transcripts live in <dataDir>/runs/<run>/transcripts. */
  dataDir: string;
  /** The largest transcript or stderr file read (TRANSCRIPT_LIMIT_BYTES unless a test sets it). */
  transcriptLimitBytes?: number;
}

/** Text that belongs to no one factory (or to one this process no longer loads): every loaded policy redacts it. */
export function redactAll(settings: Pick<RunViewSettings, "factories">): (text: string) => string {
  return (text) => settings.factories.reduce((t, f) => f.redactor.text(t), text);
}

/**
 * How a run's stored text is shown: redacted through its own factory's policy, with each step's role
 * named after its definition's Worker. A run of a factory this process no longer loads goes through
 * every policy, and its roles keep their names.
 */
export function disclosureOf(
  settings: Pick<RunViewSettings, "factories">,
): (factory: string) => Omit<Disclosure, "toolCalls"> {
  const unknown = {
    redact: redactAll(settings),
    workerName: (role: string) => role,
    isStep: looksLikeStepState,
    stage: () => null,
  };
  return (name) => {
    // Read live: a factory that starts while the process runs joins settings.factories.
    const factory = settings.factories.find((f) => f.name === name);
    if (!factory) return unknown;
    return {
      redact: (text) => factory.redactor.text(text),
      isStep: (state) =>
        factory.definition.blueprint
          ? isStepState({ blueprint: factory.definition.blueprint }, state)
          : looksLikeStepState(state),
      stage: (state) => {
        const blueprint = factory.definition.blueprint;
        const stage = blueprint?.stages.get(state);
        if (!stage) return null;
        const group =
          blueprint && stage.parent !== null
            ? (blueprint.stages.get(stage.parent)?.label ?? stage.parent)
            : stage.parent;
        return { label: stage.label, group, scope: stage.scopeStart !== undefined };
      },
      workerName: (role, state) => {
        const bp = factory.definition.blueprint;
        if (bp && isTransitionRole(role)) {
          return scopeWorker(bp, scopeForStep(bp, state, role)) ?? role;
        }
        try {
          return factory.definition.workerForRole(role)?.name ?? role;
        } catch {
          // The definition has no one Worker for the role (any more): the step's own record names it.
          return role;
        }
      },
    };
  };
}

/** The runs of every factory, each shown as its own factory's definition says. */
export function runViews(
  settings: RunViewSettings,
  db: Pick<Db, "listRunPage" | "getRun" | "states" | "stepsForRun" | "eventsForRun" | "attachmentsForRun">,
): RunViews {
  const limit = settings.transcriptLimitBytes ?? TRANSCRIPT_LIMIT_BYTES;
  const disclosure = disclosureOf(settings);
  return {
    runs: async (query = {}) => {
      const page = await db.listRunPage({
        factory: query.factory,
        stateFilter: query.state ? stateClassFilter(query.state) : undefined,
        cursor: query.cursor,
        limit: query.limit ?? DEFAULT_RUNS_PAGE_LIMIT,
        updatedSince: query.updatedSince,
        refreshUntil: query.refreshUntil,
      });
      return {
        runs: page.runs.map((run) => summary(run, disclosure(run.factory).redact)),
        nextCursor: page.nextCursor ? encodeRunCursor(page.nextCursor) : null,
        hasAnyRuns: page.hasAnyRuns,
        ...(page.updatedRuns !== undefined
          ? { updatedRuns: page.updatedRuns.map((run) => summary(run, disclosure(run.factory).redact)) }
          : {}),
        syncedAt: page.syncedAt,
      };
    },
    async run(id) {
      const run = await db.getRun(id);
      if (!run) return null;
      const steps = await db.stepsForRun(run.id);
      const calls = new Map(
        await Promise.all(
          steps.map(
            async (step) =>
              [
                step.id,
                await storedToolCalls(
                  (await recordedFiles(settings.dataDir, run.id, step)).transcript,
                  step.provider,
                  limit,
                ),
              ] as const,
          ),
        ),
      );
      const toolCalls = (stepId: string) => calls.get(stepId) ?? null;
      return detail(
        run,
        await db.states(run.id),
        steps,
        await db.eventsForRun(run.id),
        await db.attachmentsForRun(run.id),
        { ...disclosure(run.factory), toolCalls },
      );
    },
  };
}
