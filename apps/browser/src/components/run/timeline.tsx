/**
 * The run's swimlane timeline, hand-made: a time axis, then one group row per phase the run entered,
 * with one bar per stay placed as a percentage of the run's length. A phase still going ends at now.
 * Every row is a Lane (label column + time lane) and every stay a Bar, so later lanes (agents, the
 * workspace) can sit under a phase's group row with the same frame and bars.
 */
import type { RunDetail, RunEnd, RunStateClass, TimelinePhase } from "@factory/api";
import { ScrollArea, ScrollAreaContent, ScrollAreaScrollbar, ScrollAreaThumb, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { scaleUtc } from "d3-scale";
import { Hourglass } from "lucide-react";
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { phaseLook, type PhaseLook } from "@/components/run/phases";
import { RUN_STATE_CLASSES } from "@/components/run-state";
import { duration } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Width of the label column. */
const LABEL_COLUMN = "w-44 shrink-0";
/** A label inside its bar needs this much room around it: padding (px-1 each side) and the borders. */
const LABEL_ROOM_PX = 10;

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
  /** Percent of the axis's width at time `t` (ms since the epoch). */
  x: (t: number) => number;
  /** Offsets from the start (ms) that get a tick. */
  ticks: number[];
}

function timeAxis(startedAt: string, end: number): Axis {
  const start = Date.parse(startedAt);
  const length = Math.max(end - start, 1000);
  // Offsets as UTC dates from the epoch: d3 then picks ticks at round minutes, hours and days.
  const scale = scaleUtc()
    .domain([new Date(0), new Date(length)])
    .range([0, 100]);
  return { start, x: (t) => scale(new Date(t - start)), ticks: scale.ticks(6).map((d) => d.getTime()) };
}

/** What every lane and bar of one timeline shares: the axis and the current time. */
const TimelineContext = createContext<{ axis: Axis; now: number } | null>(null);
function useTimeline() {
  const t = useContext(TimelineContext);
  if (!t) throw new Error("a Lane or Bar outside a Timeline");
  return t;
}

function GridLines() {
  const { axis } = useTimeline();
  return axis.ticks.map((t) => <div key={t} aria-hidden className="absolute inset-y-0 border-l border-dashed border-border/60" style={{ left: `${axis.x(axis.start + t)}%` }} />);
}

/** One row of the timeline: its label on the left, its time lane (with the axis's grid) on the right. */
function Lane({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex border-t">
      <div className={cn(LABEL_COLUMN, "px-4 py-2.5")}>{label}</div>
      <div data-testid="lane" className="relative my-2 mr-24 h-10 flex-1">
        <GridLines />
        {children}
      </div>
    </div>
  );
}

function LaneLabel({ title, code, className }: { title: string; code: string; className?: string }) {
  return (
    <>
      <div className={cn("text-sm font-medium", className)}>{title}</div>
      <div className="font-mono text-[11px] text-muted-foreground">{code}</div>
    </>
  );
}

/**
 * A stretch of time on a lane, from `from` to `to` (ISO 8601; null: still going, so up to now),
 * labelled with its duration: inside the bar when the label fits, right beside it when not.
 */
function Bar({ name, from, to, look, wait, tooltip }: { name: string; from: string; to: string | null; look: PhaseLook; wait: boolean; tooltip: ReactNode }) {
  const { axis, now } = useTimeline();
  const start = Date.parse(from);
  const end = to ? Date.parse(to) : now;
  const left = axis.x(start);
  const width = axis.x(end) - left;
  const text = duration(end - start);
  const bar = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLSpanElement>(null);
  const [inside, setInside] = useState(true);
  useLayoutEffect(() => {
    const fit = () => bar.current && content.current && setInside(content.current.offsetWidth + LABEL_ROOM_PX <= bar.current.offsetWidth);
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(bar.current!);
    return () => observer.disconnect();
  }, [text]);
  return (
    <Tooltip delay={0}>
      <TooltipTrigger
        ref={bar}
        aria-label={`${name}, ${wait ? "waiting on a human, " : ""}${text}`}
        data-start={from}
        data-end={to ?? undefined}
        className={cn("absolute inset-y-0 h-auto min-w-0.5 rounded-md border p-0 text-xs font-normal tabular-nums", look.bar, wait && "bg-wait border-dashed", !to && "border-r-2")}
        style={{ left: `${left}%`, width: `${width}%` }}
      >
        <span className={cn("absolute inset-y-0 flex items-center whitespace-nowrap", inside ? "left-0 px-1" : "left-full pl-1.5 text-muted-foreground")}>
          <span ref={content} className="flex items-center gap-1">
            {wait && <Hourglass aria-hidden className="size-3 shrink-0" />}
            <span>{text}</span>
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6} className="max-w-xs rounded-md border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
        <div className="flex items-center justify-between gap-4">
          <span className="font-medium">{name}</span>
          <span className="text-muted-foreground tabular-nums">{text}</span>
        </div>
        {wait && <div className="mt-1 text-amber-300">Waiting on a human</div>}
        {tooltip}
      </TooltipContent>
    </Tooltip>
  );
}

