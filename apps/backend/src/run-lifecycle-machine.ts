/**
 * Proof of concept for the run lifecycle's decision surface using XState v6 beta.
 *
 * This module is deliberately detached from Engine and Db. It models the mutually exclusive lifecycle
 * classes and their operator events, while the existing engine remains the production implementation.
 */
import { initialTransition, setup, transition } from "xstate";
import { types } from "xstate";
import type { EventFromLogic, SnapshotFrom } from "xstate";

export type RunLifecycleContext = {
  /** The exact persisted run state, including a blueprint Stage name. */
  runState: string;
  /** The state Continue should re-enter, when the run is resumable. */
  resumeState: string | null;
  /** The Stage to resume after a human wait. */
  waitStage: string | null;
};

const resumableState = (context: RunLifecycleContext): string | undefined => context.resumeState ?? undefined;

const lifecycleSetup = setup({
  schemas: {
    context: types<RunLifecycleContext>(),
    events: {
      START: types<{ state: string }>(),
      WAIT: types<{ state: "AWAIT_ANSWER" | "AWAIT_GATE"; stage: string }>(),
      ANSWER: types<{ reply: string }>(),
      STOP: types<Record<string, never>>(),
      CONTINUE: types<Record<string, never>>(),
      ESCALATE: types<{ reason: string }>(),
      COMPLETE: types<Record<string, never>>(),
      REJECT: types<Record<string, never>>(),
      CANCEL: types<Record<string, never>>(),
    },
  },
});

/**
 * A small, pure statechart for the lifecycle rules that are currently spread across Engine and RunActions.
 * Dynamic blueprint Stage names stay in context. The chart owns lifecycle category changes and event legality.
 */
export const runLifecycleMachine = lifecycleSetup.createMachine({
  id: "runLifecycle",
  initial: "queued",
  context: {
    runState: "RECEIVED",
    resumeState: null,
    waitStage: null,
  },
  states: {
    queued: {
      on: {
        START: ({ event }) => ({
          target: "active",
          context: { runState: event.state, resumeState: null, waitStage: null },
        }),
        STOP: ({ context }) => ({ target: "stopped", context: { ...context, resumeState: context.runState } }),
        CANCEL: { target: "done", context: { runState: "CANCELLED", resumeState: null, waitStage: null } },
      },
    },
    active: {
      on: {
        WAIT: ({ event, context }) => ({
          target: "waiting",
          context: { ...context, runState: event.state, waitStage: event.stage },
        }),
        STOP: ({ context }) => ({ target: "stopped", context: { ...context, resumeState: context.runState } }),
        ESCALATE: ({ context }) => ({ target: "escalated", context: { ...context, resumeState: context.runState } }),
        COMPLETE: { target: "done", context: { runState: "DONE", resumeState: null, waitStage: null } },
        REJECT: { target: "done", context: { runState: "REJECTED", resumeState: null, waitStage: null } },
        CANCEL: { target: "done", context: { runState: "CANCELLED", resumeState: null, waitStage: null } },
      },
    },
    waiting: {
      on: {
        ANSWER: ({ context }) =>
          context.waitStage
            ? { target: "active", context: { ...context, runState: context.waitStage, waitStage: null } }
            : undefined,
        STOP: ({ context }) => ({ target: "stopped", context: { ...context, resumeState: context.runState } }),
        ESCALATE: ({ context }) => ({ target: "escalated", context: { ...context, resumeState: null } }),
        CANCEL: { target: "done", context: { runState: "CANCELLED", resumeState: null, waitStage: null } },
      },
    },
    stopped: {
      on: {
        CONTINUE: ({ context }) => {
          const state = resumableState(context);
          if (!state) return undefined;
          return {
            target:
              state === "RECEIVED"
                ? "queued"
                : state === "AWAIT_ANSWER" || state === "AWAIT_GATE"
                  ? "waiting"
                  : "active",
            context: { ...context, runState: state, resumeState: null },
          };
        },
        CANCEL: { target: "done", context: { runState: "CANCELLED", resumeState: null, waitStage: null } },
      },
    },
    escalated: {
      on: {
        CONTINUE: ({ context }) => {
          const state = resumableState(context);
          if (!state) return undefined;
          return {
            target:
              state === "RECEIVED"
                ? "queued"
                : state === "AWAIT_ANSWER" || state === "AWAIT_GATE"
                  ? "waiting"
                  : "active",
            context: { ...context, runState: state, resumeState: null },
          };
        },
        CANCEL: { target: "done", context: { runState: "CANCELLED", resumeState: null, waitStage: null } },
      },
    },
    done: { type: "final" },
  },
});

export type RunLifecycleSnapshot = SnapshotFrom<typeof runLifecycleMachine>;
export type RunLifecycleEvent = EventFromLogic<typeof runLifecycleMachine>;

/** Calculate the initial lifecycle without starting an actor or executing effects. */
export const initialRunLifecycle = (): RunLifecycleSnapshot => initialTransition(runLifecycleMachine)[0];

/** Calculate one lifecycle move without a database, clock, sandbox or side effect. */
export const transitionRunLifecycle = (
  snapshot: RunLifecycleSnapshot,
  event: RunLifecycleEvent,
): RunLifecycleSnapshot => transition(runLifecycleMachine, snapshot, event)[0];
