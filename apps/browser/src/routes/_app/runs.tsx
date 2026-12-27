/** The Runs list, laid out like the reference dashboard's Activity page: one row per run, newest first, refreshed by polling. */
import type { RunStateClass, RunSummary } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { createColumnHelper, flexRender, getCoreRowModel, useReactTable } from "@tanstack/react-table";
import type { Row } from "@tanstack/react-table";
import { Zap } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import { NewRunDialog } from "@/components/new-run-dialog";
import { PageHeader } from "@/components/page-header";
import { RUN_STATE_CLASSES, RunStateBadge } from "@/components/run-state";
import { api, signIn, SignedOut } from "@/lib/api";
import type { RunsQueryParams } from "@/lib/api";
import { useFactoryList } from "@/lib/factories";
import { duration, startTime } from "@/lib/format";
import { runPage } from "@/lib/paths";
import { appendOlderPage, mergeHeadPage } from "@/lib/runs-list";
import type { RunsListState } from "@/lib/runs-list";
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
  const filterKey = `${factory ?? ""}\0${filter ?? ""}`;
  const filterKeyRef = useRef(filterKey);
  filterKeyRef.current = filterKey;

  const [accumulated, setAccumulated] = useState<{ key: string; state: RunsListState } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const pollSyncRef = useRef<Pick<RunsQueryParams, "updatedSince" | "refreshUntil">>({});
  const currentForFilter = accumulated?.key === filterKey ? accumulated.state : null;
  pollSyncRef.current =
    currentForFilter?.hasLoadedMore && currentForFilter.syncedAt
      ? {
          updatedSince: currentForFilter.syncedAt,
          ...(currentForFilter.nextCursor ? { refreshUntil: currentForFilter.nextCursor } : {}),
        }
      : {};

  const { data } = useQuery({
    queryKey: ["runs", { factory: factory ?? null, state: filter ?? null }],
    queryFn: () => api.runs({ factory, state: filter, ...pollSyncRef.current }),
    refetchInterval: POLL_MS,
    retry: false,
  });

  useEffect(() => {
    if (!data) return;
    setAccumulated((current) => {
      const previous = current?.key === filterKey ? current.state : null;
      const merged = mergeHeadPage(previous, data, filter);
      if (current?.key === filterKey && merged === previous) return current;
      return { key: filterKey, state: merged };
    });
  }, [filterKey, filter, data]);

  useEffect(() => {
    setLoadingMore(false);
    setLoadMoreError(null);
  }, [filterKey]);

  const activeState =
    accumulated?.key === filterKey ? accumulated.state : data ? mergeHeadPage(null, data, filter) : null;
  const runs = activeState?.runs ?? EMPTY_RUNS;
  const table = useReactTable({
    data: runs,
    columns,
    getRowId: (run) => run.id,
    getCoreRowModel: getCoreRowModel(),
  });

  const openRun = useCallback((runId: string) => void navigate(runPage(runId)), [navigate]);

  async function handleLoadMore() {
    if (!activeState?.nextCursor || loadingMore) return;
    const capturedKey = filterKey;
    const cursor = activeState.nextCursor;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await api.runs({ factory, state: filter, cursor });
      if (filterKeyRef.current !== capturedKey) return;
      setAccumulated((current) => {
        const base = current?.key === capturedKey ? current.state : activeState;
        return { key: capturedKey, state: appendOlderPage(base, page) };
      });
    } catch (error) {
      if (error instanceof SignedOut) signIn(location.href);
      if (filterKeyRef.current === capturedKey) setLoadMoreError("Could not load more runs. Try again.");
    } finally {
      if (filterKeyRef.current === capturedKey) setLoadingMore(false);
    }
  }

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
        {activeState && runs.length === 0 && (
          <div className="flex flex-col items-center gap-2 py-24 text-center">
            <Zap aria-hidden className="size-6 text-muted-foreground" />
            <p className="text-sm font-medium">{!activeState.hasAnyRuns ? "No runs yet" : "No runs match"}</p>
            <p className="text-sm text-muted-foreground">
              {!activeState.hasAnyRuns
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
        {activeState?.nextCursor && (
          <div className="mt-4 flex flex-col items-center gap-2">
            {loadMoreError && (
              <p role="alert" className="text-sm text-destructive">
                {loadMoreError}
              </p>
            )}
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => void handleLoadMore()}
              className="h-8 rounded-md border border-input bg-card px-4 text-sm font-medium hover:bg-accent disabled:opacity-50"
            >
              {loadingMore ? "Loading…" : loadMoreError ? "Try again" : "Load more"}
            </button>
          </div>
        )}
      </div>
    </>
  );
}
