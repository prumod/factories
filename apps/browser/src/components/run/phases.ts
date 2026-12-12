/** How the timeline names and colours the core's states; a blueprint Stage is named by its label and coloured by its kind. Waits on a human are amber, as in the state badge. */
import type { PhaseKind, TimelinePhase, TryResult } from "@factory/api";

export interface PhaseLook {
  /** The phase's name where one name must tell phases apart (button and row names): `work / implement` for a nested Stage. */
  label: string;
  /** The phase's own name, as the row's title shows it. */
  title: string;
  /** The parent Stage a nested Stage's row is badged with. */
  group: string | null;
  /** Classes for a bar of this phase: fill, border and text. */
  bar: string;
}

const LOOKS: Record<string, { label: string; bar: string }> = {
  RECEIVED: { label: "Queued", bar: "bg-zinc-400/10 border-zinc-400/60 text-zinc-300" },
  NEEDS_INFO: { label: "Needs info", bar: "bg-amber-400/15 border-amber-400/60 text-amber-200" },
  AWAIT_PLAN_APPROVAL: { label: "Plan approval", bar: "bg-amber-400/15 border-amber-400/60 text-amber-200" },
  AWAIT_GATE: { label: "Awaiting Gate reply", bar: "bg-amber-400/15 border-amber-400/60 text-amber-200" },
  AWAIT_ANSWER: { label: "Awaiting answer", bar: "bg-amber-400/15 border-amber-400/60 text-amber-200" },
  AWAIT_APPROVAL: { label: "Awaiting approval", bar: "bg-amber-400/15 border-amber-400/60 text-amber-200" },
  GRADE: { label: "Grade", bar: "bg-fuchsia-400/15 border-fuchsia-400/60 text-fuchsia-200" },
  OPEN_PR: { label: "Open PR", bar: "bg-emerald-400/15 border-emerald-400/60 text-emerald-200" },
  STOPPED: { label: "Stopped", bar: "bg-orange-400/15 border-orange-400/60 text-orange-200" },
};

/** A state the dashboard does not know yet: coloured by its kind, which the backend gives it. */
const BY_KIND: Record<PhaseKind, string> = {
  queued: LOOKS.RECEIVED!.bar,
  work: "bg-sky-400/15 border-sky-400/60 text-sky-200",
  wait: LOOKS.NEEDS_INFO!.bar,
};

/** A blueprint Stage reads as its label and, when nested, its parent's ID; a core state as its fixed name; any other state as itself. */
export function phaseLook({
  state,
  kind,
  label,
  group,
}: Pick<TimelinePhase, "state" | "kind" | "label" | "group">): PhaseLook {
  const known = LOOKS[state];
  const title = known?.label ?? label ?? state;
  return { title, group, label: group ? `${group} / ${title}` : title, bar: known?.bar ?? BY_KIND[kind] };
}

const FAILURE = "bg-red-600/50 border-red-400 text-red-50";

export interface TryResultLook {
  label: string;
  word: string | null;
  tone: string;
  bar: string | null;
  failed: boolean;
}

export const TRY_RESULTS: Record<TryResult, TryResultLook> = {
  queued: {
    label: "Not started",
    word: "not started",
    tone: "text-muted-foreground",
    bar: "bg-zinc-400/5 border-zinc-400/60 border-dotted text-zinc-400",
    failed: false,
  },
  running: { label: "Running", word: null, tone: "text-sky-300", bar: null, failed: false },
  succeeded: { label: "Succeeded", word: null, tone: "text-emerald-300", bar: null, failed: false },
  rejected: { label: "Rejected", word: "rejected", tone: "text-red-300", bar: FAILURE, failed: true },
  failed: { label: "Failed", word: "failed", tone: "text-red-300", bar: FAILURE, failed: true },
  interrupted: {
    label: "Interrupted",
    word: "interrupted",
    tone: "text-zinc-400",
    bar: "bg-zinc-400/10 border-zinc-400/60 border-dashed text-zinc-400",
    failed: false,
  },
};
