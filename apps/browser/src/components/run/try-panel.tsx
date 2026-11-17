/** The selected try's panel under the timeline. Summary only for now; Transcript and Raw come later. */
import type { AgentLane, AgentTry, RunDetail, TryResult } from "@factory/api";
import { Button } from "@ui-sdk/react/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { X } from "lucide-react";
import type { ReactNode } from "react";

import { phaseLook } from "@/components/run/phases";
import { duration } from "@/lib/format";
import { cn } from "@/lib/utils";

/** A try with the lane it sits in: its agent, its model and its number in the lane. */
export interface SelectedTry {
  phase: string;
  lane: AgentLane;
  /** 1 for the lane's first try. */
  number: number;
  try: AgentTry;
}

/** The try with step id `id` among the run's agent lanes; null when the run has none (any more). */
export function findTry(run: RunDetail, id: string | undefined): SelectedTry | null {
  if (!id) return null;
  for (const phase of run.phases) {
    for (const lane of phase.agents) {
      const i = lane.tries.findIndex((t) => t.id === id);
      if (i >= 0) return { phase: phaseLook(phase).label, lane, number: i + 1, try: lane.tries[i]! };
    }
  }
  return null;
}

const RESULT: Record<TryResult, { label: string; tone: string }> = {
  queued: { label: "Not started", tone: "text-muted-foreground" },
  running: { label: "Running", tone: "text-sky-300" },
  succeeded: { label: "Succeeded", tone: "text-emerald-300" },
  rejected: { label: "Rejected", tone: "text-red-300" },
  failed: { label: "Failed", tone: "text-red-300" },
  interrupted: { label: "Interrupted", tone: "text-zinc-400" },
};

function Field({ term, wide, children }: { term: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={cn("min-w-0", wide && "col-span-full")}>
      <dt className="text-xs text-muted-foreground">{term}</dt>
      <dd className="mt-1 min-w-0 text-sm">{children}</dd>
    </div>
  );
}

function Summary({ selected, now }: { selected: SelectedTry; now: number }) {
  const { lane, try: t } = selected;
  const result = RESULT[t.result];
  const ms = (t.endedAt ? Date.parse(t.endedAt) : now) - Date.parse(t.startedAt);
  return (
    <dl className="grid grid-cols-2 gap-x-8 gap-y-4 sm:grid-cols-4">
      <Field term="Status">
        <span className={result.tone}>{result.label}</span> <span className="font-mono text-xs text-muted-foreground">{t.status}</span>
      </Field>
      <Field term="Duration">
        <span className="tabular-nums">{duration(ms)}</span>
      </Field>
      <Field term="Agent">{lane.agent}</Field>
      <Field term="Model">
        <span className="font-mono text-xs">{lane.model ?? "unknown"}</span>
      </Field>
      {t.outcome !== null && (
        <Field term="Outcome" wide>
          <pre className="max-h-96 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">{JSON.stringify(t.outcome, null, 2)}</pre>
        </Field>
      )}
      {t.error && (
        <Field term="Error" wide>
          <pre className="max-h-96 overflow-auto rounded-md border border-red-400/30 bg-red-500/10 p-3 font-mono text-xs whitespace-pre-wrap text-red-200">{t.error}</pre>
        </Field>
      )}
    </dl>
  );
}

export function TryPanel({ selected, now, onClose }: { selected: SelectedTry; now: number; onClose: () => void }) {
  return (
    <section aria-label="Try" className="px-6 pb-8">
      <div className="mb-3 flex items-center justify-between gap-4">
        <h2 className="text-sm font-semibold">
          {selected.lane.agent} try {selected.number} <span className="font-normal text-muted-foreground">· {selected.phase}</span>
        </h2>
        <Button aria-label="Close try" onClick={onClose} className="rounded-md border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground">
          <X aria-hidden />
        </Button>
      </div>
      <Tabs defaultValue="summary" className="rounded-lg border bg-card p-4">
        <TabsList aria-label="Try views" className="mb-4">
          <TabsTab value="summary">Summary</TabsTab>
        </TabsList>
        <TabsPanel value="summary">
          <Summary selected={selected} now={now} />
        </TabsPanel>
      </Tabs>
    </section>
  );
}
