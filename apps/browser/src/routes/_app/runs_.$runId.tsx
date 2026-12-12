/** A run's page: its summary on top, then its timeline and the selected try (`?try=<step id>`); refreshed by polling. */
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { PageHeader } from "@/components/page-header";
import { RunAttachments } from "@/components/run/run-attachments";
import { RunSummary } from "@/components/run/run-summary";
import { RunThreadAction } from "@/components/run/run-thread-action";
import { Timeline, tryBarId } from "@/components/run/timeline";
import { findTry, TryPanel } from "@/components/run/try-panel";
import { api, NotFound } from "@/lib/api";
import { useNow } from "@/lib/use-now";

interface RunSearch {
  try?: string;
}

export const Route = createFileRoute("/_app/runs_/$runId")({
  validateSearch: (search: Record<string, unknown>): RunSearch =>
    typeof search.try === "string" && search.try !== "" ? { try: search.try } : {},
  component: RunPage,
});

/** How often the page asks for the run again. */
const POLL_MS = 3000;

function RunPage() {
  const { runId } = Route.useParams();
  const { try: tryId } = Route.useSearch();
  const navigate = Route.useNavigate();
  const now = useNow();
  const { data: run, error } = useQuery({
    queryKey: ["run", runId],
    queryFn: () => api.run(runId),
    refetchInterval: POLL_MS,
  });
  const selected = run ? findTry(run, tryId) : null;
  return (
    <>
      <PageHeader
        parent={{ label: "Runs", to: "/runs" }}
        title={run?.kind === "question" ? "Question" : run ? `#${run.issue.number}` : "Run"}
      />
      {error && !run && (
        <div className="px-6 py-10 text-sm text-muted-foreground">
          {error instanceof NotFound ? "There is no run with this id." : "The run could not be loaded. Retrying…"}
        </div>
      )}
      {run && (
        <>
          <RunSummary run={run} action={<RunThreadAction run={run} />} />
          <Timeline run={run} now={now} selected={tryId} onSelect={(id) => void navigate({ search: { try: id } })} />
          {selected && (
            <TryPanel
              runId={runId}
              selected={selected}
              now={now}
              onClose={() => {
                // The panel unmounts with its Close button: focus goes back to the try's bar.
                document.getElementById(tryBarId(selected.try.id))?.focus();
                void navigate({ search: {} });
              }}
            />
          )}
          <RunAttachments factory={run.factory} attachments={run.attachments} />
        </>
      )}
    </>
  );
}
