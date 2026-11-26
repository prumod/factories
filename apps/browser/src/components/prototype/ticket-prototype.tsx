/**
 * PROTOTYPE, throwaway (question Q13b: what the ticket view should look like).
 * Two layouts of the same tickets, switched with ?variant= on the Runs route.
 * Fixture data only; no API calls. Not for main: delete after the choice.
 */
import { useNavigate } from "@tanstack/react-router";
import { ChevronDown } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { PageHeader } from "@/components/page-header";
import { cn } from "@/lib/utils";

type RunStatus = "merged" | "open" | "running" | "rejected" | "closed-unmerged" | "escalated";
type TicketState = "merged" | "open" | "closed";

export interface ProtoRun {
  id: string;
  factory: string;
  /** The run's current state, as the run page would name it. */
  state: string;
  status: RunStatus;
  reason?: string;
  startedAt: string;
}

export interface ProtoTicket {
  number: number;
  title: string;
  /** GitHub's own state for the issue. */
  githubState: "open" | "closed";
  /** Oldest first. */
  runs: ProtoRun[];
}

const FIXTURE_TICKETS: ProtoTicket[] = [
  {
    number: 201,
    title: "Rate-limit webhook intake",
    githubState: "closed",
    runs: [
      { id: "r1", factory: "cairn", state: "Rejected", status: "rejected", reason: "ticket merged by another run", startedAt: "3 days ago" },
      { id: "r2", factory: "cairn", state: "Merged", status: "merged", startedAt: "2 days ago" },
    ],
  },
  {
    number: 207,
    title: "Sandbox env leaks into steps",
    githubState: "open",
    runs: [{ id: "r3", factory: "cairn", state: "PR open", status: "open", startedAt: "today" }],
  },
  {
    number: 212,
    title: "Retry flaky CI on release",
    githubState: "closed",
    runs: [{ id: "r4", factory: "cairn", state: "Rejected", status: "closed-unmerged", reason: "PR closed without a merge", startedAt: "5 days ago" }],
  },
  {
    number: 219,
    title: "Document stake states",
    githubState: "open",
    runs: [
      { id: "r5", factory: "cairn", state: "Escalated", status: "escalated", reason: "CI failed", startedAt: "yesterday" },
      { id: "r6", factory: "cairn", state: "Running", status: "running", startedAt: "1 hour ago" },
    ],
  },
  {
    number: 224,
    title: "Stake page filter",
    githubState: "open",
    runs: [{ id: "r7", factory: "cairn", state: "PR open", status: "open", startedAt: "2 hours ago" }],
  },
];

/* Many tickets, to see density. Built from the patterns below, so every load shows the same list. */
const TITLES = [
  "Rate-limit webhook intake",
  "Sandbox env leaks into steps",
  "Retry flaky CI on release",
  "Document stake states",
  "Stake page filter",
  "Show the ticket's runs on the run page, with the merge reason when another run closed it",
  "Fix typo in the Automations empty state",
  "Add Slack notice when a stake becomes ready to throw out",
];

const FACTORIES = ["cairn", "kestrel", "osprey"];

/** How a ticket's runs end: the last run's state, and GitHub's state for the issue. */
const ENDINGS: { githubState: "open" | "closed"; last: Omit<ProtoRun, "id" | "factory" | "startedAt"> }[] = [
  { githubState: "closed", last: { state: "Merged", status: "merged" } },
  { githubState: "open", last: { state: "PR open", status: "open" } },
  { githubState: "closed", last: { state: "Rejected", status: "closed-unmerged", reason: "PR closed without a merge" } },
  { githubState: "open", last: { state: "Running", status: "running" } },
];

/** Earlier runs of a ticket, before its last run. */
const EARLIER: Omit<ProtoRun, "id" | "factory" | "startedAt">[] = [
  { state: "Escalated", status: "escalated", reason: "CI failed" },
  { state: "Rejected", status: "rejected", reason: "superseded by a later run" },
];

