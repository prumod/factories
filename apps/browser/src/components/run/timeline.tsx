/**
 * The run's swimlane timeline, hand-made: a time axis, then one group row per phase the run entered,
 * with one bar per stay placed as a percentage of the run's length. A phase still going ends at now.
 * Every row is a Lane (label column + time lane) and every stay a Bar, so later lanes (agents, the
 * workspace) can sit under a phase's group row with the same frame and bars.
 */
import type { AgentLane, AgentTry, RunDetail, RunEnd, RunStateClass, TimelinePhase, WorkspaceEvent } from "@factory/api";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { ScrollArea, ScrollAreaContent, ScrollAreaScrollbar, ScrollAreaThumb, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { useQueries } from "@tanstack/react-query";
import { scaleUtc } from "d3-scale";
import { ChevronRight, CircleX, GitCommitHorizontal, GitPullRequest, Hourglass } from "lucide-react";
import { createContext, Fragment, useContext, useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";

import { phaseLook, TRY_RESULTS, type PhaseLook } from "@/components/run/phases";
import { transcriptQuery, useTranscript } from "@/components/run/use-transcript";
import { position, startsSubagent, subagentName, subagentType, text, toolSummary, type Normalised, type ToolCall } from "@/lib/transcript";
import { RUN_STATE_CLASSES } from "@/components/run-state";
import { duration, startTime } from "@/lib/format";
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
const TimelineContext = createContext<{ axis: Axis; now: number; runId: string } | null>(null);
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
    <span className="block min-w-0">
      <span className={cn("block truncate text-sm font-medium", className)}>{title}</span>
      <span className="block truncate font-mono text-[11px] text-muted-foreground">{code}</span>
    </span>
  );
}

/** Where a stretch of time from `from` to `to` (null: up to now) sits on the axis, in percent. */
function useSpan(from: string, to: string | null) {
  const { axis, now } = useTimeline();
  const start = Date.parse(from);
  const end = to ? Date.parse(to) : now;
  const left = axis.x(start);
  return { start, end, left, width: axis.x(end) - left };
}

/** One tick per tool call over a bar from `from` to `to`, at `at(call)` (0 to 1) along it. */
function Ticks({ name, from, to, calls, at }: { name: string; from: string; to: string | null; calls: ToolCall[]; at: (call: ToolCall) => number }) {
  const { left, width } = useSpan(from, to);
  if (calls.length === 0) return null;
  return (
    <ol aria-label={`${name} tool calls`} className="pointer-events-none absolute inset-y-1" style={{ left: `${left}%`, width: `${width}%` }}>
      {calls.map((call) => (
        <li
          key={call.id}
          aria-label={`${call.name}: ${toolSummary(call)}`}
          className={cn("absolute bottom-0 h-2 w-px", call.result?.isError ? "bg-red-300" : "bg-foreground/60")}
          style={{ left: `calc(${at(call) * 100}% - ${at(call)}px)` }}
        />
      ))}
    </ol>
  );
}

/** The ticks of the calls a try's agent made itself; its subagents' calls tick on their own lanes. */
function ToolTicks({ name, t }: { name: string; t: AgentTry }) {
  const { runId } = useTimeline();
  const { normalised: n } = useTranscript(runId, t);
  if (!n) return null;
  const calls = n.events.filter((e): e is ToolCall => e.kind === "tool");
  return <Ticks name={name} from={t.startedAt} to={t.endedAt} calls={calls} at={(call) => position(n, call.line)} />;
}

/**
 * A stretch of time on a lane, from `from` to `to` (ISO 8601; null: still going, so up to now),
 * labelled with its duration: inside the bar when the label fits, right beside it when not.
 */
