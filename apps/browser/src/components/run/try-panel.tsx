import type { WorkerLane, WorkerTry, RunDetail } from "@factory/api";
import { Button } from "@ui-sdk/react/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { X } from "lucide-react";
import { lazy, Suspense } from "react";
import type { ReactNode } from "react";

import { phaseLook, TRY_RESULTS } from "@/components/run/phases";
import { RawLines } from "@/components/run/raw-lines";
import { useTranscript } from "@/components/run/use-transcript";
import { SignedOut, TooLarge } from "@/lib/api";
import { duration, startTime } from "@/lib/format";
import { cn } from "@/lib/utils";

export interface SelectedTry {
  phase: { state: string; label: string };
  lane: WorkerLane;
  try: WorkerTry;
}

export function findTry(run: RunDetail, id: string | undefined): SelectedTry | null {
  for (const phase of run.phases) {
    for (const lane of phase.workers) {
      const found = lane.tries.find((t) => t.id === id);
      if (found) return { phase: { state: phase.state, label: phaseLook(phase).label }, lane, try: found };
    }
  }
  return null;
}

/** What a try's stored result is, by its content: a verdict, a plan, or any other result. */
const outcomeKind = (outcome: Record<string, unknown>) =>
  "verdict" in outcome ? "Verdict" : "steps" in outcome || "risk" in outcome ? "Plan" : "Result";

const text = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : null);

function Outcome({ outcome }: { outcome: Record<string, unknown> }) {
  const verdict = text(outcome.verdict);
  const headline = text(outcome.summary) ?? text(outcome.reason);
  return (
    <div className="space-y-2">
      {verdict && (
        <p className={cn("text-sm font-medium", verdict === "pass" ? "text-emerald-300" : "text-red-300")}>
          {verdict === "pass" ? "Passed" : "Did not pass"}{" "}
          <span className="font-mono text-xs text-muted-foreground">verdict: {verdict}</span>
        </p>
      )}
      {headline && <p className="text-sm">{headline}</p>}
      <pre className="max-h-96 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">
        {JSON.stringify(outcome, null, 2)}
      </pre>
    </div>
  );
}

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
  const result = TRY_RESULTS[t.result];
  const ms = (t.endedAt ? Date.parse(t.endedAt) : now) - Date.parse(t.startedAt);
  return (
    <dl className="grid grid-cols-2 gap-x-8 gap-y-4 sm:grid-cols-4">
      <Field term="Status">
        <span className={result.tone}>{result.label}</span>{" "}
        <span className="font-mono text-xs text-muted-foreground">{t.status}</span>
      </Field>
      <Field term="Duration">
        <span className="tabular-nums">{duration(ms)}</span>
      </Field>
      <Field term="Worker">{lane.worker}</Field>
      <Field term="Model">
        <span className="font-mono text-xs">{t.model ?? "unknown"}</span>
      </Field>
      {t.reattaches.length > 0 && (
        <Field term="History" wide>
          <ul aria-label="History" className="space-y-1">
            {t.reattaches.map((at, index) => (
              <li key={`${at}-${index}`}>
                Orchestrator restart at <time dateTime={at}>{startTime(at)}</time>; re-attached
              </li>
            ))}
          </ul>
        </Field>
      )}
      {t.outcome !== null && typeof t.outcome === "object" && (
        <Field term={outcomeKind(t.outcome as Record<string, unknown>)} wide>
          <Outcome outcome={t.outcome as Record<string, unknown>} />
        </Field>
      )}
      {t.error && (
        <Field term="Error" wide>
          <pre className="max-h-96 overflow-auto rounded-md border border-red-400/30 bg-red-500/10 p-3 font-mono text-xs whitespace-pre-wrap text-red-200">
            {t.error}
          </pre>
        </Field>
      )}
    </dl>
  );
}

// Markdown, diffs and highlighting load with the Transcript tab, not with the run page.
const TranscriptEvents = lazy(() =>
  import("@/components/run/transcript-view").then((m) => ({ default: m.TranscriptEvents })),
);

function TranscriptState({ query, ended }: { query: ReturnType<typeof useTranscript>; ended: boolean }) {
  const say = (text: string) => <p className="py-6 text-center text-sm text-muted-foreground">{text}</p>;
  if (query.error instanceof TooLarge || query.error instanceof SignedOut) return say(query.error.message);
  if ((query.error || query.failureCount > 0) && !query.data)
    return say(
      query.failureCount > 0 || !ended
        ? "The transcript could not be loaded. Retrying…"
        : "The transcript could not be loaded.",
    );
  if (!query.data) return say("Loading the transcript…");
  return say(
    ended
      ? "No transcript: this try stored none, so it stopped before Claude Code ran."
      : "No transcript yet: a try's transcript is stored when the try ends.",
  );
}

function TranscriptTab({ runId, selected }: { runId: string; selected: SelectedTry }) {
  const query = useTranscript(runId, selected.try);
  const stderr = query.data?.stderr;
  return (
    <div className="space-y-4">
      {query.data && query.data.lineCount > 0 ? (
        <Suspense fallback={<p className="py-6 text-center text-sm text-muted-foreground">Loading the transcript…</p>}>
          <TranscriptEvents events={query.data.events} />
        </Suspense>
      ) : (
        <TranscriptState query={query} ended={selected.try.endedAt !== null} />
      )}
      {stderr && (
        <section aria-label="stderr">
          <h3 className="mb-2 text-xs font-medium text-muted-foreground">stderr</h3>
          <pre className="max-h-96 overflow-auto rounded-md border border-amber-400/30 bg-amber-500/10 p-3 font-mono text-xs whitespace-pre-wrap text-amber-100">
            {stderr}
          </pre>
        </section>
      )}
    </div>
  );
}

function RawTab({ runId, selected }: { runId: string; selected: SelectedTry }) {
  const query = useTranscript(runId, selected.try);
  return query.data?.transcript && query.data.lineCount > 0 ? (
    <RawLines text={query.data.transcript} />
  ) : (
    <TranscriptState query={query} ended={selected.try.endedAt !== null} />
  );
}

export function TryPanel({
  runId,
  selected,
  now,
  onClose,
}: {
  runId: string;
  selected: SelectedTry;
  now: number;
  onClose: () => void;
}) {
  return (
    <section aria-label="Try" className="px-6 pb-8">
      <div className="mb-3 flex items-center justify-between gap-4">
        <h2 className="text-sm font-semibold">
          {selected.lane.worker} try {selected.try.position}{" "}
          <span className="font-normal text-muted-foreground">· {selected.phase.label}</span>
        </h2>
        <Button
          data-variant="ghost"
          aria-label="Close try"
          onClick={onClose}
          className="text-muted-foreground hover:text-accent-foreground"
        >
          <X aria-hidden />
        </Button>
      </div>
      <Tabs defaultValue="summary" className="rounded-lg border bg-card p-4">
        <TabsList aria-label="Try views" className="mb-4">
          <TabsTab value="summary">Summary</TabsTab>
          <TabsTab value="transcript">Transcript</TabsTab>
          <TabsTab value="raw">Raw</TabsTab>
        </TabsList>
        <TabsPanel value="summary">
          <Summary selected={selected} now={now} />
        </TabsPanel>
        <TabsPanel value="transcript">
          <TranscriptTab runId={runId} selected={selected} />
        </TabsPanel>
        <TabsPanel value="raw">
          <RawTab runId={runId} selected={selected} />
        </TabsPanel>
      </Tabs>
    </section>
  );
}
