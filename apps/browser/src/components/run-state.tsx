/** A run's state as a badge: an icon, a colour and a label per class of state, so no two classes look alike. */
import type { RunStateClass } from "@factory/api";
import { Ban, CheckCircle2, Hourglass, LoaderCircle, OctagonAlert, PauseCircle, XCircle } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";

export const RUN_STATE_CLASSES: Record<
  RunStateClass,
  { label: string; icon: LucideIcon; tone: string; spin?: boolean }
> = {
  running: { label: "Running", icon: LoaderCircle, tone: "text-sky-400 bg-sky-400/10", spin: true },
  waiting: { label: "Waiting on a human", icon: Hourglass, tone: "text-amber-400 bg-amber-400/10" },
  stopped: { label: "Stopped", icon: PauseCircle, tone: "text-orange-300 bg-orange-400/15" },
  succeeded: { label: "Succeeded", icon: CheckCircle2, tone: "text-emerald-400 bg-emerald-400/10" },
  rejected: { label: "Rejected", icon: XCircle, tone: "text-zinc-400 bg-zinc-400/10" },
  escalated: { label: "Escalated", icon: OctagonAlert, tone: "text-red-400 bg-red-400/10" },
  cancelled: { label: "Cancelled", icon: Ban, tone: "text-zinc-400 bg-zinc-500/15" },
};

export function RunStateBadge({ stateClass, state }: { stateClass: RunStateClass; state: string }) {
  const { label, icon: Icon, tone, spin } = RUN_STATE_CLASSES[stateClass];
  return (
    <span
      data-state-class={stateClass}
      title={state}
      className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium", tone)}
    >
      <Icon aria-hidden className={cn("size-3.5", spin && "animate-spin")} />
      {label}
    </span>
  );
}
