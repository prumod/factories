/** A run's page: its summary on top, refreshed by polling. */
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { PageHeader } from "@/components/page-header";
import { RunSummary } from "@/components/run/run-summary";
import { api } from "@/lib/api";

export const Route = createFileRoute("/_app/runs_/$runId")({
  component: RunPage,
});

/** How often the page asks for the run again. */
const POLL_MS = 3_000;

function RunPage() {
  const { runId } = Route.useParams();
  const { data: run, error } = useQuery({ queryKey: ["run", runId], queryFn: () => api.run(runId), refetchInterval: POLL_MS });
  return (
    <>
      <PageHeader parent={{ label: "Runs", to: "/runs" }} title={run ? `#${run.issue.number}` : "Run"} />
      {error && !run && <div className="px-6 py-10 text-sm text-muted-foreground">There is no run with this id.</div>}
      {run && <RunSummary run={run} />}
    </>
  );
}
