/** The Runs list, laid out like the reference dashboard's Activity page: one row per run, newest first, refreshed by polling. */
import type { RunStateClass, RunSummary } from "@factory/api";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { createColumnHelper, flexRender, getCoreRowModel, useReactTable } from "@tanstack/react-table";
import type { Row } from "@tanstack/react-table";
import { Zap } from "lucide-react";
import { memo, useCallback, useState } from "react";

import { NewRunDialog } from "@/components/new-run-dialog";
import { PageHeader } from "@/components/page-header";
import { RUN_STATE_CLASSES, RunStateBadge } from "@/components/run-state";
import { api } from "@/lib/api";
import type { RunsQuery } from "@/lib/api";
import { useFactoryList } from "@/lib/factories";
import { duration, startTime } from "@/lib/format";
import { runPage } from "@/lib/paths";
import { useNow } from "@/lib/use-now";

/** ?state= : show only runs of one class of state. Anything else shows every run. */
const isClass = (value: unknown): value is RunStateClass => typeof value === "string" && value in RUN_STATE_CLASSES;

interface RunsSearch {
  state?: RunStateClass;
  /** ?factory= : show only one factory's runs. */
  factory?: string;
}

export const Route = createFileRoute("/_app/runs")({
  validateSearch: (search: Record<string, unknown>): RunsSearch => ({
    ...(isClass(search.state) ? { state: search.state } : {}),
    ...(typeof search.factory === "string" && search.factory ? { factory: search.factory } : {}),
  }),
  component: Runs,
});

/** How often the screen asks for the runs again. */
const POLL_MS = 3000;

/** How many runs the list shows at first, and how many more each "Load more" adds. */
const PAGE_RUNS = 100;

// Never fresh: a slow "Load more" reply can be older than the poll it replaces, so showing it asks again at once.
const runsOptions = (query: RunsQuery) =>
  queryOptions({
    queryKey: ["runs", query],
    queryFn: () => api.runs(query),
    refetchInterval: POLL_MS,
    staleTime: 0,
  });

const column = createColumnHelper<RunSummary>();

const columns = [
  column.display({
    id: "issue",
    header: "Issue",
    cell: ({ row: { original: run } }) => (
      <div className="min-w-0">
        <Link {...runPage(run.id)} className="block truncate font-medium hover:underline">
          {run.issue.title}
        </Link>
        <div className="flex gap-3 text-xs text-muted-foreground">
          {run.kind === "question" ? (
            <span>Question</span>
          ) : (
            <a
              href={run.issue.url}
              target="_blank"
              rel="noreferrer"
              aria-label={`Issue #${run.issue.number}`}
              className="hover:text-foreground hover:underline"
            >
              #{run.issue.number}
            </a>
          )}
          {run.fixAttempts > 0 && (
            <span>{run.fixAttempts === 1 ? "1 fix attempt" : `${run.fixAttempts} fix attempts`}</span>
          )}
          {run.pr && (
            <a
              href={run.pr.url}
              target="_blank"
              rel="noreferrer"
              aria-label={`PR #${run.pr.number}`}
              className="hover:text-foreground hover:underline"
            >
              PR #{run.pr.number}
            </a>
          )}
        </div>
      </div>
    ),
  }),
  column.accessor("factory", {
    header: "Factory",
    cell: (cell) => <span className="truncate text-muted-foreground">{cell.getValue()}</span>,
  }),
  column.accessor("state", {
    header: "State",
    cell: ({ row: { original: run } }) => <RunStateBadge stateClass={run.stateClass} state={run.state} />,
  }),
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
    cell: ({ row: { original: run } }) => <Duration run={run} />,
  }),
];

function LiveDuration({ startedAt }: { startedAt: string }) {
  const now = useNow();
  return <span className="tabular-nums text-muted-foreground">{duration(now - Date.parse(startedAt))}</span>;
}

function Duration({ run }: { run: RunSummary }) {
  if (run.endedAt) {
    return (
      <span className="tabular-nums text-muted-foreground">
        {duration(Date.parse(run.endedAt) - Date.parse(run.startedAt))}
      </span>
    );
  }
  return <LiveDuration startedAt={run.startedAt} />;
}

const RunTableRow = memo(
  function RunTableRow({ row, onOpen }: { row: Row<RunSummary>; onOpen: (runId: string) => void }) {
    return (
      <tr
        className="cursor-pointer border-t hover:bg-accent/40"
        // Links inside the row keep their own target.
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest("a")) onOpen(row.original.id);
        }}
      >
        {row.getVisibleCells().map((cell) => (
          <td key={cell.id} className="px-3 py-3 align-middle">
            {flexRender(cell.column.columnDef.cell, cell.getContext())}
          </td>
        ))}
      </tr>
    );
  },
  (previous, next) => previous.row.original === next.row.original && previous.onOpen === next.onOpen,
);

