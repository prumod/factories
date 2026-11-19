/** The Runs list, laid out like Warp's Activity page: one row per run, newest first, refreshed by polling. */
import type { RunStateClass, RunSummary } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { createColumnHelper, flexRender, getCoreRowModel, useReactTable } from "@tanstack/react-table";
import { Zap } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { PageHeader } from "@/components/page-header";
import { RUN_STATE_CLASSES, RunStateBadge } from "@/components/run-state";
import { api } from "@/lib/api";
import { duration, startTime } from "@/lib/format";
import { runPage } from "@/lib/paths";

/** ?state= : show only runs of one class of state. Anything else shows every run. */
const isClass = (v: unknown): v is RunStateClass => typeof v === "string" && v in RUN_STATE_CLASSES;

export const Route = createFileRoute("/_app/runs")({
  validateSearch: (search: Record<string, unknown>): { state?: RunStateClass } => (isClass(search.state) ? { state: search.state } : {}),
  component: Runs,
});

/** How often the screen asks for the runs again. */
const POLL_MS = 3_000;

const column = createColumnHelper<RunSummary>();

/** The current time, refreshed each second, so the duration of a run that goes on keeps growing. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

const columns = [
  column.display({
    id: "issue",
    header: "Issue",
    cell: ({ row: { original: r } }) => (
      <div className="min-w-0">
        <Link {...runPage(r.id)} className="block truncate font-medium hover:underline">
          {r.issue.title}
        </Link>
        <div className="flex gap-3 text-xs text-muted-foreground">
          <a href={r.issue.url} target="_blank" rel="noreferrer" aria-label={`Issue #${r.issue.number}`} className="hover:text-foreground hover:underline">
            #{r.issue.number}
          </a>
          {r.fixAttempts > 0 && <span>{r.fixAttempts === 1 ? "1 fix attempt" : `${r.fixAttempts} fix attempts`}</span>}
          {r.pr && (
            <a href={r.pr.url} target="_blank" rel="noreferrer" aria-label={`PR #${r.pr.number}`} className="hover:text-foreground hover:underline">
              PR #{r.pr.number}
            </a>
          )}
        </div>
      </div>
    ),
  }),
  column.accessor("state", { header: "State", cell: ({ row: { original: r } }) => <RunStateBadge stateClass={r.stateClass} state={r.state} /> }),
  column.accessor("startedAt", {
    header: "Started",
    cell: (cell) => (
      <time dateTime={cell.getValue()} className="text-muted-foreground">
        {startTime(cell.getValue())}
      </time>
    ),
  }),
  column.display({
    id: "duration",
    header: "Duration",
    cell: ({ row: { original: r } }) => <Duration run={r} />,
  }),
];

function Duration({ run }: { run: RunSummary }) {
  const now = useNow();
  return <span className="tabular-nums text-muted-foreground">{duration((run.endedAt ? Date.parse(run.endedAt) : now) - Date.parse(run.startedAt))}</span>;
}

function Runs() {
  const { data } = useQuery({ queryKey: ["runs"], queryFn: api.runs, refetchInterval: POLL_MS });
  const { state: filter } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  // useReactTable needs `data` to keep its identity between renders.
  const runs = useMemo(() => (data?.runs ?? []).filter((r) => !filter || r.stateClass === filter), [data, filter]);
  const table = useReactTable({ data: runs, columns, getCoreRowModel: getCoreRowModel() });

  return (
    <>
      <PageHeader title="Runs" />
      <div className="px-6 py-4">
        <select
          aria-label="Filter by state"
          value={filter ?? ""}
          onChange={(e) => void navigate({ search: isClass(e.target.value) ? { state: e.target.value } : {} })}
          className="mb-3 h-8 rounded-md border bg-card px-2 text-sm"
        >
          <option value="">All states</option>
          {(Object.keys(RUN_STATE_CLASSES) as RunStateClass[]).map((stateClass) => (
            <option key={stateClass} value={stateClass}>
              {RUN_STATE_CLASSES[stateClass].label}
            </option>
          ))}
        </select>
        {data && runs.length === 0 && (
          <div className="flex flex-col items-center gap-2 py-24 text-center">
            <Zap aria-hidden className="size-6 text-muted-foreground" />
            <p className="text-sm font-medium">{data.runs.length === 0 ? "No runs yet" : "No runs in this state"}</p>
            <p className="text-sm text-muted-foreground">
              {data.runs.length === 0 ? "A run starts when a labelled issue is assigned to the factory." : "Pick another state to see more runs."}
            </p>
          </div>
        )}
        <table hidden={runs.length === 0} className="w-full table-fixed text-sm">
          <thead>
            {table.getHeaderGroups().map((g) => (
              <tr key={g.id} className="text-left text-xs text-muted-foreground">
                {g.headers.map((h) => (
                  <th key={h.id} className="px-3 py-2 font-medium">
                    {flexRender(h.column.columnDef.header, h.getContext())}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((row) => (
              <tr
                key={row.id}
                className="cursor-pointer border-t hover:bg-accent/40"
                // The run page is the next screen; until it exists the splat route answers. Links inside the row keep their own target.
                onClick={(e) => {
                  if (!(e.target as HTMLElement).closest("a")) void navigate(runPage(row.original.id));
                }}
              >
                {row.getVisibleCells().map((cell) => (
                  <td key={cell.id} className="px-3 py-3 align-middle">
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
