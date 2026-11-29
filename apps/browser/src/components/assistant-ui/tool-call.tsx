/**
 * The model's read-tool calls (@factory/api/chat READ_TOOL_NAMES: list_runs, get_run, why_escalated, run
 * on the server) as one compact row each: what it looked at and what it found, with the runs it found
 * behind a disclosure and linked to their pages. Any other tool gets the same row with its raw input
 * and output.
 */
import type { ToolCallMessagePartComponent, ToolCallMessagePartProps } from "@assistant-ui/react";
import type { RunSummary } from "@factory/api";
import { READ_TOOL_PREFIX } from "@factory/api/chat";
import type { RunNeedAction } from "@factory/api/chat";
import { Link } from "@tanstack/react-router";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { CircleAlert, FileSearch, ListFilter, LoaderCircle, SearchCheck, Wrench } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Chevron } from "@/components/chevron";
import { RunStateBadge } from "@/components/run-state";
import { runPage } from "@/lib/paths";
import { isRecord, parseToolResult } from "@/lib/tool-result";
import { cn } from "@/lib/utils";

/** A run as list_runs finds it: `needs` is what the operator would do (chat.ts listRuns). */
type FoundRun = RunSummary & { needs?: Array<RunNeedAction> };

/** The refusal text of a failed call, or null. A refusal comes back as `{error: true, content}`. */
function refusal(result: unknown, isError: boolean | undefined): string | null {
  const v = parseToolResult(result);
  if (isRecord(v) && v.error === true) return typeof v.content === "string" ? v.content : JSON.stringify(v.content);
  if (isError) return typeof v === "string" ? v : JSON.stringify(v);
  return null;
}

/** How a call names its run: run_id, issue or pr, with the factory an issue or pr is in (chat.ts RUN_REF). */
function runRef(args: Record<string, unknown>): string {
  const of = typeof args.factory === "string" ? ` of ${args.factory}` : "";
  if (typeof args.issue === "number") return `issue #${args.issue}${of}`;
  if (typeof args.pr === "number") return `PR #${args.pr}${of}`;
  if (typeof args.run_id === "string") return args.run_id;
  return "a run";
}

function RunLine({ run }: { run: FoundRun }) {
  return (
    <li className="flex min-w-0 items-center gap-2.5 py-1">
      <RunStateBadge stateClass={run.stateClass} state={run.state} />
      <Link {...runPage(run.id)} className="min-w-0 truncate hover:underline">
        <span className="text-muted-foreground">#{run.issue.number}</span> {run.issue.title}
      </Link>
      <span className="ml-auto shrink-0 text-xs text-muted-foreground">{run.factory}</span>
      {run.needs && <span className="shrink-0 text-xs text-amber-400">to {run.needs.join(" or ")}</span>}
    </li>
  );
}

interface Described {
  icon: LucideIcon;
  /** While the call runs, and once it is done. */
  running: string;
  done: string;
  /** What it found, in a few words. */
  found?: string;
  /** What the disclosure holds. */
  details?: ReactNode;
}

function describe(tool: string, args: Record<string, unknown>, result: unknown): Described | null {
  const v = parseToolResult(result);
  switch (tool) {
    case "list_runs": {
      const runs = isRecord(v) && Array.isArray(v.runs) ? (v.runs as Array<FoundRun>) : null;
      const needsMe = args.needs_me === true;
      return {
        icon: ListFilter,
        running: needsMe ? "Looking for runs that need you" : "Listing runs",
        done: needsMe ? "Looked for runs that need you" : "Listed runs",
        ...(runs && {
          found: runs.length === 0 ? "none" : runs.length === 1 ? "1 run" : `${runs.length} runs`,
          details: runs.length > 0 && (
            <ul className="divide-y divide-border/60">
              {runs.map((r) => (
                <RunLine key={r.id} run={r} />
              ))}
            </ul>
          ),
        }),
      };
    }
    case "get_run": {
      const run = isRecord(v) && typeof v.id === "string" ? (v as unknown as FoundRun) : null;
      return {
        icon: FileSearch,
        running: `Reading ${runRef(args)}`,
        done: `Read ${runRef(args)}`,
        ...(run && {
          found: run.state,
          details: (
            <ul>
              <RunLine run={run} />
            </ul>
          ),
        }),
      };
    }
    case "why_escalated": {
      const explained =
        isRecord(v) && isRecord(v.run)
          ? (v as { run: FoundRun; end: { reason: string | null } | null; problems: Array<unknown> })
          : null;
      const problems = explained?.problems.length ?? 0;
      return {
        icon: SearchCheck,
        running: `Looking into ${runRef(args)}`,
        done: `Looked into ${runRef(args)}`,
        ...(explained && {
          found: problems === 0 ? "no failed tries" : problems === 1 ? "1 failed try" : `${problems} failed tries`,
          details: (
            <div className="space-y-1.5">
              <ul>
                <RunLine run={explained.run} />
              </ul>
              {explained.end?.reason && <p className="text-muted-foreground">{explained.end.reason}</p>}
            </div>
          ),
        }),
      };
    }
    default:
      return null;
  }
}

