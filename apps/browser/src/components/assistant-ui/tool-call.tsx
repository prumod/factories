/**
 * The model's read-tool calls (chat.ts readTools: list_runs, get_run, why_escalated, run on the
 * server) as one compact row each: what it looked at and what it found, with the runs it found
 * behind a disclosure and linked to their pages. Any other tool gets the same row with its raw input
 * and output.
 */
import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { RunStateClass, RunSummary } from "@factory/api";
import { Link } from "@tanstack/react-router";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { CircleAlert, FileSearch, ListFilter, LoaderCircle, SearchCheck, Wrench, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Chevron } from "@/components/chevron";
import { RunStateBadge } from "@/components/run-state";
import { runPage } from "@/lib/paths";
import { cn } from "@/lib/utils";

/** The prefix the read tools carry in a tool call: the in-process MCP server's name (chat.ts SERVER). */
const READ_PREFIX = "mcp__factory__";

type FoundRun = RunSummary & { needs?: string };

/** A tool's output: the read tools answer JSON text; a refusal comes back as `{error: true, content}`. */
function parse(result: unknown): unknown {
  if (typeof result !== "string") return result;
  try {
    return JSON.parse(result);
  } catch {
    return result;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The refusal text of a failed call, or null. */
function refusal(result: unknown, isError: boolean | undefined): string | null {
  const v = parse(result);
  if (isRecord(v) && v.error === true) return typeof v.content === "string" ? v.content : JSON.stringify(v.content);
  if (isError) return typeof v === "string" ? v : JSON.stringify(v);
  return null;
}

/** How a call names its run: run_id, issue or pr (chat.ts RUN_REF). */
function runRef(args: Record<string, unknown>): string {
  if (typeof args.issue === "number") return `issue #${args.issue}`;
  if (typeof args.pr === "number") return `PR #${args.pr}`;
  if (typeof args.run_id === "string") return args.run_id;
  return "a run";
}

const NEEDS: Record<string, string> = { answer: "to answer", approve: "to approve", retry: "to retry" };

function RunLine({ run }: { run: FoundRun }) {
  return (
    <li className="flex min-w-0 items-center gap-2.5 py-1">
      <RunStateBadge stateClass={run.stateClass as RunStateClass} state={run.state} />
      <Link {...runPage(run.id)} className="min-w-0 truncate hover:underline">
        <span className="text-muted-foreground">#{run.issue.number}</span> {run.issue.title}
      </Link>
      {run.needs && <span className="ml-auto shrink-0 text-xs text-amber-400">{NEEDS[run.needs] ?? run.needs}</span>}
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
  const v = parse(result);
  switch (tool) {
    case "list_runs": {
      const runs = isRecord(v) && Array.isArray(v.runs) ? (v.runs as FoundRun[]) : null;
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
        ...(run && { found: run.state, details: <ul><RunLine run={run} /></ul> }),
      };
    }
    case "why_escalated": {
      const explained = isRecord(v) && isRecord(v.run) ? (v as { run: FoundRun; end: { reason: string | null } | null; problems: unknown[] }) : null;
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
      <pre className="max-h-64 overflow-auto rounded-md border bg-background/60 p-2.5 font-mono text-xs whitespace-pre-wrap">{text}</pre>
    </div>
  );
}

export const ToolCallRow: ToolCallMessagePartComponent = ({ toolName, args, result, isError, status }) => {
  const tool = toolName.startsWith(READ_PREFIX) ? toolName.slice(READ_PREFIX.length) : toolName;
  const running = status.type === "running" || (result === undefined && status.type !== "incomplete");
  const refused = result === undefined ? null : refusal(result, isError);
  const known = describe(tool, args as Record<string, unknown>, result);
  const { icon: Icon, label, found, details } = known
    ? { icon: known.icon, label: running ? known.running : known.done, found: refused ? "refused" : known.found, details: refused ? <p className="text-red-400">{refused}</p> : known.details }
    : {
        icon: Wrench,
        label: tool,
        found: refused ? "failed" : undefined,
        details: (
          <div className="space-y-2">
            <Raw label="Input" value={args} />
            {result !== undefined && <Raw label="Output" value={parse(result)} />}
          </div>
        ),
      };
  const cancelled = status.type === "incomplete" && result === undefined;

  const row = (
    <>
      {running ? <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin text-primary-text" /> : refused || cancelled ? <CircleAlert aria-hidden className="size-3.5 shrink-0 text-red-400" /> : <Icon aria-hidden className="size-3.5 shrink-0" />}
      <span className={cn("truncate", running && "text-foreground/80")}>
        {label}
        {running && "…"}
      </span>
      {!running && (found || cancelled) && <span className="shrink-0 text-xs text-muted-foreground/70">· {cancelled ? "stopped" : found}</span>}
    </>
  );
  const ROW = "flex h-8 items-center gap-2 px-2 text-muted-foreground";

  if (!details) {
    return (
      <div data-tool={tool} className={cn(ROW, "my-1.5 text-sm")}>
        {row}
      </div>
    );
  }
  return (
    <Collapsible data-tool={tool} className="my-1.5 text-sm">
      <CollapsibleTrigger className={cn(ROW, "hover:text-foreground")}>
        {row}
        <Chevron className="ml-auto size-3.5" />
      </CollapsibleTrigger>
      <CollapsiblePanel className="mt-1 mb-3 ml-[1.375rem] border-l pl-3.5">{details}</CollapsiblePanel>
    </Collapsible>
  );
};