/** Runs per ticket, cycled: from one run to twenty. */
const RUN_COUNTS = [1, 2, 4, 8, 12, 20];

/** The item at `i`, wrapped to the list's length. */
function at<T>(list: readonly T[], i: number): T {
  const item = list[i % list.length];
  if (item === undefined) throw new Error("empty list");
  return item;
}

const MANY_TICKETS: ProtoTicket[] = Array.from({ length: 120 }, (_, i) => {
  const ending = at(ENDINGS, i);
  const count = at(RUN_COUNTS, i);
  const runs = Array.from({ length: count }, (_, j) => ({
    ...(j === count - 1 ? ending.last : at(EARLIER, i + j)),
    id: `m${i}-${j}`,
    factory: at(FACTORIES, i),
    startedAt: `${count - j} days ago`,
  }));
  return { number: 180 + i, title: at(TITLES, i), githubState: ending.githubState, runs };
});

/** A ticket is merged when one of its runs is merged. Otherwise it is GitHub's open or closed. */
function ticketState(t: ProtoTicket): TicketState {
  return t.runs.some((r) => r.status === "merged") ? "merged" : t.githubState;
}

const TICKET_TONE: Record<TicketState, string> = {
  merged: "text-emerald-400 bg-emerald-400/10",
  open: "text-sky-400 bg-sky-400/10",
  closed: "text-zinc-400 bg-zinc-400/10",
};

const RUN_TONE: Record<RunStatus, string> = {
  merged: "text-emerald-400 bg-emerald-400/10",
  open: "text-sky-400 bg-sky-400/10",
  running: "text-sky-300 bg-sky-300/10",
  rejected: "text-zinc-400 bg-zinc-400/10",
  "closed-unmerged": "text-zinc-400 bg-zinc-400/10",
  escalated: "text-red-400 bg-red-400/10",
};

function Pill({ tone, children }: { tone: string; children: ReactNode }) {
  return <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium", tone)}>{children}</span>;
}

/** "1 run", "2 runs". */
const runsLabel = (n: number) => `${n} ${n === 1 ? "run" : "runs"}`;