const EMPTY_RUNS: Array<RunSummary> = [];

function Runs() {
  const { state: filter, factory } = Route.useSearch();
  const { factories } = useFactoryList();
  const navigate = useNavigate({ from: Route.fullPath });
  const client = useQueryClient();
  const filterKey = `${factory ?? ""}\0${filter ?? ""}`;
  // "Load more" asks for a longer list instead of the next page: each reply is the whole list as it is now.
  const [limits, setLimits] = useState<Record<string, number>>({});
  const limit = limits[filterKey] ?? PAGE_RUNS;
  const { data } = useQuery(runsOptions({ factory, state: filter, limit }));
  const loadMore = useMutation({
    mutationFn: async (target: RunsQuery & { filterKey: string }) => {
      await client.fetchQuery(runsOptions({ factory: target.factory, state: target.state, limit: target.limit }));
      setLimits((current) => ({ ...current, [target.filterKey]: target.limit }));
    },
  });
  const loadingMore = loadMore.isPending && loadMore.variables.filterKey === filterKey;
  const loadMoreFailed = loadMore.isError && loadMore.variables.filterKey === filterKey;
  const runs = data?.runs ?? EMPTY_RUNS;
  const table = useReactTable({
    data: runs,
    columns,
    getRowId: (run) => run.id,
    getCoreRowModel: getCoreRowModel(),
  });

  const openRun = useCallback((runId: string) => void navigate(runPage(runId)), [navigate]);

  return (
    <>
      <PageHeader
        title="Runs"
        action={factories.length > 0 && <NewRunDialog factories={factories} selectedFactory={factory} />}
      />
      <div className="px-6 py-4">
        <select
          aria-label="Filter by factory"
          value={factory ?? ""}
          onChange={(event) => void navigate({ search: { state: filter, factory: event.target.value || undefined } })}
          className="mr-2 mb-3 h-8 rounded-md border border-input bg-card px-2 text-sm"
        >
          <option value="">All factories</option>
          {factories.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by state"
          value={filter ?? ""}
          onChange={(event) =>
            void navigate({ search: { state: isClass(event.target.value) ? event.target.value : undefined, factory } })
          }
          className="mb-3 h-8 rounded-md border border-input bg-card px-2 text-sm"
        >
          <option value="">All states</option>
          {(Object.keys(RUN_STATE_CLASSES) as Array<RunStateClass>).map((stateClass) => (
            <option key={stateClass} value={stateClass}>
              {RUN_STATE_CLASSES[stateClass].label}
            </option>
          ))}
        </select>
        {data && runs.length === 0 && (
          <div className="flex flex-col items-center gap-2 py-24 text-center">
            <Zap aria-hidden className="size-6 text-muted-foreground" />
            <p className="text-sm font-medium">{!data.hasAnyRuns ? "No runs yet" : "No runs match"}</p>
            <p className="text-sm text-muted-foreground">
              {!data.hasAnyRuns
                ? "A run starts when a labelled issue is assigned to the factory."
                : "Pick another factory or state to see more runs."}
            </p>
          </div>
        )}
        <table hidden={runs.length === 0} className="w-full table-fixed text-sm">
          <thead>
            {table.getHeaderGroups().map((group) => (
              <tr key={group.id} className="text-left text-xs text-muted-foreground">
                {group.headers.map((header) => (
                  <th key={header.id} className="px-3 py-2 font-medium">
                    {flexRender(header.column.columnDef.header, header.getContext())}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((row) => (
              <RunTableRow key={row.id} row={row} onOpen={openRun} />
            ))}
          </tbody>
        </table>
        {data?.hasMore && (
          <div className="mt-4 flex flex-col items-center gap-2">
            {loadMoreFailed && (
              <p role="alert" className="text-sm text-destructive">
                Could not load more runs. Try again.
              </p>
            )}
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => loadMore.mutate({ factory, state: filter, limit: limit + PAGE_RUNS, filterKey })}
              className="h-8 rounded-md border border-input bg-card px-4 text-sm font-medium hover:bg-accent disabled:opacity-50"
            >
              {loadingMore ? "Loading…" : loadMoreFailed ? "Try again" : "Load more"}
            </button>
          </div>
        )}
      </div>
    </>
  );
}
