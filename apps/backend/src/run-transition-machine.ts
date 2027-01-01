/**
 * Proof-of-concept XState v6 (6.0.0-beta.15) transition kernel for a factory run.
 *
 * Models the core lifecycle invariants currently spread across `engine.ts` and `engine-actions.ts`:
 * dynamic blueprint stage transitions, nested Scope fix-attempt credit, rework limits,
 * mid-Stage wait snapshots, delivery guardrails (`guardrails.ts`), `gradedBeforePr`,
 * `OPEN_PR` outcome routing, and operator controls (Stop, Continue, Rewind, Rerun, Cancel).
 *
 * Pure and detached from the production Engine: emits effect descriptors via `enq.emit`
 * instead of performing database, sandbox, or GitHub I/O directly.
 */
import { createActor, initialTransition, setup, transition, types } from "xstate";
import type { SnapshotFrom } from "xstate";
import { restoreActor } from "xstate/persist";

import { fixAttemptsRemain, headBindingViolations, reworkRemains } from "./guardrails.js";

export type WaitKind = "gate" | "question";
export type CoreDeliveryState = "GRADE" | "OPEN_PR";
export type ResumeTarget =
  | { kind: "queued" }
  | { kind: "stage"; stage: string }
  | { kind: "grade" }
  | { kind: "openPr" }
  | { kind: "waiting"; waitKind: WaitKind; askingStage: string };

export interface RunVerdictEvidence {
  verdict: "pass" | "fail";
  commitSha: string;
}

export interface PendingFixRequest {
  targetStage: string;
  targetIsImplement: boolean;
  targetIsScope: boolean;
  targetLineage: ReadonlyArray<string>;
  reworkStage: string | null;
  reworkLimit: number | null;
  reason: string;
}

export interface RunTransitionContext {
  baseSha: string | null;
  headSha: string | null;
  verdict: RunVerdictEvidence | null;
  hasUnaidedAttachments: boolean;
  hasUngradedUnaided: boolean;
  maxFixAttempts: number;
  fixAttempts: number;
  fixCreditScope: string | null;
  reworkCounts: Readonly<Record<string, number>>;
  activeStage: string | null;
  waitKind: WaitKind | null;
  askingStage: string | null;
  waitSnapshotId: string | null;
  resumeState: ResumeTarget | null;
  escalationReason: string | null;
  pendingFix: PendingFixRequest | null;
  lastMoveReason: string;
}

export interface RunTransitionInput {
  baseSha?: string | null;
  headSha?: string | null;
  maxFixAttempts?: number;
  hasUnaidedAttachments?: boolean;
  hasUngradedUnaided?: boolean;
}

export type RunTransitionEffect =
  | { type: "discardSnapshot"; snapshotId: string }
  | { type: "killSandbox"; reason: string }
  | { type: "openThread"; state: "AWAIT_GATE" | "AWAIT_ANSWER" | "ESCALATED" }
  | { type: "recordIncident"; stage: string; error: string };

export type RunTransitionEvent =
  | { type: "START"; stage: string; reason: string }
  | {
      type: "ENTER_STAGE";
      stage: string;
      stageIsImplement: boolean;
      stageLineage: ReadonlyArray<string>;
      headSha?: string | null;
      verdict?: RunVerdictEvidence | null;
      reason: string;
    }
  | { type: "SPEND_WAIT_SNAPSHOT" }
  | { type: "REQUEST_WAIT"; waitKind: WaitKind; snapshotId: string | null; reason: string }
  | { type: "REPLY_WAIT"; reason: string }
  | { type: "SEND_BACK"; request: PendingFixRequest }
  | { type: "DELIVER"; reason: string }
  | { type: "GRADE_PASSED"; reason: string }
  | {
      type: "OPEN_PR_OUTCOME";
      outcome:
        | { kind: "merged"; commitSha: string }
        | { kind: "prReady"; ci: string }
        | { kind: "mergeError"; reason: string }
        | { kind: "ciFailed"; implementStage: string | null; reason: string }
        | { kind: "changesRequested"; implementStage: string | null; reason: string }
        | {
            kind: "invalidated";
            remoteSha: string | null;
            verifyStage: string | null;
            implementStage: string | null;
            reason: string;
          };
    }
  | { type: "REJECT"; reason: string }
  | { type: "TIMEOUT"; reason: string }
  | { type: "STEP_FAILED"; error: string; incident: boolean }
  | { type: "STOP"; reason: string }
  | { type: "CONTINUE"; reason: string }
  | { type: "REWIND"; target: ResumeTarget; reason: string }
  | { type: "RERUN"; target: ResumeTarget; reason: string }
  | { type: "CANCEL"; reason: string };

