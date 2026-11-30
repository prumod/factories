/**
 * The run's swimlane timeline, hand-made: a time axis, then one group row per phase the run entered,
 * with one bar per stay placed as a percentage of the run's length. A phase still going ends at now.
 * Every row is a Lane (label column + time lane) and every stay a Bar, so later lanes (Workers, the
 * workspace) can sit under a phase's group row with the same frame and bars.
 */
import type {
  WorkerLane,
  WorkerTry,
  RunDetail,
  RunEnd,
  RunStateClass,
  SubagentRun,
  TimelinePhase,
  ToolTick,
  WorkspaceEvent,
} from "@factory/api";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaScrollbar,
  ScrollAreaThumb,
  ScrollAreaViewport,
} from "@ui-sdk/react/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { scaleUtc } from "d3-scale";
import { Button } from "@ui-sdk/react/button";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { Check, CircleX, GitCommitHorizontal, GitPullRequest, Hourglass, RotateCcw, Rewind } from "lucide-react";
import { createContext, Fragment, useContext, useLayoutEffect, useRef, useState } from "react";
import type { HTMLAttributes, ReactNode } from "react";

import { Chevron } from "@/components/chevron";
import { phaseLook, TRY_RESULTS } from "@/components/run/phases";
import type { PhaseLook } from "@/components/run/phases";
import { useStepControls } from "@/components/run/run-controls";
import type { StepControls } from "@/components/run/run-controls";
import { RUN_STATE_CLASSES } from "@/components/run-state";
import { duration, startTime, subagentName } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Width of the label column. */
const LABEL_COLUMN = "w-44 shrink-0";
/** A label inside its bar needs this much room around it: padding (px-1 each side) and the borders. */
const LABEL_ROOM_PX = 10;

