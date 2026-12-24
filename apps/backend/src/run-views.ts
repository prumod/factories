import { z } from "zod";
import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

import type {
  WorkerLane,
  WorkerTry,
  PhaseKind,
  RunDetail,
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
import { describeRunState, isTerminalState, looksLikeStepState } from "@factory/api/run-states";

import { isTransitionRole, scopeForStep, scopeWorker } from "./blueprint.js";
import type { Config, Harness } from "./config.js";
import type { Db, Run, RunState, StakeAttachment, Step } from "./db.js";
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

export const TRANSCRIPT_LIMIT_BYTES = 16 * 1024 * 1024;

export function stateClass(run: Pick<Run, "state">): RunStateClass {
  if (run.state === "STOPPED") return "stopped";
  if (run.state === "CANCELLED") return "cancelled";
  if (run.state === "REJECTED") return "rejected";
  if (run.state === "ESCALATED") return "escalated";
  if (run.state === "DONE") return "succeeded";
  const phase = runPhase(run);
  return phase === "waiting" ? "waiting" : "running";
}

export const ticketOf = (run: Pick<Run, "ticket">) =>
  run.ticket as { repo: string; number: number; title: string; url: string };

export function summary(run: Run, redact: (text: string) => string): RunSummary {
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

const PHASE_KIND: Record<Exclude<RunPhase, "done">, PhaseKind> = { queued: "queued", active: "work", waiting: "wait" };

interface Disclosure {
  redact: (text: string) => string;
  workerName: (role: string, state: string) => string;
  isStep: (state: string) => boolean;
  stage: (state: string) => { label: string; group: string | null; scope: boolean } | null;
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
  const first = new Map<string, number>();
  states.forEach((move, i) => first.has(move.state) || first.set(move.state, i));
  const order = (state: string) => (state === "STOPPED" ? Infinity : (first.get(state) ?? Infinity));
  return [...phases.values()].sort((a, b) => order(a.state) - order(b.state));
}

function repoUrlOf(ticket: { url: string; repo: string }): string | null {
  const url = URL.parse(ticket.url);
  return url?.protocol === "https:" || url?.protocol === "http:" ? `${url.origin}/${ticket.repo}` : null;
}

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

export interface RunViews {
  runs(): Promise<Array<RunSummary>>;
  run(id: string): Promise<RunDetail | null>;
}

export interface RunViewFactory {
  name: string;
  redactor: { text(text: string): string };
  definition: Pick<Config, "workerForRole"> & Partial<Pick<Config, "blueprint">>;
}

export interface RunViewSettings {
  factories: ReadonlyArray<RunViewFactory>;
  dataDir: string;
  transcriptLimitBytes?: number;
}

export function redactAll(settings: Pick<RunViewSettings, "factories">): (text: string) => string {
  return (text) => settings.factories.reduce((t, f) => f.redactor.text(t), text);
}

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
          return role;
        }
      },
    };
  };
}

export function runViews(
  settings: RunViewSettings,
  db: Pick<Db, "listRuns" | "getRun" | "states" | "stepsForRun" | "eventsForRun" | "attachmentsForRun">,
): RunViews {
  const limit = settings.transcriptLimitBytes ?? TRANSCRIPT_LIMIT_BYTES;
  const disclosure = disclosureOf(settings);
  return {
    runs: async () => (await db.listRuns()).map((run) => summary(run, disclosure(run.factory).redact)),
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