/* Variant A: a list of tickets. A row opens to show all its runs, as the Automations page does. */
function VariantA({ tickets }: { tickets: ProtoTicket[] }) {
  const [openNumber, setOpenNumber] = useState<number | null>(null);
  return (
    <ul className="divide-y rounded-md border">
      {tickets.map((t) => {
        const state = ticketState(t);
        const isOpen = openNumber === t.number;
        return (
          <li key={t.number}>
            <button type="button" onClick={() => setOpenNumber(isOpen ? null : t.number)} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent/40">
              <ChevronDown aria-hidden className={cn("size-4 text-muted-foreground transition-transform", !isOpen && "-rotate-90")} />
              <span className="min-w-0 flex-1 truncate font-medium">{t.title}</span>
              <span className="text-xs text-muted-foreground">#{t.number}</span>
              <Pill tone={TICKET_TONE[state]}>{state}</Pill>
              <span className="w-16 text-right text-xs text-muted-foreground">{runsLabel(t.runs.length)}</span>
            </button>
            {isOpen && (
              <div className="border-t bg-muted/30 px-4 py-3">
                <h3 className="mb-2 text-xs font-medium text-muted-foreground">Runs it started</h3>
                <ol className="space-y-2">
                  {t.runs.map((r) => (
                    <li key={r.id} className="flex flex-wrap items-center gap-2 text-sm">
                      <Pill tone={RUN_TONE[r.status]}>{r.state}</Pill>
                      <span className="text-muted-foreground">
                        {r.factory} · {r.startedAt}
                      </span>
                      {r.reason && <span className="text-xs text-muted-foreground">: {r.reason}</span>}
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/* Variant B: variant A with a count line above the list: how many tickets are in each state. */
function VariantB({ tickets }: { tickets: ProtoTicket[] }) {
  const tally = (state: TicketState) => tickets.filter((t) => ticketState(t) === state).length;
  return (
    <>
      <p className="mb-3 text-sm text-muted-foreground">
        Open <span className="font-medium text-foreground">{tally("open")}</span> · Merged <span className="font-medium text-foreground">{tally("merged")}</span> · Closed{" "}
        <span className="font-medium text-foreground">{tally("closed")}</span>
      </p>
      <VariantA tickets={tickets} />
    </>
  );
}

const VARIANTS = [
  { key: "A", name: "List, runs expand", Component: VariantA },
  { key: "B", name: "List + count line", Component: VariantB },
] as const;

/** The variant at `i`, wrapped to the list. */
const variantAt = (i: number) => VARIANTS[((i % VARIANTS.length) + VARIANTS.length) % VARIANTS.length] ?? VARIANTS[0];

/** Floating bar at the bottom: previous / next variant, and the arrow keys. Dev only. */
function Switcher({ index, onChange }: { index: number; onChange: (key: string) => void }) {
  const go = (delta: number) => onChange(variantAt(index + delta).key);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      if (e.key === "ArrowLeft") go(-1);
      if (e.key === "ArrowRight") go(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!import.meta.env.DEV) return null;
  const current = variantAt(index);
  return (
    <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-white/20 bg-black px-2 py-1.5 text-sm text-white shadow-xl">
      <button type="button" aria-label="Previous variant" onClick={() => go(-1)} className="rounded-full px-3 py-1 hover:bg-white/15">
        ←
      </button>
      <span className="min-w-44 text-center">
        {current.key} ({current.name})
      </span>
      <button type="button" aria-label="Next variant" onClick={() => go(1)} className="rounded-full px-3 py-1 hover:bg-white/15">
        →
      </button>
    </div>
  );
}

export type DataSet = "demo" | "many";

const countRuns = (tickets: ProtoTicket[]) => tickets.reduce((n, t) => n + t.runs.length, 0);

const DATA_SETS: Record<DataSet, { label: string; tickets: ProtoTicket[] }> = {
  demo: { label: `Demo (${FIXTURE_TICKETS.length} tickets, ${countRuns(FIXTURE_TICKETS)} runs)`, tickets: FIXTURE_TICKETS },
  many: { label: `Many (${MANY_TICKETS.length} tickets, ${countRuns(MANY_TICKETS)} runs)`, tickets: MANY_TICKETS },
};

/** The prototype screen. `variant` and `data` come from the URL. Without `onData`, the data switch is hidden. */
export function TicketPrototype({
  variant,
  onVariant,
  data = "demo",
  onData,
}: {
  variant: string;
  onVariant: (key: string) => void;
  data?: DataSet;
  onData?: (data: DataSet) => void;
}) {
  const found = VARIANTS.findIndex((v) => v.key === variant);
  const index = found < 0 ? 0 : found;
  const { Component, key } = variantAt(index);
  const set = DATA_SETS[data];
  return (
    <>
      <PageHeader title="Tickets (prototype)" />
      <div className="px-6 py-4 pb-24">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <p className="text-xs font-medium text-amber-400">
            PROTOTYPE: variant {key}, {set.tickets.length} tickets, {countRuns(set.tickets)} runs. Not for main.
          </p>
          {onData && (
            <div role="group" aria-label="Data set" className="inline-flex rounded-md border p-0.5 text-xs">
              {(Object.keys(DATA_SETS) as DataSet[]).map((d) => (
                <button
                  key={d}
                  type="button"
                  aria-pressed={d === data}
                  onClick={() => onData(d)}
                  className={cn("rounded px-2.5 py-1", d === data ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground")}
                >
                  {DATA_SETS[d].label}
                </button>
              ))}
            </div>
          )}
        </div>
        <Component tickets={set.tickets} />
      </div>
      <Switcher index={index} onChange={onVariant} />
    </>
  );
}
