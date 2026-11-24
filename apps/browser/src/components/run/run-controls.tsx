import type { RunDetail } from "@factory/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@ui-sdk/react/button";
import { Pause, Play } from "lucide-react";

import { continueRun, stopRun, type RunActionResponse } from "@/lib/api";
import { invalidateAfterRunAction } from "@/lib/run-action-cache";

type LifecycleAction = "stop" | "continue";

export function useRunLifecycleControls(run: RunDetail) {
  const queryClient = useQueryClient();
  const canStop =
    !["STOPPED", "ESCALATED", "CANCELLED", "REJECTED"].includes(run.state) &&
    !(run.state === "OPEN_PR" && run.stateClass === "succeeded");
  const canContinue = run.state === "STOPPED" || run.state === "ESCALATED";

  const mutation = useMutation<RunActionResponse, Error, LifecycleAction>({
    mutationFn: (action) =>
      action === "stop"
        ? stopRun(run.id, { stateSeq: run.stateSeq })
        : continueRun(run.id, { stateSeq: run.stateSeq }),
    onSuccess: async () => {
      await invalidateAfterRunAction(queryClient, run.id);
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
    isPending: mutation.isPending,
    pendingAction: mutation.isPending ? mutation.variables : null,
    feedback,
    trigger: (action: LifecycleAction) => mutation.mutate(action),
  };
}

export function RunLifecycleButtons({
  canStop,
  canContinue,
  isPending,
  pendingAction,
  onTrigger,
}: {
  canStop: boolean;
  canContinue: boolean;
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
    </div>
  );
}