function hasChange(context: Pick<RunTransitionContext, "baseSha" | "headSha">): boolean {
  return context.headSha !== null && context.headSha !== context.baseSha;
}

function holdsCreditForImplement(creditScope: string | null, targetLineage: ReadonlyArray<string>): boolean {
  return creditScope !== null && targetLineage.slice(1).includes(creditScope);
}

function nextCreditAfterStageMove(
  creditScope: string | null,
  stageIsImplement: boolean,
  stageLineage: ReadonlyArray<string>,
): string | null {
  if (creditScope === null) return null;
  if (stageIsImplement || !stageLineage.includes(creditScope)) return null;
  return creditScope;
}

function nextCreditForScopeFix(
  heldCredit: string | null,
  targetStage: string,
  targetIsScope: boolean,
  targetLineage: ReadonlyArray<string>,
): string | null {
  if (!targetIsScope) return null;
  if (heldCredit !== null && targetLineage.includes(heldCredit)) return heldCredit;
  return targetStage;
}

function incrementRework(
  counts: Readonly<Record<string, number>>,
  stage: string | null,
): Readonly<Record<string, number>> {
  if (stage === null) return counts;
  return { ...counts, [stage]: (counts[stage] ?? 0) + 1 };
}

function deliveryProblems(
  context: Pick<RunTransitionContext, "baseSha" | "headSha" | "verdict">,
): ReadonlyArray<string> {
  if (context.headSha === null || context.headSha === context.baseSha) {
    return ["the run reached done with no change to deliver"];
  }
  if (context.verdict?.verdict !== "pass") {
    return ["no verify-role Stage passed on the head commit"];
  }
  return headBindingViolations(context.verdict.commitSha, context.headSha);
}

function waitAttentionState(waitKind: WaitKind): "AWAIT_GATE" | "AWAIT_ANSWER" {
  return waitKind === "gate" ? "AWAIT_GATE" : "AWAIT_ANSWER";
}

function buildInitialContext(input?: RunTransitionInput): RunTransitionContext {
  return {
    baseSha: input?.baseSha ?? null,
    headSha: input?.headSha ?? null,
    verdict: null,
    hasUnaidedAttachments: input?.hasUnaidedAttachments ?? false,
    hasUngradedUnaided: input?.hasUngradedUnaided ?? input?.hasUnaidedAttachments ?? false,
    maxFixAttempts: input?.maxFixAttempts ?? 2,
    fixAttempts: 0,
    fixCreditScope: null,
    reworkCounts: {},
    activeStage: null,
    waitKind: null,
    askingStage: null,
    waitSnapshotId: null,
    resumeState: null,
    escalationReason: null,
    pendingFix: null,
    lastMoveReason: "created",
  };
}

