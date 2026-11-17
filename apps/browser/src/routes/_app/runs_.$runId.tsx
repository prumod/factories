/** A run's page: its summary on top, then its timeline; refreshed by polling. */
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { PageHeader } from "@/components/page-header";
import { RunSummary } from "@/components/run/run-summary";
import { Timeline } from "@/components/run/timeline";
import { api, NotFound } from "@/lib/api";
import { useNow } from "@/lib/use-now";

export const Route = createFileRoute("/_app/runs_/$runId")({
  component: RunPage,
});

/** How often the page asks for the run again. */
const POLL_MS = 3_000;

function RunPage() {
  const { runId } = Route.useParams();
  const now = useNow();
  const { data: run, error } = useQuery({ queryKey: ["run", runId], queryFn: () => api.run(runId), refetchInterval: POLL_MS });
  return (
    <>
      <PageHeader parent={{ label: "Runs", to: "/runs" }} title={run ? `#${run.issue.number}` : "Run"} />
      {error && !run && <div className="px-6 py-10 text-sm text-muted-foreground">{error instanceof NotFound ? "There is no run with this id." : "The run could not be loaded. Retrying…"}</div>}
      {run && (
        <>
          <RunSummary run={run} />
          <Timeline run={run} now={now} />
        </>
      )}
    </>
  );
}
