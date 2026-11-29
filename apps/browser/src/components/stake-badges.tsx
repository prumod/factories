import type { StakeAttachmentKind, StakeCitedLine, StakeGrade, StakeState } from "@factory/api";
import { BookOpen, CheckCircle2, OctagonAlert, PauseCircle, RefreshCw, RotateCcw } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";

export const STAKE_STATES: Record<StakeState, { label: string; icon: LucideIcon; tone: string }> = {
  learning: { label: "Learning", icon: BookOpen, tone: "text-sky-300 bg-sky-400/15" },
  review: { label: "Review", icon: RefreshCw, tone: "text-indigo-300 bg-indigo-400/15" },
  relearning: { label: "Relearning", icon: RotateCcw, tone: "text-amber-300 bg-amber-400/15" },
  suspended: { label: "Suspended", icon: PauseCircle, tone: "text-zinc-300 bg-zinc-400/15" },
  stuck: { label: "Stuck", icon: OctagonAlert, tone: "text-red-300 bg-red-400/15" },
  ready_to_throw_out: { label: "Ready to throw out", icon: CheckCircle2, tone: "text-emerald-300 bg-emerald-400/15" },
};

export function StakeStateBadge({ state }: { state: StakeState }) {
  const { label, icon: Icon, tone } = STAKE_STATES[state];
  return (
    <span
      data-stake-state={state}
      className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium", tone)}
    >
      <Icon aria-hidden className="size-3.5" />
      {label}
    </span>
  );
}

export const STAKE_GRADES: Record<StakeGrade, { label: string; tone: string }> = {
  again: { label: "Again", tone: "text-red-300 bg-red-400/15" },
  hard: { label: "Hard", tone: "text-amber-300 bg-amber-400/15" },
  good: { label: "Good", tone: "text-emerald-300 bg-emerald-400/15" },
  easy: { label: "Easy", tone: "text-sky-300 bg-sky-400/15" },
};

export function StakeGradeBadge({ grade }: { grade: StakeGrade }) {
  const { label, tone } = STAKE_GRADES[grade];
  return (
    <span
      data-stake-grade={grade}
      className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium", tone)}
    >
      {label}
    </span>
  );
}

export const STAKE_KINDS: Record<StakeAttachmentKind, { label: string; tone: string }> = {
  enforced: { label: "Enforced", tone: "text-violet-300 bg-violet-400/15" },
  unaided: { label: "Unaided", tone: "text-teal-300 bg-teal-400/15" },
};

export function StakeKindBadge({ kind }: { kind: StakeAttachmentKind }) {
  const { label, tone } = STAKE_KINDS[kind];
  return (
    <span
      data-attachment-kind={kind}
      className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium", tone)}
    >
      {label}
    </span>
  );
}

export function CitedLines({ lines }: { lines: Array<StakeCitedLine> }) {
  if (lines.length === 0) return null;
  return (
    <ul aria-label="Cited lines" className="mt-1.5 flex flex-wrap gap-1.5">
      {lines.map((c) => {
        const label = `${c.path}:${c.line}`;
        return (
          <li key={label}>
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{label}</code>
          </li>
        );
      })}
    </ul>
  );
}
