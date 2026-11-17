/** The Runs list, laid out like Warp's Activity page: one row per run, newest first, refreshed by polling. */
import type { RunSummary } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { createColumnHelper, flexRender, getCoreRowModel, useReactTable } from "@tanstack/react-table";
import { useEffect, useState } from "react";

import { PageHeader } from "@/components/page-header";
import { RunStateBadge } from "@/components/run-state";
import { api } from "@/lib/api";
import { duration, startTime } from "@/lib/format";

export const Route = createFileRoute("/_app/runs")({
  component: Runs,
});

/** How often the screen asks for the runs again. */
const POLL_MS = 3_000;

const col = createColumnHelper<RunSummary>();

/** The current time, refreshed each second, so the duration of a run that goes on keeps growing. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

function Runs() {
  const { data } = useQuery({ queryKey: ["runs"], queryFn: api.runs, refetchInterval: POLL_MS });
  const now = useNow();
  const columns = [
    col.display({
      id: "issue",
      header: "Issue",
      cell: ({ row: { original: r } }) => (
        <div className="min-w-0">
          <div className="truncate font-medium">{r.issue.title}</div>
          <div className="text-xs text-muted-foreground">#{r.issue.number}</div>
        </div>
      ),
    }),
    col.accessor("state", { header: "State", cell: ({ row: { original: r } }) => <RunStateBadge stateClass={r.stateClass} state={r.state} /> }),
    col.accessor("startedAt", {
      header: "Started",
      cell: (c) => (
        <time dateTime={c.getValue()} className="text-muted-foreground">
          {startTime(c.getValue())}
        </time>
      ),
    }),
    col.display({
      id: "duration",
      header: "Duration",
      cell: ({ row: { original: r } }) => <span className="tabular-nums text-muted-foreground">{duration((r.endedAt ? Date.parse(r.endedAt) : now) - Date.parse(r.startedAt))}</span>,
    }),
  ];
  const table = useReactTable({ data: data?.runs ?? [], columns, getCoreRowModel: getCoreRowModel() });

  return (
    <>
      <PageHeader title="Runs" />
      <div className="px-6 py-4">
        <table className="w-full table-fixed text-sm">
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
              <tr key={row.id} className="border-t hover:bg-accent/40">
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
