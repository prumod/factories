/**
 * Run Threads: the one conversation (0..1) bound to a run of a factory. The store holds only the
 * binding; a thread's milestones are derived from the run's records each time it is read.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import type { ForemanFollowUp, ForemanMessage, RunThreadDetail, RunThreadLookup, RunThreadSummary } from "@factory/api";

import { gateView, isTransitionRole, scopeForStep } from "./blueprint.js";
import type { Config } from "./config.js";
import { MAX_FOLLOW_UP_ATTEMPTS } from "./db.js";
import type { Db, FollowUpTurn, RunThread, Step } from "./db.js";
import { disclosureOf, recordedFiles, runMilestones, runPrompt, summary, TRANSCRIPT_LIMIT_BYTES } from "./run-views.js";
import type { RunViews, RunViewSettings } from "./run-views.js";
import { readTranscript } from "./transcript.js";

export interface RunThreads {
  /** The factory's threads, newest first. */
  list(factory: string): Promise<Array<RunThreadSummary>>;
  /** One thread of the factory with its run's milestones; null when the factory has no such thread. */
  read(factory: string, threadId: string): Promise<RunThreadDetail | null>;
  /** Whether the run has a thread; null when the factory has no such run. */
  ofRun(factory: string, runId: string): Promise<RunThreadLookup | null>;
  /** The run's thread, created when it has none; null when the factory has no such run. */
  getOrCreate(factory: string, runId: string): Promise<RunThreadSummary | null>;
}

/** What a chat turn in a Run Thread is limited to: the run's views, and the prompt that says so. */
export interface RunThreadScope {
  views: RunViews;
  prompt: string;
}

/** The scope of a chat thread; null for a conversation that is no Run Thread. */
export type RunThreadScopes = (threadId: string) => Promise<RunThreadScope | null>;

/** `views` that see only the run `runId`. */
export function viewsOfRun(views: RunViews, runId: string): RunViews {
  return {
    runs: async () => (await views.runs()).filter((r) => r.id === runId),
    run: async (id) => (id === runId ? views.run(id) : null),
    transcriptEnd: async (id, tryId) => (id === runId ? views.transcriptEnd(id, tryId) : null),
  };
}

/** Reads a thread's scope from the database on each turn: the client's word is not part of it. */
export function runThreadScopes(
  cfgs: ReadonlyArray<Config>,
  views: RunViews,
  db: Pick<Db, "runThreadById">,
): RunThreadScopes {
  return async (threadId) => {
    const thread = await db.runThreadById(threadId);
    if (!thread) return null;
    const cfg = cfgs.find((c) => c.name === thread.run.factory);
    if (!cfg)
      throw new Error(`run thread ${threadId} belongs to the factory ${thread.run.factory}, which is not loaded`);
    return { views: viewsOfRun(views, thread.run.id), prompt: cfg.emit("run-thread-prompt", thread.run, {}) };
  };
}

function threadSummary(thread: RunThread, redact: (text: string) => string): RunThreadSummary {
  return {
    id: thread.id,
    factory: thread.run.factory,
    runId: thread.run.id,
    createdAt: thread.created_at.toISOString(),
    run: summary(thread.run, redact),
  };
}

function followUpView(turn: FollowUpTurn, stateSeq: number, redact: (text: string) => string): ForemanFollowUp {
  const result = turn.step?.status === "succeeded" ? turn.step.outcome : null;
  const action = result?.action;
  const failed = turn.failure_count >= MAX_FOLLOW_UP_ATTEMPTS;
  const finishedAt = result || failed ? turn.step?.finished_at : null;
  return {
    id: turn.id,
    at: turn.created_at.toISOString(),
    author: turn.author,
    text: redact(turn.text),
    reply: result ? redact(result.reply) : null,
    answeredAt: finishedAt ? new Date(finishedAt).toISOString() : null,
    failed,
    action: action
      ? { ...action, decision: turn.decision ?? (turn.step?.state_seq === stateSeq ? null : "expired") }
      : null,
  };
}

async function readForemanMessages(
  settings: RunViewSettings,
  step: Step,
  redact: (text: string) => string,
): Promise<Array<ForemanMessage>> {
  const { transcript } = await recordedFiles(settings.dataDir, step.run_id, step);
  if (!transcript || transcript.size > (settings.transcriptLimitBytes ?? TRANSCRIPT_LIMIT_BYTES)) return [];
  const { events } = readTranscript(step.provider, await readFile(transcript.path, "utf8"));
  const at = (step.finished_at ?? step.started_at ?? step.created_at).toISOString();
  return events.flatMap((event) =>
    event.kind === "message" && event.parentId === null && event.text.trim()
      ? [{ id: `${step.id}-${event.line}-${event.id}`, at, text: redact(event.text) }]
      : [],
  );
}

async function foremanMessages(
  settings: RunViewSettings,
  definition: NonNullable<RunViewSettings["factories"][number]["definition"]["blueprint"]>,
  steps: Array<Step>,
  redact: (text: string) => string,
): Promise<Array<ForemanMessage>> {
  const messages = await Promise.all(
    steps.flatMap((step) => {
      if (step.follow_up_id || scopeForStep(definition, step.state, step.role) !== null) return [];
      const foreman = isTransitionRole(step.role) || definition.stages.get(step.state)?.worker === definition.worker;
      return foreman ? [readForemanMessages(settings, step, redact)] : [];
    }),
  );
  return messages.flat();
}

export function runThreads(
  settings: RunViewSettings,
  db: Pick<
    Db,
    | "getRun"
    | "runThreads"
    | "runThread"
    | "runThreadOfRun"
    | "getOrCreateRunThread"
    | "states"
    | "stepsForRun"
    | "eventsForRun"
    | "followUps"
  >,
): RunThreads {
  const disclosure = disclosureOf(settings);
  const view = (thread: RunThread) => threadSummary(thread, disclosure(thread.run.factory).redact);
  return {
    list: async (factory) => (await db.runThreads(factory)).map(view),
    async read(factory, threadId) {
      const thread = await db.runThread(factory, threadId);
      if (!thread) return null;
      const [states, steps, events] = await Promise.all([
        db.states(thread.run.id),
        db.stepsForRun(thread.run.id),
        db.eventsForRun(thread.run.id),
      ]);
      const { redact } = disclosure(factory);
      const definition = settings.factories.find((f) => f.name === factory)?.definition;
      const gateOf = (stage: string) => (definition ? gateView(definition, stage) : null);
      const blueprint = definition?.blueprint;
      const conversation =
        blueprint?.format === "0.1"
          ? await Promise.all([foremanMessages(settings, blueprint, steps, redact), db.followUps(thread.run.id)]).then(
              ([messages, followUps]) => ({
                messages,
                followUps: followUps.map((turn) => followUpView(turn, thread.run.state_seq, redact)),
              }),
            )
          : undefined;
      return {
        ...view(thread),
        ...(conversation ? { conversation } : {}),
        milestones: runMilestones(thread.run, states, events, redact, steps),
        prompt: runPrompt(thread.run, states, steps, redact, gateOf),
      };
    },
    async ofRun(factory, runId) {
      const run = await db.getRun(runId);
      if (run?.factory !== factory) return null;
      const thread = await db.runThreadOfRun(factory, runId);
      return { thread: thread && view(thread) };
    },
    async getOrCreate(factory, runId) {
      const thread = await db.getOrCreateRunThread(factory, runId, randomUUID());
      return thread && view(thread);
    },
  };
}