function Raw({ label, value }: { label: string; value: unknown }) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return (
    <div>
      <p className="mb-1 text-xs text-muted-foreground">{label}</p>
      <pre className="max-h-64 overflow-auto rounded-md border bg-background/60 p-2.5 font-mono text-xs whitespace-pre-wrap">
        {text}
      </pre>
    </div>
  );
}

/** What a row shows of one call. */
interface CallView {
  /** The tool's name without the read tools' prefix. */
  tool: string;
  phase: "running" | "failed" | "stopped" | "done";
  icon: LucideIcon;
  label: string;
  /** What it found, or why it has nothing: after the label. */
  found?: string;
  details?: ReactNode;
}

/** Reads a call into what its row shows. */
function viewOf({ toolName, args, result, isError, status }: ToolCallMessagePartProps): CallView {
  const tool = toolName.startsWith(READ_TOOL_PREFIX) ? toolName.slice(READ_TOOL_PREFIX.length) : toolName;
  const stopped = status.type === "incomplete" && result === undefined;
  const running = !stopped && (status.type === "running" || result === undefined);
  const refused = result === undefined ? null : refusal(result, isError);
  const phase = running ? "running" : stopped ? "stopped" : refused ? "failed" : "done";
  const known = describe(tool, args, result);
  if (known) {
    const label = running ? known.running : known.done;
    if (refused)
      return {
        tool,
        phase,
        icon: known.icon,
        label,
        found: "refused",
        details: <p className="text-red-400">{refused}</p>,
      };
    return { tool, phase, icon: known.icon, label, found: stopped ? "stopped" : known.found, details: known.details };
  }
  return {
    tool,
    phase,
    icon: Wrench,
    label: tool,
    found: stopped ? "stopped" : refused ? "failed" : undefined,
    details: (
      <div className="space-y-2">
        <Raw label="Input" value={args} />
        {result !== undefined && <Raw label="Output" value={parseToolResult(result)} />}
      </div>
    ),
  };
}

const ROW_LAYOUT = "flex h-8 items-center gap-2 px-2 text-muted-foreground";

function CallLine({ view }: { view: CallView }) {
  const { icon: Icon, phase } = view;
  return (
    <>
      {phase === "running" ? (
        <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin text-primary-text" />
      ) : phase === "done" ? (
        <Icon aria-hidden className="size-3.5 shrink-0" />
      ) : (
        <CircleAlert aria-hidden className="size-3.5 shrink-0 text-red-400" />
      )}
      <span className={cn("truncate", phase === "running" && "text-foreground/80")}>
        {view.label}
        {phase === "running" && "…"}
      </span>
      {phase !== "running" && view.found && (
        <span className="shrink-0 text-xs text-muted-foreground/70">· {view.found}</span>
      )}
    </>
  );
}

export const ToolCallRow: ToolCallMessagePartComponent = (props) => {
  const view = viewOf(props);
  if (!view.details) {
    return (
      <div data-tool={view.tool} className={cn(ROW_LAYOUT, "my-1.5 text-sm")}>
        <CallLine view={view} />
      </div>
    );
  }
  return (
    <Collapsible data-tool={view.tool} className="my-1.5 text-sm">
      <CollapsibleTrigger className={cn(ROW_LAYOUT, "hover:text-foreground")}>
        <CallLine view={view} />
        <Chevron className="ml-auto size-3.5" />
      </CollapsibleTrigger>
      <CollapsiblePanel className="mt-1 mb-3 ml-[1.375rem] border-l pl-3.5">{view.details}</CollapsiblePanel>
    </Collapsible>
  );
};