/** "0", "45s", "2m", "1h 30m": an offset on the axis. */
function tickLabel(ms: number): string {
  if (ms === 0) return "0";
  const s = Math.round(ms / 1000);
  const parts: Array<[number, string]> = [
    [Math.floor(s / 86_400), "d"],
    [Math.floor((s % 86_400) / 3600), "h"],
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
  ticks: Array<number>;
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
  return axis.ticks.map((t) => (
    <div
      key={t}
      aria-hidden
      className="absolute inset-y-0 border-l border-dashed border-border/60"
      style={{ left: `${axis.x(axis.start + t)}%` }}
    />
  ));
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

function LaneLabel({
  title,
  code,
  group,
  gate,
  className,
}: {
  title: string;
  code: string;
  group?: string | null;
  gate?: boolean;
  className?: string;
}) {
  return (
    <span className="block min-w-0">
      <span className={cn("flex items-center gap-1.5 text-sm font-medium", className)}>
        {group && (
          <span
            data-slot="stage-group"
            className="shrink-0 rounded border border-border px-1 font-mono text-[10px] font-normal leading-4 text-muted-foreground"
          >
            {group}
          </span>
        )}
        {gate && (
          <span
            data-slot="stage-gate"
            className="shrink-0 rounded border border-amber-400/60 px-1 font-mono text-[10px] font-normal leading-4 text-amber-200"
          >
            gate
          </span>
        )}
        <span className="truncate">{title}</span>
      </span>
      <span className="block truncate font-mono text-[11px] text-muted-foreground">{code}</span>
    </span>
  );
}

function useSpan(from: string, to: string | null) {
  const { axis, now } = useTimeline();
  const start = Date.parse(from);
  const end = to ? Date.parse(to) : now;
  const left = axis.x(start);
  return { start, end, left, width: axis.x(end) - left };
}

// The calls of one bar as ticks, each where its line stands between the bar's first line and its last.
function Ticks({
  name,
  from,
  to,
  calls,
  first,
  last,
}: {
  name: string;
  from: string;
  to: string | null;
  calls: Array<ToolTick>;
  first: number;
  last: number;
}) {
  const { left, width } = useSpan(from, to);
  if (calls.length === 0) return null;
  const at = (line: number) => (line - first) / Math.max(last - first, 1);
  return (
    <ol
      aria-label={`${name} tool calls`}
      className="pointer-events-none absolute inset-y-1"
      style={{ left: `${left}%`, width: `${width}%` }}
    >
      {calls.map((call) => (
        <li
          key={call.line}
          aria-label={call.label}
          className={cn("absolute bottom-0 h-2 w-px", call.failed ? "bg-red-300" : "bg-foreground/60")}
          style={{ left: `calc(${at(call.line) * 100}% - ${at(call.line)}px)` }}
        />
      ))}
    </ol>
  );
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
    const fit = () =>
      bar.current &&
      content.current &&
      setInside(content.current.offsetWidth + LABEL_ROOM_PX <= bar.current.offsetWidth);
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
        data-variant="bar"
        aria-current={current ? "true" : undefined}
        onClick={onClick}
        className={cn(
          "absolute inset-y-0 min-w-0.5 rounded-md border text-xs tabular-nums",
          look.bar,
          wait && "bg-wait border-dashed",
          !to && "border-r-2",
          "aria-[current=true]:ring-2 aria-[current=true]:ring-foreground/70",
        )}
        style={{ left: `${left}%`, width: `${width}%` }}
      >
        <span
          className={cn(
            "absolute inset-y-0 flex items-center whitespace-nowrap",
            inside ? "left-0 px-1" : "left-full pl-1.5 text-muted-foreground",
          )}
        >
          <span ref={content} className="flex items-center gap-1">
            {wait && <Hourglass aria-hidden className="size-3 shrink-0" />}
            {failed && <CircleX aria-hidden className="size-3 shrink-0" />}
            <span>{text}</span>
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>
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

interface SubagentSpan {
  run: SubagentRun;
  tryId: string;
  from: string;
  to: string;
  lastLine: number;
}

// A subagent's bar starts where its call stands in the try's lines and lasts as long as Claude Code
// recorded, else up to its answer's line.
function subagentSpans(t: WorkerTry, now: number): Array<SubagentSpan> {
  const calls = t.toolCalls;
  if (!calls) return [];
  const start = Date.parse(t.startedAt);
  const end = t.endedAt ? Date.parse(t.endedAt) : now;
  const time = (line: number) => start + ((end - start) * line) / Math.max(calls.lines - 1, 1);
  return calls.subagents.map((run) => {
    const from = time(run.line);
    const to =
      run.durationMs !== null ? Math.min(from + run.durationMs, end) : run.endLine !== null ? time(run.endLine) : end;
    return {
      run,
      tryId: t.id,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      lastLine: run.endLine ?? calls.lines - 1,
    };
  });
}

function SubagentLanes({ lane, onSelect }: { lane: WorkerLane; onSelect: (id: string) => void }) {
  const { now } = useTimeline();
  return lane.tries
    .flatMap((t) => subagentSpans(t, now))
    .map(({ run, tryId, from, to, lastLine }) => {
      const name = subagentName(run);
      return (
        <div key={run.id} role="group" aria-label={`${name}, subagent of ${lane.worker}`}>
          <Lane
            label={
              <LaneLabel
                title={run.type}
                code={run.description || `subagent of ${lane.worker}`}
                className="pl-4 font-normal text-violet-200"
              />
            }
          >
            <Bar
              name={name}
              from={from}
              to={to}
              look={{
                bar: run.failed
                  ? (TRY_RESULTS.failed.bar ?? "")
                  : "border-violet-400/70 bg-violet-500/25 text-violet-100",
              }}
              failed={run.failed}
              wait={false}
              onClick={() => onSelect(tryId)}
              tooltip={<div className="mt-1 text-muted-foreground">Started by {lane.worker}</div>}
            />
            <Ticks name={name} from={from} to={to} calls={run.calls} first={run.line} last={lastLine} />
          </Lane>
        </div>
      );
    });
}

function WorkerLaneRow({ lane, look, selected, onSelect }: { lane: WorkerLane; look: PhaseLook } & TrySelection) {
  const models = lane.models.length > 0 ? lane.models.join(", ") : "model unknown";
  return (
    <>
      <div role="group" aria-label={`${lane.worker}, ${models}`}>
        <Lane label={<LaneLabel title={lane.worker} code={models} className="font-normal" />}>
          {lane.tries.map((t) => {
            const result = TRY_RESULTS[t.result];
            return (
              <Fragment key={t.id}>
                <Bar
                  name={`${lane.worker} try ${t.position}${result.word ? `, ${result.word}` : ""}`}
                  from={t.startedAt}
                  to={t.endedAt}
                  look={result.bar ? { bar: result.bar } : look}
                  failed={result.failed}
                  wait={false}
                  id={tryBarId(t.id)}
                  current={t.id === selected}
                  onClick={() => onSelect(t.id)}
                  tooltip={
                    <>
                      <div className="mt-1 text-muted-foreground">{t.model ?? "model unknown"}</div>
                      <div className={cn("mt-1", result.tone)}>{result.label}</div>
                    </>
                  }
                />
                {t.toolCalls && (
                  <Ticks
                    name={`${lane.worker} try ${t.position}`}
                    from={t.startedAt}
                    to={t.endedAt}
                    calls={t.toolCalls.calls}
                    first={0}
                    last={t.toolCalls.lines - 1}
                  />
                )}
              </Fragment>
            );
          })}
        </Lane>
      </div>
      <SubagentLanes lane={lane} onSelect={onSelect} />
    </>
  );
}

/** Rewind and Rerun to a reached step row, with an opt-in Revert branch toggle (off by default). */
function StepButtons({ phase, step, hasBranch }: { phase: TimelinePhase; step: StepControls; hasBranch: boolean }) {
  const look = phaseLook(phase);
  const [revert, setRevert] = useState(false);
  const busy = (action: "rewind" | "rerun") => step.pending?.action === action && step.pending.step === phase.state;
  const effectiveRevert = hasBranch && revert;
  return (
    <div className="mt-1.5 flex flex-col gap-1.5 pl-5">
      <div className="flex gap-1.5">
        <Tooltip>
          <TooltipTrigger
            render={(props) => (
              <Button
                {...props}
                data-variant="outline"
                disabled={step.pending !== null}
                aria-busy={busy("rewind")}
                aria-label={`Rewind to ${look.label}`}
                onClick={() => step.trigger("rewind", phase.state, effectiveRevert)}
                className="h-7 px-2 text-xs"
              >
                <Rewind aria-hidden className="size-3" />
              </Button>
            )}
          />
          <TooltipContent side="top" sideOffset={6}>
            Rewind
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={(props) => (
              <Button
                {...props}
                data-variant="outline"
                disabled={step.pending !== null}
                aria-busy={busy("rerun")}
                aria-label={`Rerun from ${look.label}`}
                onClick={() => step.trigger("rerun", phase.state, effectiveRevert)}
                className="h-7 px-2 text-xs"
              >
                <RotateCcw aria-hidden className="size-3" />
              </Button>
            )}
          />
          <TooltipContent side="top" sideOffset={6}>
            Rerun
          </TooltipContent>
        </Tooltip>
      </div>
      <label
        data-slot="label"
        className={cn(
          "flex items-center gap-1.5 text-xs select-none",
          hasBranch ? "cursor-pointer text-muted-foreground" : "cursor-not-allowed text-muted-foreground/50",
        )}
      >
        <Checkbox
          checked={effectiveRevert}
          disabled={!hasBranch || step.pending !== null}
          onCheckedChange={(checked) => setRevert(checked === true)}
          aria-label={`Revert branch for ${look.label}`}
          className="size-3.5 shrink-0"
        >
          <CheckboxIndicator>
            <Check aria-hidden className="size-3" />
          </CheckboxIndicator>
        </Checkbox>
        <span>Revert branch</span>
      </label>
    </div>
  );
}

function PhaseGroup({
  phase,
  selected,
  onSelect,
  step,
  hasBranch,
}: { phase: TimelinePhase; step: StepControls; hasBranch: boolean } & TrySelection) {
  const look = phaseLook(phase);
  const [open, setOpen] = useState(() => phase.workers.some((lane) => lane.tries.some((t) => t.id === selected)));
  const title = <LaneLabel title={look.title} code={phase.state} group={look.group} gate={phase.gate} />;
  const label =
    phase.workers.length > 0 ? (
      <CollapsibleTrigger aria-label={`${look.label} workers`} className="-ml-1 flex items-start gap-1 rounded">
        <Chevron className="mt-0.5 text-muted-foreground" />
        {title}
      </CollapsibleTrigger>
    ) : (
      <span className="flex gap-1">
        <span aria-hidden className="size-4 shrink-0" />
        {title}
      </span>
    );
  return (
    <li aria-label={look.label}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <Lane
          label={
            <div className="min-w-0">
              {label}
              {phase.step && <StepButtons phase={phase} step={step} hasBranch={hasBranch} />}
            </div>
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
          {phase.workers.map((lane) => (
            <WorkerLaneRow key={lane.worker} lane={lane} look={look} selected={selected} onSelect={onSelect} />
          ))}
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}

function Marker({
  at,
  label,
  href,
  className,
  children,
  ...trigger
}: {
  at: string;
  label: string;
  href?: string;
  className?: string;
  children: ReactNode;
} & HTMLAttributes<HTMLElement>) {
  const { axis } = useTimeline();
  // A tooltip trigger rendering a Marker hands its handlers and ref down through `trigger`.
  const props = {
    ...trigger,
    "aria-label": label,
    "data-at": at,
    className: cn(
      "absolute top-1/2 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-current/40 bg-card",
      className,
    ),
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
          <p
            className="absolute inset-y-0 flex max-w-[70%] items-center justify-end pr-4 text-right text-xs text-muted-foreground"
            style={{ right: `${100 - x}%` }}
          >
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
          <Marker
            {...props}
            at={event.at}
            label={label}
            href={event.url}
            className={push ? "text-sky-300" : "text-emerald-300"}
          >
            <Icon aria-hidden className="size-3.5" />
          </Marker>
        )}
      />
      <TooltipContent side="top" sideOffset={6}>
        <div className="font-medium">{label}</div>
        <div className="mt-1 text-muted-foreground">{startTime(event.at)}</div>
      </TooltipContent>
    </Tooltip>
  );
}

function WorkspaceRow({ events }: { events: Array<WorkspaceEvent> }) {
  return (
    <div role="group" aria-label="Workspace">
      <Lane label={<LaneLabel title="Workspace" code="pushes, PR" />}>
        {events.length === 0 && (
          <p className="absolute inset-y-0 flex items-center text-xs text-muted-foreground">No pushes yet</p>
        )}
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
          <li
            key={t}
            className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 font-mono text-[11px] text-muted-foreground"
            style={{ left: `${axis.x(axis.start + t)}%` }}
          >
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
  const step = useStepControls(run);
  return (
    <section aria-label="Timeline" className="px-6 py-5">
      <h2 className="mb-3 text-sm font-semibold">Timeline</h2>
      {step.feedback && (
        <p
          role="alert"
          className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {step.feedback}
        </p>
      )}
      <TimelineContext.Provider value={{ axis, now }}>
        <ScrollArea className="rounded-lg border bg-card text-base">
          <ScrollAreaViewport>
            <ScrollAreaContent className="min-w-[720px]">
              <AxisRow />
              <ol aria-label="Phases">
                {run.phases.map((phase) => (
                  <PhaseGroup
                    key={phase.state}
                    phase={phase}
                    selected={selected}
                    onSelect={onSelect}
                    step={step}
                    hasBranch={run.branch !== null}
                  />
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
