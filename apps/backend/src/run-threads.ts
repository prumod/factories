/**
 * Run Threads: the one conversation (0..1) bound to a run of a factory. The store holds only the
 * binding; a thread's milestones are derived from the run's records each time it is read.
 */
import { randomUUID } from "node:crypto";

import type { RunThreadDetail, RunThreadLookup, RunThreadSummary } from "@factory/api";

import type { Db, RunThread } from "./db.js";
import { disclosureOf, runMilestones, runPrompt, summary, type RunViewSettings } from "./run-views.js";

export interface RunThreads {
  /** The factory's threads, newest first. */
  list(factory: string): Promise<RunThreadSummary[]>;
  /** One thread of the factory with its run's milestones; null when the factory has no such thread. */
  read(factory: string, threadId: string): Promise<RunThreadDetail | null>;
  /** Whether the run has a thread; null when the factory has no such run. */
  ofRun(factory: string, runId: string): Promise<RunThreadLookup | null>;
  /** The run's thread, created when it has none; null when the factory has no such run. */
  getOrCreate(factory: string, runId: string): Promise<RunThreadSummary | null>;
}

function threadSummary(thread: RunThread, redact: (text: string) => string): RunThreadSummary {
  const run = summary(thread.run);
  return {
    id: thread.id,
    factory: thread.run.factory,
    runId: thread.run.id,
    createdAt: thread.created_at.toISOString(),
    run: {
      ...run,
      issue: { ...run.issue, title: redact(run.issue.title), url: redact(run.issue.url) },
      pr: run.pr && { ...run.pr, url: redact(run.pr.url) },
    },
  };
}

export function runThreads(settings: Pick<RunViewSettings, "factories">, db: Pick<Db, "getRun" | "runThreads" | "runThread" | "runThreadOfRun" | "getOrCreateRunThread" | "states" | "stepsForRun" | "effectsForRun">): RunThreads {
  const disclosure = disclosureOf(settings);
  const view = (thread: RunThread) => threadSummary(thread, disclosure(thread.run.factory).redact);
  return {
    list: async (factory) => (await db.runThreads(factory)).map(view),
    async read(factory, threadId) {
      const thread = await db.runThread(factory, threadId);
      if (!thread) return null;
      const [states, steps, effects] = await Promise.all([db.states(thread.run.id), db.stepsForRun(thread.run.id), db.effectsForRun(thread.run.id)]);
      const { redact } = disclosure(factory);
      return { ...view(thread), milestones: runMilestones(thread.run, states, effects, redact), prompt: runPrompt(thread.run, states, steps, redact) };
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
