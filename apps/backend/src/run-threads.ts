/**
 * Run Threads: the one conversation (0..1) bound to a run of a factory. The store holds only the
 * binding; a thread's milestones are derived from the run's records each time it is read.
 */
import { randomUUID } from "node:crypto";

import type { RunThreadDetail, RunThreadLookup, RunThreadSummary } from "@factory/api";

import { gateView } from "./blueprint.js";
import type { Config } from "./config.js";
import type { Db, RunThread } from "./db.js";
import { disclosureOf, runMilestones, runPrompt, summary } from "./run-views.js";
import type { RunViews, RunViewSettings } from "./run-views.js";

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

export function runThreads(
  settings: Pick<RunViewSettings, "factories">,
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
      return {
        ...view(thread),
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
