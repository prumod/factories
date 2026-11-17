/**
 * The run's swimlane timeline, hand-made: a time axis, then one group row per phase the run entered,
 * with one bar per stay placed as a percentage of the run's length. A phase still going ends at now.
 * Each group row is a header plus its lanes; today it has one lane, the phase's own.
 */
import type { RunDetail, RunEnd, TimelinePhase } from "@factory/api";
import { scaleUtc } from "d3-scale";
import { Hourglass, OctagonAlert, XCircle } from "lucide-react";

import { phaseLook } from "@/components/run/phases";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { duration } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Width of the phase labels' column. */
const LABELS = "w-44 shrink-0";
/** A bar narrower than this (percent of the axis) puts its duration beside itself. */
const LABEL_INSIDE_MIN = 8;

/** "0", "45s", "2m", "1h 30m": an offset on the axis. */
function tickLabel(ms: number): string {
  if (ms === 0) return "0";
  const s = Math.round(ms / 1000);
  const parts: [number, string][] = [
    [Math.floor(s / 86400), "d"],
    [Math.floor((s % 86400) / 3600), "h"],
    [Math.floor((s % 3600) / 60), "m"],
    [s % 60, "s"],
  ];
  return parts
    .filter(([n]) => n > 0)
    .slice(0, 2)
    .map(([n, unit]) => `${n}${unit}`)
    .join(" ");
}

interface Axis {
  start: number;
  end: number;
  /** Percent of the axis's width at time `t` (ms since the epoch). */
  x: (t: number) => number;
  ticks: number[];
}

function axis(startedAt: string, end: number): Axis {
  const start = Date.parse(startedAt);
  const length = Math.max(end - start, 1000);
  // Offsets as UTC dates from the epoch: d3 then picks ticks at round minutes, hours and days.
  const scale = scaleUtc()
    .domain([new Date(0), new Date(length)])
    .range([0, 100]);
  return { start, end: start + length, x: (t) => scale(new Date(t - start)), ticks: scale.ticks(6).map((d) => d.getTime()) };
}

function GridLines({ ax }: { ax: Axis }) {
  return ax.ticks.map((t) => <div key={t} aria-hidden className="absolute inset-y-0 border-l border-dashed border-border/60" style={{ left: `${ax.x(ax.start + t)}%` }} />);
}

function PhaseGroup({ phase, ax, now }: { phase: TimelinePhase; ax: Axis; now: number }) {
  const look = phaseLook(phase.state);
  return (
    <li aria-label={look.label} className="flex border-t">
      <div className={cn(LABELS, "px-4 py-2.5")}>
        <div className="text-sm font-medium">{look.label}</div>
        <div className="font-mono text-[11px] text-muted-foreground">{phase.state}</div>
      </div>
      <div data-testid="lane" className="relative my-2 mr-24 h-10 flex-1">
        <GridLines ax={ax} />
        {phase.stays.map((stay) => {
          const from = Date.parse(stay.startedAt);
          const to = stay.endedAt ? Date.parse(stay.endedAt) : now;
          const left = ax.x(from);
          const width = ax.x(to) - left;
          const text = duration(to - from);
          const inside = width >= LABEL_INSIDE_MIN;
          const wait = phase.kind === "wait";
          return (
            <div key={stay.startedAt}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={`${look.label}, ${wait ? "waiting on a human, " : ""}${text}`}
                    data-start={stay.startedAt}
                    data-end={stay.endedAt ?? undefined}
                    className={cn(
                      "absolute inset-y-0 min-w-0.5 overflow-hidden rounded-md border text-left text-xs tabular-nums",
                      inside && "px-2",
                      look.bar,
                      wait && "bg-wait border-dashed",
                      !stay.endedAt && "border-r-2",
                    )}
                    style={{ left: `${left}%`, width: `${width}%` }}
                  >
                    {inside && (
                      <span className="flex items-center gap-1.5">
                        {wait && <Hourglass aria-hidden className="size-3 shrink-0" />}
                        {text}
                      </span>
                    )}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  <div className="flex items-center justify-between gap-4">
                    <span className="font-medium">{look.label}</span>
                    <span className="tabular-nums text-muted-foreground">{text}</span>
                  </div>
                  {wait && <div className="mt-1 text-amber-300">Waiting on a human</div>}
                  {stay.reason && <div className="mt-1 text-muted-foreground">{stay.reason}</div>}
                  {stay.attempt !== null && <div className="mt-1 text-muted-foreground">Attempt {stay.attempt}</div>}
                </TooltipContent>
              </Tooltip>
              {!inside && (
                <span className="absolute inset-y-0 flex items-center pl-1.5 text-xs whitespace-nowrap text-muted-foreground tabular-nums" style={{ left: `${left + width}%` }}>
                  {text}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </li>
  );
}

/** The terminal state as the timeline's last row: a marker at the moment the run ended, its reason beside it. */
function EndRow({ end, ax }: { end: RunEnd; ax: Axis }) {
  const escalated = end.state === "ESCALATED";
  const label = escalated ? "Escalated" : "Rejected";
  const Icon = escalated ? OctagonAlert : XCircle;
  const tone = escalated ? "text-red-400" : "text-zinc-400";
  const x = ax.x(Date.parse(end.at));
  return (
    <div role="group" aria-label="End" className="flex border-t">
      <div className={cn(LABELS, "px-4 py-2.5")}>
        <div className={cn("text-sm font-medium", tone)}>{label}</div>
        <div className="font-mono text-[11px] text-muted-foreground">{end.state}</div>
      </div>
      <div className="relative my-2 mr-24 h-10 flex-1">
        <GridLines ax={ax} />
        {end.reason && (
          <p className="absolute inset-y-0 flex max-w-[70%] items-center justify-end pr-4 text-right text-xs text-muted-foreground" style={{ right: `${100 - x}%` }}>
            <span className="line-clamp-2">{end.reason}</span>
          </p>
        )}
        <span
          role="img"
          aria-label={label}
          data-at={end.at}
          className={cn(
            "absolute top-1/2 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border bg-card",
            tone,
            escalated ? "border-red-400/50" : "border-zinc-400/50",
          )}
          style={{ left: `${x}%` }}
        >
          <Icon aria-hidden className="size-3.5" />
        </span>
      </div>
    </div>
  );
}

export function Timeline({ run, now }: { run: RunDetail; now: number }) {
  const ax = axis(run.startedAt, run.endedAt ? Date.parse(run.endedAt) : now);
  return (
    <section aria-label="Timeline" className="px-6 py-5">
      <h2 className="mb-3 text-sm font-semibold">Timeline</h2>
      {/* Tooltips hold no controls: moving to another bar switches at once instead of keeping a path to the open one. */}
      <TooltipProvider disableHoverableContent>
        <ScrollArea className="rounded-lg border bg-card">
          <div className="min-w-[720px]">
            <div aria-hidden className="flex h-8 items-center">
              <div className={LABELS} />
              <div className="relative mr-24 h-full flex-1">
                {ax.ticks.map((t) => (
                  <span key={t} className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 font-mono text-[11px] text-muted-foreground" style={{ left: `${ax.x(ax.start + t)}%` }}>
                    {tickLabel(t)}
                  </span>
                ))}
              </div>
            </div>
            <ol aria-label="Phases">
              {run.phases.map((phase) => (
                <PhaseGroup key={phase.state} phase={phase} ax={ax} now={now} />
              ))}
            </ol>
            {run.end && <EndRow end={run.end} ax={ax} />}
          </div>
        </ScrollArea>
      </TooltipProvider>
    </section>
  );
}