export const runTransitionMachine = setup({
  schemas: {
    context: types<RunTransitionContext>(),
    input: types<RunTransitionInput | undefined>(),
    events: {
      START: types<{ stage: string; reason: string }>(),
      ENTER_STAGE: types<{
        stage: string;
        stageIsImplement: boolean;
        stageLineage: ReadonlyArray<string>;
        headSha?: string | null;
        verdict?: RunVerdictEvidence | null;
        reason: string;
      }>(),
      SPEND_WAIT_SNAPSHOT: types<Record<string, never>>(),
      REQUEST_WAIT: types<{ waitKind: WaitKind; snapshotId: string | null; reason: string }>(),
      REPLY_WAIT: types<{ reason: string }>(),
      SEND_BACK: types<{ request: PendingFixRequest }>(),
      DELIVER: types<{ reason: string }>(),
      GRADE_PASSED: types<{ reason: string }>(),
      OPEN_PR_OUTCOME: types<{
        outcome:
          | { kind: "merged"; commitSha: string }
          | { kind: "prReady"; ci: string }
          | { kind: "mergeError"; reason: string }
          | { kind: "ciFailed"; implementStage: string | null; reason: string }
          | { kind: "changesRequested"; implementStage: string | null; reason: string }
          | {
              kind: "invalidated";
              remoteSha: string | null;
              verifyStage: string | null;
              implementStage: string | null;
              reason: string;
            };
      }>(),
      REJECT: types<{ reason: string }>(),
      TIMEOUT: types<{ reason: string }>(),
      STEP_FAILED: types<{ error: string; incident: boolean }>(),
      STOP: types<{ reason: string }>(),
      CONTINUE: types<{ reason: string }>(),
      REWIND: types<{ target: ResumeTarget; reason: string }>(),
      RERUN: types<{ target: ResumeTarget; reason: string }>(),
      CANCEL: types<{ reason: string }>(),
    },
    emitted: {
      discardSnapshot: types<{ snapshotId: string }>(),
      killSandbox: types<{ reason: string }>(),
      openThread: types<{ state: "AWAIT_GATE" | "AWAIT_ANSWER" | "ESCALATED" }>(),
      recordIncident: types<{ stage: string; error: string }>(),
    },
  },
  states: {
    queued: {
      schemas: { context: types<{ activeStage: null; waitKind: null; askingStage: null }>() },
    },
    stage: {
      schemas: { context: types<{ activeStage: string; waitKind: null }>() },
    },
    grade: {
      schemas: { context: types<{ activeStage: null; fixCreditScope: null }>() },
    },
    openPr: {
      schemas: { context: types<{ activeStage: null; fixCreditScope: null }>() },
    },
    waiting: {
      schemas: { context: types<{ waitKind: WaitKind; askingStage: string }>() },
    },
    stopped: {
      schemas: { context: types<{ resumeState: ResumeTarget }>() },
    },
    escalated: {
      schemas: { context: types<{ escalationReason: string; waitSnapshotId: null }>() },
    },
    evaluatingDelivery: { type: "choice" },
    evaluatingFix: { type: "choice" },
    evaluatingResume: { type: "choice" },
    done: {
      type: "final",
      schemas: { context: types<{ waitSnapshotId: null; fixCreditScope: null }>() },
    },
    rejected: {
      type: "final",
      schemas: { context: types<{ waitSnapshotId: null; fixCreditScope: null }>() },
    },
    cancelled: {
      type: "final",
      schemas: { context: types<{ waitSnapshotId: null; fixCreditScope: null }>() },
    },
  },
}).createMachine({
  id: "factoryRun",
  version: "1",
  context: ({ input }) => buildInitialContext(input),
  initial: "queued",
  states: {
    queued: {
      on: {
        START: ({ event }) => ({
          target: "stage",
          context: {
            activeStage: event.stage,
            waitKind: null,
            askingStage: null,
            lastMoveReason: event.reason,
          },
        }),
        STOP: ({ event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "stopped",
            context: { resumeState: { kind: "queued" }, lastMoveReason: event.reason },
          };
        },
        CANCEL: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "cancelled",
            context: {
              resumeState: null,
              waitSnapshotId: null,
              fixCreditScope: null,
              lastMoveReason: event.reason,
            },
          };
        },
      },
    },

    stage: {
      on: {
        SPEND_WAIT_SNAPSHOT: ({ context }, enq) => {
          if (context.waitSnapshotId === null) return undefined;
          enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          return { context: { waitSnapshotId: null } };
        },
        ENTER_STAGE: ({ context, event }) => ({
          target: "stage",
          context: {
            activeStage: event.stage,
            waitKind: null,
            headSha: event.headSha === undefined ? context.headSha : event.headSha,
            verdict: event.verdict === undefined ? context.verdict : event.verdict,
            fixCreditScope: nextCreditAfterStageMove(
              context.fixCreditScope,
              event.stageIsImplement,
              event.stageLineage,
            ),
            lastMoveReason: event.reason,
          },
        }),
        REQUEST_WAIT: ({ context, event }, enq) => {
          enq.emit({ type: "openThread", state: waitAttentionState(event.waitKind) });
          return {
            target: "waiting",
            context: {
              waitKind: event.waitKind,
              askingStage: context.activeStage,
              waitSnapshotId: event.snapshotId,
              lastMoveReason: event.reason,
            },
          };
        },
        SEND_BACK: ({ event }) => ({
          target: "evaluatingFix",
          context: { pendingFix: event.request },
        }),
        DELIVER: ({ event }) => ({
          target: "evaluatingDelivery",
          context: { lastMoveReason: event.reason },
        }),
        REJECT: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "rejected",
            context: {
              waitSnapshotId: null,
              fixCreditScope: null,
              lastMoveReason: event.reason,
            },
          };
        },
        TIMEOUT: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "escalated",
            context: {
              resumeState: { kind: "stage", stage: context.activeStage },
              escalationReason: event.reason,
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        STEP_FAILED: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          enq.emit({ type: "killSandbox", reason: event.error });
          if (event.incident) enq.emit({ type: "recordIncident", stage: context.activeStage, error: event.error });
          return {
            target: "escalated",
            context: {
              resumeState: { kind: "stage", stage: context.activeStage },
              escalationReason: event.error,
              waitSnapshotId: null,
              lastMoveReason: event.error,
            },
          };
        },
        STOP: ({ context, event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "stopped",
            context: {
              resumeState: { kind: "stage", stage: context.activeStage },
              lastMoveReason: event.reason,
            },
          };
        },
        REWIND: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "stopped",
            context: {
              resumeState: event.target,
              fixAttempts: 0,
              fixCreditScope: null,
              reworkCounts: {},
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        RERUN: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "evaluatingResume",
            context: {
              resumeState: event.target,
              fixAttempts: 0,
              fixCreditScope: null,
              reworkCounts: {},
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        CANCEL: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "cancelled",
            context: {
              resumeState: null,
              waitSnapshotId: null,
              fixCreditScope: null,
              lastMoveReason: event.reason,
            },
          };
        },
      },
    },

    waiting: {
      on: {
        REPLY_WAIT: ({ context, event }) => ({
          target: "stage",
          context: {
            activeStage: context.askingStage,
            waitKind: null,
            lastMoveReason: event.reason,
          },
        }),
        TIMEOUT: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "escalated",
            context: {
              // Escalating from a fixed wait clears resumeState so Continue cannot re-enter a wait with no request record.
              resumeState: null,
              escalationReason: event.reason,
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        STOP: ({ context, event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "stopped",
            context: {
              resumeState: { kind: "waiting", waitKind: context.waitKind, askingStage: context.askingStage },
              lastMoveReason: event.reason,
            },
          };
        },
        REWIND: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "stopped",
            context: {
              resumeState: event.target,
              fixAttempts: 0,
              fixCreditScope: null,
              reworkCounts: {},
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        RERUN: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "evaluatingResume",
            context: {
              resumeState: event.target,
              fixAttempts: 0,
              fixCreditScope: null,
              reworkCounts: {},
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        CANCEL: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "cancelled",
            context: {
              resumeState: null,
              waitSnapshotId: null,
              fixCreditScope: null,
              lastMoveReason: event.reason,
            },
          };
        },
      },
    },

    grade: {
      on: {
        GRADE_PASSED: ({ event }) => ({
          target: "openPr",
          context: {
            activeStage: null,
            fixCreditScope: null,
            hasUngradedUnaided: false,
            lastMoveReason: event.reason,
          },
        }),
        TIMEOUT: ({ event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "escalated",
            context: {
              resumeState: { kind: "grade" },
              escalationReason: event.reason,
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        STOP: ({ event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "stopped",
            context: { resumeState: { kind: "grade" }, lastMoveReason: event.reason },
          };
        },
        REWIND: ({ event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "stopped",
            context: {
              resumeState: event.target,
              fixAttempts: 0,
              fixCreditScope: null,
              reworkCounts: {},
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        RERUN: ({ event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "evaluatingResume",
            context: {
              resumeState: event.target,
              fixAttempts: 0,
              fixCreditScope: null,
              reworkCounts: {},
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        CANCEL: ({ event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "cancelled",
            context: {
              resumeState: null,
              waitSnapshotId: null,
              fixCreditScope: null,
              lastMoveReason: event.reason,
            },
          };
        },
      },
    },

    openPr: {
      on: {
        OPEN_PR_OUTCOME: ({ context, event }) => {
          const outcome = event.outcome;
          if (outcome.kind === "merged") {
            return {
              target: "done",
              context: {
                waitSnapshotId: null,
                fixCreditScope: null,
                lastMoveReason: `Merged PR at ${outcome.commitSha}`,
              },
            };
          }
          if (outcome.kind === "prReady") {
            return {
              target: "done",
              context: {
                waitSnapshotId: null,
                fixCreditScope: null,
                lastMoveReason: `PR ready (CI ${outcome.ci})`,
              },
            };
          }
          if (outcome.kind === "mergeError") {
            return {
              target: "escalated",
              context: {
                resumeState: { kind: "openPr" },
                escalationReason: outcome.reason,
                waitSnapshotId: null,
                lastMoveReason: outcome.reason,
              },
            };
          }
          if (outcome.kind === "ciFailed" || outcome.kind === "changesRequested") {
            if (outcome.implementStage === null) {
              const reason = `${outcome.reason} (the blueprint has no implement stage to fix it in)`;
              return {
                target: "escalated",
                context: {
                  resumeState: { kind: "openPr" },
                  escalationReason: reason,
                  waitSnapshotId: null,
                  lastMoveReason: reason,
                },
              };
            }
            return {
              target: "evaluatingFix",
              context: {
                pendingFix: {
                  targetStage: outcome.implementStage,
                  targetIsImplement: true,
                  targetIsScope: false,
                  targetLineage: [outcome.implementStage],
                  reworkStage: null,
                  reworkLimit: null,
                  reason: outcome.reason,
                },
              },
            };
          }
          // outcome.kind === "invalidated"
          const invalidationReason = `verdict invalidated: ${outcome.reason}`;
          if (outcome.remoteSha === null) {
            if (outcome.implementStage === null) {
              const reason = `${invalidationReason} (the blueprint has no implement stage to fix it in)`;
              return {
                target: "escalated",
                context: {
                  resumeState: { kind: "openPr" },
                  escalationReason: reason,
                  waitSnapshotId: null,
                  lastMoveReason: reason,
                },
              };
            }
            return {
              target: "evaluatingFix",
              context: {
                pendingFix: {
                  targetStage: outcome.implementStage,
                  targetIsImplement: true,
                  targetIsScope: false,
                  targetLineage: [outcome.implementStage],
                  reworkStage: null,
                  reworkLimit: null,
                  reason: invalidationReason,
                },
              },
            };
          }
          if (outcome.verifyStage === null) {
            const reason = `${invalidationReason} (the blueprint has no verify stage to check the new commit)`;
            return {
              target: "escalated",
              context: {
                resumeState: { kind: "openPr" },
                escalationReason: reason,
                waitSnapshotId: null,
                lastMoveReason: reason,
              },
            };
          }
          if (!fixAttemptsRemain(context.fixAttempts, context.maxFixAttempts)) {
            const reason = `${invalidationReason} (after ${context.fixAttempts} fix attempts)`;
            return {
              target: "escalated",
              context: {
                resumeState: { kind: "openPr" },
                escalationReason: reason,
                waitSnapshotId: null,
                lastMoveReason: reason,
              },
            };
          }
          return {
            target: "stage",
            context: {
              activeStage: outcome.verifyStage,
              waitKind: null,
              headSha: outcome.remoteSha,
              fixAttempts: context.fixAttempts + 1,
              lastMoveReason: invalidationReason,
            },
          };
        },
        STOP: ({ event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "stopped",
            context: { resumeState: { kind: "openPr" }, lastMoveReason: event.reason },
          };
        },
        REWIND: ({ event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "stopped",
            context: {
              resumeState: event.target,
              fixAttempts: 0,
              fixCreditScope: null,
              reworkCounts: {},
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        RERUN: ({ event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "evaluatingResume",
            context: {
              resumeState: event.target,
              fixAttempts: 0,
              fixCreditScope: null,
              reworkCounts: {},
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        CANCEL: ({ event }, enq) => {
          enq.emit({ type: "killSandbox", reason: event.reason });
          return {
            target: "cancelled",
            context: {
              resumeState: null,
              waitSnapshotId: null,
              fixCreditScope: null,
              lastMoveReason: event.reason,
            },
          };
        },
      },
    },

    stopped: {
      on: {
        CONTINUE: ({ context, event }) => ({
          target: "evaluatingResume",
          context: { resumeState: context.resumeState, lastMoveReason: event.reason },
        }),
        REWIND: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          return {
            target: "stopped",
            context: {
              resumeState: event.target,
              fixAttempts: 0,
              fixCreditScope: null,
              reworkCounts: {},
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        RERUN: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          return {
            target: "evaluatingResume",
            context: {
              resumeState: event.target,
              fixAttempts: 0,
              fixCreditScope: null,
              reworkCounts: {},
              waitSnapshotId: null,
              lastMoveReason: event.reason,
            },
          };
        },
        CANCEL: ({ context, event }, enq) => {
          if (context.waitSnapshotId) enq.emit({ type: "discardSnapshot", snapshotId: context.waitSnapshotId });
          return {
            target: "cancelled",
            context: {
              resumeState: null,
              waitSnapshotId: null,
              fixCreditScope: null,
              lastMoveReason: event.reason,
            },
          };
        },
      },
    },

    escalated: {
      entry: (_args, enq) => {
        enq.emit({ type: "openThread", state: "ESCALATED" });
      },
      on: {
        CONTINUE: ({ context, event }) => {
          if (context.resumeState === null) return undefined;
          return {
            target: "evaluatingResume",
            context: { resumeState: context.resumeState, lastMoveReason: event.reason },
          };
        },
        REWIND: ({ event }) => ({
          target: "stopped",
          context: {
            resumeState: event.target,
            fixAttempts: 0,
            fixCreditScope: null,
            reworkCounts: {},
            waitSnapshotId: null,
            lastMoveReason: event.reason,
          },
        }),
        RERUN: ({ event }) => ({
          target: "evaluatingResume",
          context: {
            resumeState: event.target,
            fixAttempts: 0,
            fixCreditScope: null,
            reworkCounts: {},
            waitSnapshotId: null,
            lastMoveReason: event.reason,
          },
        }),
        CANCEL: ({ event }) => ({
          target: "cancelled",
          context: {
            resumeState: null,
            waitSnapshotId: null,
            fixCreditScope: null,
            lastMoveReason: event.reason,
          },
        }),
      },
    },

    evaluatingDelivery: {
      type: "choice",
      choice: ({ context }: { context: RunTransitionContext }) => {
        const problems = deliveryProblems(context);
        if (problems.length > 0) {
          const reason = `the change cannot be delivered: ${problems.join("; ")}`;
          return {
            target: "escalated",
            context: {
              resumeState: context.activeStage ? { kind: "stage", stage: context.activeStage } : null,
              escalationReason: reason,
              waitSnapshotId: null,
              lastMoveReason: reason,
            },
          };
        }
        if (context.hasUnaidedAttachments) {
          return {
            target: "grade",
            context: { activeStage: null, fixCreditScope: null },
          };
        }
        return {
          target: "openPr",
          context: { activeStage: null, fixCreditScope: null },
        };
      },
    },

    evaluatingFix: {
      type: "choice",
      choice: ({ context }: { context: RunTransitionContext }) => {
        const pending = context.pendingFix;
        if (pending === null) {
          return {
            target: "escalated",
            context: {
              escalationReason: "missing fix request",
              waitSnapshotId: null,
              lastMoveReason: "missing fix request",
            },
          };
        }
        const credited =
          pending.targetIsImplement && holdsCreditForImplement(context.fixCreditScope, pending.targetLineage);
        const reworkLimit = pending.reworkLimit ?? context.maxFixAttempts;
        if (
          pending.reworkStage !== null &&
          !reworkRemains(context.reworkCounts[pending.reworkStage] ?? 0, reworkLimit)
        ) {
          const reason = `${pending.reason} (${pending.reworkStage} reached its rework limit of ${reworkLimit})`;
          return {
            target: "escalated",
            context: {
              resumeState: context.activeStage ? { kind: "stage", stage: context.activeStage } : null,
              escalationReason: reason,
              waitSnapshotId: null,
              pendingFix: null,
              lastMoveReason: reason,
            },
          };
        }
        if (credited) {
          return {
            target: "stage",
            context: {
              activeStage: pending.targetStage,
              waitKind: null,
              fixCreditScope: null,
              reworkCounts: incrementRework(context.reworkCounts, pending.reworkStage),
              pendingFix: null,
              lastMoveReason: pending.reason,
            },
          };
        }
        if (hasChange(context) && !fixAttemptsRemain(context.fixAttempts, context.maxFixAttempts)) {
          const reason = `${pending.reason} (after ${context.fixAttempts} fix attempts)`;
          return {
            target: "escalated",
            context: {
              resumeState: context.activeStage ? { kind: "stage", stage: context.activeStage } : null,
              escalationReason: reason,
              waitSnapshotId: null,
              pendingFix: null,
              lastMoveReason: reason,
            },
          };
        }
        const nextAttempts = hasChange(context) ? context.fixAttempts + 1 : context.fixAttempts;
        return {
          target: "stage",
          context: {
            activeStage: pending.targetStage,
            waitKind: null,
            fixAttempts: nextAttempts,
            fixCreditScope: nextCreditForScopeFix(
              context.fixCreditScope,
              pending.targetStage,
              pending.targetIsScope,
              pending.targetLineage,
            ),
            reworkCounts: incrementRework(context.reworkCounts, pending.reworkStage),
            pendingFix: null,
            lastMoveReason: `fix attempt ${nextAttempts}: ${pending.reason}`,
          },
        };
      },
    },

    evaluatingResume: {
      type: "choice",
      choice: ({ context }: { context: RunTransitionContext }) => {
        const target = context.resumeState;
        if (target === null) {
          return {
            target: "escalated",
            context: {
              escalationReason: "no resume state recorded",
              waitSnapshotId: null,
              lastMoveReason: "no resume state recorded",
            },
          };
        }
        if (target.kind === "queued") {
          return {
            target: "queued",
            context: { activeStage: null, waitKind: null, askingStage: null, resumeState: null },
          };
        }
        if (target.kind === "waiting") {
          return {
            target: "waiting",
            context: { waitKind: target.waitKind, askingStage: target.askingStage, resumeState: null },
          };
        }
        if (target.kind === "grade" || (target.kind === "openPr" && context.hasUngradedUnaided)) {
          return {
            target: "grade",
            context: { activeStage: null, fixCreditScope: null, resumeState: null },
          };
        }
        if (target.kind === "openPr") {
          return {
            target: "openPr",
            context: { activeStage: null, fixCreditScope: null, resumeState: null },
          };
        }
        return {
          target: "stage",
          context: { activeStage: target.stage, waitKind: null, resumeState: null },
        };
      },
    },

    done: { type: "final" },
    rejected: { type: "final" },
    cancelled: { type: "final" },
  },
});

export type RunTransitionSnapshot = SnapshotFrom<typeof runTransitionMachine>;

export function createInitialRunSnapshot(input?: RunTransitionInput): RunTransitionSnapshot {
  const [snapshot] = initialTransition(runTransitionMachine, input);
  return snapshot;
}

function isRunTransitionEffect(value: unknown): value is RunTransitionEffect {
  if (typeof value !== "object" || value === null || !("type" in value)) return false;
  return (
    value.type === "discardSnapshot" ||
    value.type === "killSandbox" ||
    value.type === "openThread" ||
    value.type === "recordIncident"
  );
}

export function stepRunTransition(
  snapshot: RunTransitionSnapshot,
  event: RunTransitionEvent,
): { snapshot: RunTransitionSnapshot; effects: ReadonlyArray<RunTransitionEffect> } {
  const [nextSnapshot, actions] = transition(runTransitionMachine, snapshot, event);
  const effects = actions.flatMap((action) => {
    if ("kind" in action && action.kind === "emit" && "event" in action && isRunTransitionEffect(action.event)) {
      return [action.event];
    }
    return [];
  });
  return { snapshot: nextSnapshot, effects };
}

export function createRunTransitionActor(input?: RunTransitionInput) {
  return createActor(runTransitionMachine, { input });
}

export type PersistedRunTransitionSnapshot = ReturnType<
  ReturnType<typeof createRunTransitionActor>["getPersistedSnapshot"]
>;

export function restoreRunTransitionActor(persisted: PersistedRunTransitionSnapshot) {
  return restoreActor(runTransitionMachine, persisted);
}
