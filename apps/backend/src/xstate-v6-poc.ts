/**
 * XState v6 beta proof of concept for the operator lifecycle.
 *
 * This is intentionally isolated from Engine. The database remains the source of truth in production.
 * The machine demonstrates the part of the lifecycle that is currently spread across Engine and run-state helpers.
 */
import { createFSM } from "xstate/fsm";

export type LifecycleContext = {
  runState: string;
  resumeState: string | null;
  stateSeq: number;
};

type LifecycleEvent =
  | { type: "stop"; stateSeq: number }
  | { type: "continue"; stateSeq: number }
  | { type: "answer"; stateSeq: number }
  | { type: "reply"; stateSeq: number }
  | { type: "cancel"; stateSeq: number };

const acceptedSequence = (context: LifecycleContext, event: { stateSeq: number }): boolean =>
  context.stateSeq === event.stateSeq;

export const operatorLifecycleMachine = createFSM<LifecycleContext, LifecycleEvent>({
  id: "operator-lifecycle-poc",
  initial: "queued",
  context: { runState: "RECEIVED", resumeState: null, stateSeq: 0 },
  states: {
    queued: {
      on: {
        stop: ({ context, event }) =>
          acceptedSequence(context, event)
            ? {
                target: "stopped" as const,
                context: { runState: "STOPPED", resumeState: context.runState, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
        cancel: ({ context, event }) =>
          acceptedSequence(context, event)
            ? {
                target: "cancelled" as const,
                context: { runState: "CANCELLED", resumeState: null, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
      },
    },
    active: {
      on: {
        stop: ({ context, event }) =>
          acceptedSequence(context, event)
            ? {
                target: "stopped" as const,
                context: { runState: "STOPPED", resumeState: context.runState, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
        cancel: ({ context, event }) =>
          acceptedSequence(context, event)
            ? {
                target: "cancelled" as const,
                context: { runState: "CANCELLED", resumeState: null, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
      },
    },
    waitingForAnswer: {
      on: {
        answer: ({ context, event }) =>
          acceptedSequence(context, event) && context.resumeState !== null
            ? {
                target: "active" as const,
                context: { runState: context.resumeState, resumeState: null, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
        stop: ({ context, event }) =>
          acceptedSequence(context, event)
            ? {
                target: "stopped" as const,
                context: { runState: "STOPPED", resumeState: context.runState, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
        cancel: ({ context, event }) =>
          acceptedSequence(context, event)
            ? {
                target: "cancelled" as const,
                context: { runState: "CANCELLED", resumeState: null, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
      },
    },
    waitingForGate: {
      on: {
        reply: ({ context, event }) =>
          acceptedSequence(context, event) && context.resumeState !== null
            ? {
                target: "active" as const,
                context: { runState: context.resumeState, resumeState: null, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
        stop: ({ context, event }) =>
          acceptedSequence(context, event)
            ? {
                target: "stopped" as const,
                context: { runState: "STOPPED", resumeState: context.runState, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
        cancel: ({ context, event }) =>
          acceptedSequence(context, event)
            ? {
                target: "cancelled" as const,
                context: { runState: "CANCELLED", resumeState: null, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
      },
    },
    stopped: {
      on: {
        continue: ({ context, event }) =>
          acceptedSequence(context, event) && context.resumeState !== null
            ? {
                target: "active" as const,
                context: { runState: context.resumeState, resumeState: null, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
        cancel: ({ context, event }) =>
          acceptedSequence(context, event)
            ? {
                target: "cancelled" as const,
                context: { runState: "CANCELLED", resumeState: null, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
      },
    },
    escalated: {
      on: {
        continue: ({ context, event }) =>
          acceptedSequence(context, event) && context.resumeState !== null
            ? {
                target: "active" as const,
                context: { runState: context.resumeState, resumeState: null, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
        cancel: ({ context, event }) =>
          acceptedSequence(context, event)
            ? {
                target: "cancelled" as const,
                context: { runState: "CANCELLED", resumeState: null, stateSeq: context.stateSeq + 1 },
              }
            : undefined,
      },
    },
    cancelled: {},
  },
});

export type OperatorLifecycleSnapshot = ReturnType<typeof operatorLifecycleMachine.getInitialSnapshot>;