/** A phase's group row. Today it holds the phase's own lane; the agents that worked in it will go under it. */
function PhaseGroup({ phase }: { phase: TimelinePhase }) {
  const look = phaseLook(phase);
  return (
    <li aria-label={look.label}>
      <Lane label={<LaneLabel title={look.label} code={phase.state} />}>
        {phase.stays.map((stay) => (
          <Bar
            key={stay.startedAt}
            name={look.label}
            from={stay.startedAt}
            to={stay.endedAt}
            look={look}
            wait={phase.kind === "wait"}
            tooltip={
              <>
                {stay.reason && <div className="mt-1 text-muted-foreground">{stay.reason}</div>}
                {stay.attempt !== null && <div className="mt-1 text-muted-foreground">Attempt {stay.attempt}</div>}
              </>
            }
          />
        ))}
      </Lane>
    </li>
  );
}

/** The terminal state as the timeline's last row: a marker at the moment the run ended, its reason beside it. */
function EndRow({ end, stateClass }: { end: RunEnd; stateClass: RunStateClass }) {
  const { axis } = useTimeline();
  const { label, icon: Icon, tone } = RUN_STATE_CLASSES[stateClass];
  const x = axis.x(Date.parse(end.at));
  return (
    <div role="group" aria-label="End">
      <Lane label={<LaneLabel title={label} code={end.state} className={cn("w-fit rounded px-1", tone)} />}>
        {end.reason && (
          <p className="absolute inset-y-0 flex max-w-[70%] items-center justify-end pr-4 text-right text-xs text-muted-foreground" style={{ right: `${100 - x}%` }}>
            <span className="line-clamp-2">{end.reason}</span>
          </p>
        )}
        <span
          role="img"
          aria-label={label}
          data-at={end.at}
          className={cn("absolute top-1/2 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-current/40", tone)}
          style={{ left: `${x}%` }}
        >
          <Icon aria-hidden className="size-3.5" />
        </span>
      </Lane>
    </div>
  );
}

/** The ticks over the lanes, in the lanes' frame. */
function AxisRow() {
  const { axis } = useTimeline();
  return (
    <div role="group" aria-label="Time axis" className="flex h-8 items-center">
      <div className={LABEL_COLUMN} />
      <ol className="relative mr-24 h-full flex-1">
        {axis.ticks.map((t) => (
          <li key={t} className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 font-mono text-[11px] text-muted-foreground" style={{ left: `${axis.x(axis.start + t)}%` }}>
            {tickLabel(t)}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function Timeline({ run, now }: { run: RunDetail; now: number }) {
  const axis = timeAxis(run.startedAt, run.endedAt ? Date.parse(run.endedAt) : now);
  return (
    <section aria-label="Timeline" className="px-6 py-5">
      <h2 className="mb-3 text-sm font-semibold">Timeline</h2>
      <TimelineContext.Provider value={{ axis, now }}>
        <ScrollArea className="rounded-lg border bg-card text-base">
          <ScrollAreaViewport>
            <ScrollAreaContent className="min-w-[720px] p-0">
              <AxisRow />
              <ol aria-label="Phases">
                {run.phases.map((phase) => (
                  <PhaseGroup key={phase.state} phase={phase} />
                ))}
              </ol>
              {run.end && <EndRow end={run.end} stateClass={run.stateClass} />}
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollAreaScrollbar orientation="horizontal" className="p-px">
            <ScrollAreaThumb className="bg-border" />
          </ScrollAreaScrollbar>
        </ScrollArea>
      </TimelineContext.Provider>
    </section>
  );
}