function Bar({
  name,
  from,
  to,
  look,
  wait,
  failed,
  tooltip,
  id,
  current,
  onClick,
}: {
  name: string;
  from: string;
  to: string | null;
  look: Pick<PhaseLook, "bar">;
  wait: boolean;
  failed?: boolean;
  tooltip: ReactNode;
  id?: string;
  current?: boolean;
  onClick?: () => void;
}) {
  const { start, end, left, width } = useSpan(from, to);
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
        id={id}
        aria-label={`${name}, ${wait ? "waiting on a human, " : ""}${text}`}
        data-start={from}
        data-end={to ?? undefined}
        aria-current={current ? "true" : undefined}
        onClick={onClick}
        className={cn(
          "absolute inset-y-0 h-auto min-w-0.5 rounded-md border p-0 text-xs font-normal tabular-nums",
          look.bar,
          wait && "bg-wait border-dashed",
          !to && "border-r-2",
          "aria-[current=true]:ring-2 aria-[current=true]:ring-foreground/70",
        )}
        style={{ left: `${left}%`, width: `${width}%` }}
      >
        <span className={cn("absolute inset-y-0 flex items-center whitespace-nowrap", inside ? "left-0 px-1" : "left-full pl-1.5 text-muted-foreground")}>
          <span ref={content} className="flex items-center gap-1">
            {wait && <Hourglass aria-hidden className="size-3 shrink-0" />}
            {failed && <CircleX aria-hidden className="size-3 shrink-0" />}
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

/** A subagent's run inside a try: from where its call stands in the try's transcript, for the length Claude Code recorded, else up to its answer. */
interface SubagentRun {
  call: ToolCall;
  tryId: string;
  from: string;
  to: string;
  /** Where line `line` of the transcript stands along the subagent's bar, from 0 to 1. */
  at: (line: number) => number;
}

function subagentRuns(t: AgentTry, n: Normalised | null | undefined, now: number): SubagentRun[] {
  if (!n) return [];
  const start = Date.parse(t.startedAt);
  const end = t.endedAt ? Date.parse(t.endedAt) : now;
  const time = (line: number) => start + (end - start) * position(n, line);
  return n.events
    .filter((e): e is ToolCall => e.kind === "tool" && startsSubagent(e))
    .map((call) => {
      const from = time(call.line);
      const to = call.durationMs !== null ? Math.min(from + call.durationMs, end) : call.result ? time(call.result.line) : end;
      const last = call.result?.line ?? n.lineCount - 1;
      return { call, tryId: t.id, from: new Date(from).toISOString(), to: new Date(to).toISOString(), at: (line) => (line - call.line) / Math.max(last - call.line, 1) };
    });
}

/** One sub-lane per subagent the agent started, under the agent's own lane, oldest first. */
function SubagentLanes({ lane, onSelect }: { lane: AgentLane; onSelect: (id: string) => void }) {
  const { runId, now } = useTimeline();
  const transcripts = useQueries({ queries: lane.tries.map((t) => transcriptQuery(runId, t)) });
  const runs = lane.tries.flatMap((t, i) => subagentRuns(t, transcripts[i]?.data?.normalised, now));
  return runs.map((run) => {
    const name = subagentName(run.call);
    return (
      <div key={run.call.id} role="group" aria-label={`${name}, subagent of ${lane.agent}`}>
        <Lane label={<LaneLabel title={subagentType(run.call)} code={text(run.call.input.description) || `subagent of ${lane.agent}`} className="pl-4 font-normal text-violet-200" />}>
          <Bar
            name={name}
            from={run.from}
            to={run.to}
            look={{ bar: run.call.result?.isError ? (TRY_RESULTS.failed.bar ?? "") : "border-violet-400/50 bg-violet-500/25 text-violet-100" }}
            failed={run.call.result?.isError}
            wait={false}
            onClick={() => onSelect(run.tryId)}
            tooltip={<div className="mt-1 text-muted-foreground">Started by {lane.agent}</div>}
          />
          <Ticks name={name} from={run.from} to={run.to} calls={run.call.activity.filter((e): e is ToolCall => e.kind === "tool")} at={(call) => run.at(call.line)} />
        </Lane>
      </div>
    );
  });
}

function AgentLaneRow({ lane, look, selected, onSelect }: { lane: AgentLane; look: PhaseLook } & TrySelection) {
  const models = lane.models.length > 0 ? lane.models.join(", ") : "model unknown";
  return (
    <>
    <div role="group" aria-label={`${lane.agent}, ${models}`}>
      <Lane label={<LaneLabel title={lane.agent} code={models} className="font-normal" />}>
        {lane.tries.map((t) => {
          const result = TRY_RESULTS[t.result];
          return (
            <Fragment key={t.id}>
            <Bar
              name={`${lane.agent} try ${t.position}${result.word ? `, ${result.word}` : ""}`}
              from={t.startedAt}
              to={t.endedAt}
              look={result.bar ? { bar: result.bar } : look}
              failed={result.failed}
              wait={false}
              id={tryBarId(t.id)}
              current={t.id === selected}
              onClick={() => onSelect(t.id)}
              tooltip={<div className={cn("mt-1", result.tone)}>{result.label}</div>}
            />
            <ToolTicks name={`${lane.agent} try ${t.position}`} t={t} />
            </Fragment>
          );
        })}
      </Lane>
    </div>
    <SubagentLanes lane={lane} onSelect={onSelect} />
    </>
  );
}

function PhaseGroup({ phase, selected, onSelect }: { phase: TimelinePhase } & TrySelection) {
  const look = phaseLook(phase);
  const [open, setOpen] = useState(() => phase.agents.some((lane) => lane.tries.some((t) => t.id === selected)));
  const title = <LaneLabel title={look.label} code={phase.state} />;
  return (
    <li aria-label={look.label}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <Lane
          label={
            phase.agents.length > 0 ? (
              <CollapsibleTrigger aria-label={`${look.label} agents`} className="-ml-1 flex w-full items-start gap-1 rounded text-left hover:bg-accent/50">
                <ChevronRight aria-hidden className={cn("mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
                {title}
              </CollapsibleTrigger>
            ) : (
              <span className="flex gap-1">
                <span aria-hidden className="size-4 shrink-0" />
                {title}
              </span>
            )
          }
        >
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
        <CollapsiblePanel>
          {phase.agents.map((lane) => (
            <AgentLaneRow key={lane.agent} lane={lane} look={look} selected={selected} onSelect={onSelect} />
          ))}
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}

function Marker({ at, label, href, className, children, ...trigger }: { at: string; label: string; href?: string; className?: string; children: ReactNode } & HTMLAttributes<HTMLElement>) {
  const { axis } = useTimeline();
  // A tooltip trigger rendering a Marker hands its handlers and ref down through `trigger`.
  const props = {
    ...trigger,
    "aria-label": label,
    "data-at": at,
    className: cn("absolute top-1/2 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-current/40 bg-card", className),
    style: { left: `${axis.x(Date.parse(at))}%` },
  };
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" {...props}>
      {children}
    </a>
  ) : (
    <span role="img" {...props}>
      {children}
    </span>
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
        <Marker at={end.at} label={label} className={tone}>
          <Icon aria-hidden className="size-3.5" />
        </Marker>
      </Lane>
    </div>
  );
}

function WorkspaceMarker({ event }: { event: WorkspaceEvent }) {
  const push = event.kind === "push";
  const label = push ? `Push ${event.sha.slice(0, 12)} to ${event.branch}` : `PR #${event.number} opened`;
  const Icon = push ? GitCommitHorizontal : GitPullRequest;
  return (
    <Tooltip>
      <TooltipTrigger
        render={(props) => (
          <Marker {...props} at={event.at} label={label} href={event.url} className={push ? "text-sky-300" : "text-emerald-300"}>
            <Icon aria-hidden className="size-3.5" />
          </Marker>
        )}
      />
      <TooltipContent side="top" sideOffset={6} className="max-w-xs rounded-md border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
        <div className="font-medium">{label}</div>
        <div className="mt-1 text-muted-foreground">{startTime(event.at)}</div>
      </TooltipContent>
    </Tooltip>
  );
}

function WorkspaceRow({ events }: { events: WorkspaceEvent[] }) {
  return (
    <div role="group" aria-label="Workspace">
      <Lane label={<LaneLabel title="Workspace" code="pushes, PR" />}>
        {events.length === 0 && <p className="absolute inset-y-0 flex items-center text-xs text-muted-foreground">No pushes yet</p>}
        {events.map((e) => (
          <WorkspaceMarker key={e.kind === "push" ? e.sha : `pr ${e.number}`} event={e} />
        ))}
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

export const tryBarId = (stepId: string) => `try-bar-${stepId}`;

interface TrySelection {
  selected: string | undefined;
  onSelect: (id: string) => void;
}

export function Timeline({ run, now, selected, onSelect }: { run: RunDetail; now: number } & TrySelection) {
  const axis = timeAxis(run.startedAt, run.endedAt ? Date.parse(run.endedAt) : now);
  return (
    <section aria-label="Timeline" className="px-6 py-5">
      <h2 className="mb-3 text-sm font-semibold">Timeline</h2>
      <TimelineContext.Provider value={{ axis, now, runId: run.id }}>
        <ScrollArea className="rounded-lg border bg-card text-base">
          <ScrollAreaViewport>
            <ScrollAreaContent className="min-w-[720px] p-0">
              <AxisRow />
              <ol aria-label="Phases">
                {run.phases.map((phase) => (
                  <PhaseGroup key={phase.state} phase={phase} selected={selected} onSelect={onSelect} />
                ))}
              </ol>
              <WorkspaceRow events={run.workspace} />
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
