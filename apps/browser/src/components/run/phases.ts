/** How the timeline names and colours each state of the machine. Waits on a human are amber, as in the state badge. */
import type { PhaseKind, TimelinePhase } from "@factory/api";

export interface PhaseLook {
  label: string;
  /** Classes for a bar of this phase: fill, border and text. */
  bar: string;
}

const LOOKS: Record<string, PhaseLook> = {
  RECEIVED: { label: "Queued", bar: "bg-zinc-400/10 border-zinc-400/30 text-zinc-300" },
  TRIAGE: { label: "Triage", bar: "bg-sky-400/15 border-sky-400/40 text-sky-200" },
  NEEDS_INFO: { label: "Needs info", bar: "bg-amber-400/15 border-amber-400/40 text-amber-200" },
  PLAN: { label: "Plan", bar: "bg-violet-400/15 border-violet-400/40 text-violet-200" },
  AWAIT_PLAN_APPROVAL: { label: "Plan approval", bar: "bg-amber-400/15 border-amber-400/40 text-amber-200" },
  IMPLEMENT: { label: "Implement", bar: "bg-teal-400/15 border-teal-400/40 text-teal-200" },
  VERIFY: { label: "Verify", bar: "bg-rose-400/15 border-rose-400/40 text-rose-200" },
  OPEN_PR: { label: "Open PR", bar: "bg-emerald-400/15 border-emerald-400/40 text-emerald-200" },
};

/** A state the dashboard does not know yet: coloured by its kind, which the backend gives it. */
const BY_KIND: Record<PhaseKind, string> = {
  queued: LOOKS.RECEIVED!.bar,
  work: "bg-sky-400/15 border-sky-400/40 text-sky-200",
  wait: LOOKS.NEEDS_INFO!.bar,
};

export const phaseLook = ({ state, kind }: Pick<TimelinePhase, "state" | "kind">): PhaseLook => LOOKS[state] ?? { label: state, bar: BY_KIND[kind] };
