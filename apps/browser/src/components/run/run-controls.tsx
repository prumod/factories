import type { RunDetail } from "@factory/api";
import { canCancelRunState, canContinueRun, canStopRunState } from "@factory/api/run-states";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Button } from "@ui-sdk/react/button";
import { Ban, GitBranch, Pause, Play, RotateCcw } from "lucide-react";
import { useRef } from "react";

import { cancelRun, continueRun, rerunRun, restartRun, rewindRun, stopRun } from "@/lib/api";
import type { RunActionResponse } from "@/lib/api";
import { invalidateAfterRunAction } from "@/lib/run-action-cache";

type LifecycleAction = "stop" | "continue" | "cancel" | "restart" | "restart-on-branch";

export type StepAction = "rewind" | "rerun";

/** Rewind or Rerun a run to one of the step states it reached: the run's own state_seq is the gate. */
export function useStepControls(run: RunDetail) {
  const queryClient = useQueryClient();
  const inFlight = useRef(false);
  const mutation = useMutation<RunActionResponse, Error, { action: StepAction; step: string; revert: boolean }>({
    mutationFn: ({ action, step, revert }) => {
      const body = { step, stateSeq: run.stateSeq, revert };
      return action === "rewind" ? rewindRun(run.id, body) : rerunRun(run.id, body);
    },
    onSuccess: async () => {
      await invalidateAfterRunAction(queryClient, run.id);
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });

  const feedback = mutation.isError
    ? mutation.error.message
    : mutation.data && !mutation.data.ok
      ? mutation.data.error
      : null;

  return {
    feedback,
    pending: mutation.isPending ? mutation.variables : null,
    trigger: (action: StepAction, step: string, revert = false) => {
      if (inFlight.current) return;
      inFlight.current = true;
      mutation.mutate({ action, step, revert });
    },
  };
}

export type StepControls = ReturnType<typeof useStepControls>;

export function useRunLifecycleControls(run: RunDetail) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const inFlight = useRef(false);
  const canStop = canStopRunState(run.state);
  const canContinue = canContinueRun(run.state, run.resumeState);
  const canCancel = canCancelRunState(run.state);
  const canRestart = run.kind !== "question";
  // A run's branch is its Workspace: a new run can start in it only once the run has one.
  const canRestartOnBranch = run.branch !== null;

  const mutation = useMutation<RunActionResponse, Error, LifecycleAction>({
    mutationFn: (action) => {
      const body = { stateSeq: run.stateSeq };
      if (action === "stop") return stopRun(run.id, body);
      if (action === "continue") return continueRun(run.id, body);
      if (action === "cancel") return cancelRun(run.id, body);
      if (action === "restart-on-branch") return restartRun(run.id, { ...body, workspace: "current-checkout" });
      return restartRun(run.id, body);
    },
    onSuccess: async (data, action) => {
      await invalidateAfterRunAction(queryClient, run.id);
      if ((action === "restart" || action === "restart-on-branch") && data.ok) {
        await invalidateAfterRunAction(queryClient, data.result.run.id);
        await navigate({ to: "/runs/$runId", params: { runId: data.result.run.id } });
      }
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });

  const feedback = mutation.isError
    ? mutation.error.message
    : mutation.data && !mutation.data.ok
      ? mutation.data.error
      : null;

  return {
    canStop,
    canContinue,
    canCancel,
    canRestart,
    canRestartOnBranch,
    isPending: mutation.isPending,
    pendingAction: mutation.isPending ? mutation.variables : null,
    feedback,
    trigger: (action: LifecycleAction) => {
      if (inFlight.current) return;
      inFlight.current = true;
      mutation.mutate(action);
    },
  };
}

export function RunLifecycleButtons({
  canStop,
  canContinue,
  canCancel,
  canRestart,
  canRestartOnBranch,
  isPending,
  pendingAction,
  onTrigger,
}: {
  canStop: boolean;
  canContinue: boolean;
  canCancel: boolean;
  canRestart: boolean;
  canRestartOnBranch: boolean;
  isPending: boolean;
  pendingAction: LifecycleAction | null;
  onTrigger: (action: LifecycleAction) => void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <Button
        data-variant="outline"
        disabled={!canStop || isPending}
        aria-busy={pendingAction === "stop"}
        onClick={() => onTrigger("stop")}
        className="h-8 gap-1.5 px-3"
      >
        <Pause aria-hidden className="size-3.5" />
        Stop
      </Button>
      <Button
        data-variant="outline"
        disabled={!canContinue || isPending}
        aria-busy={pendingAction === "continue"}
        onClick={() => onTrigger("continue")}
        className="h-8 gap-1.5 px-3"
      >
        <Play aria-hidden className="size-3.5" />
        Continue
      </Button>
      <Button
        data-variant="outline"
        disabled={!canCancel || isPending}
        aria-busy={pendingAction === "cancel"}
        onClick={() => onTrigger("cancel")}
        className="h-8 gap-1.5 px-3"
      >
        <Ban aria-hidden className="size-3.5" />
        Cancel
      </Button>
      <Button
        data-variant="outline"
        disabled={!canRestart || isPending}
        aria-busy={pendingAction === "restart"}
        onClick={() => onTrigger("restart")}
        className="h-8 gap-1.5 px-3"
      >
        <RotateCcw aria-hidden className="size-3.5" />
        Restart
      </Button>
      {canRestartOnBranch && (
        <Button
          data-variant="outline"
          disabled={isPending}
          aria-busy={pendingAction === "restart-on-branch"}
          onClick={() => onTrigger("restart-on-branch")}
          title="Start a new run in this run's branch, with its commits, instead of on a branch of its own"
          className="h-8 gap-1.5 px-3"
        >
          <GitBranch aria-hidden className="size-3.5" />
          New run on this branch
        </Button>
      )}
    </div>
  );
}
