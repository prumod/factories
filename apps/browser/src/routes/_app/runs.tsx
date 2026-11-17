import { createFileRoute } from "@tanstack/react-router";

import { PageHeader } from "@/components/page-header";

export const Route = createFileRoute("/_app/runs")({
  component: Runs,
});

function Runs() {
  return (
    <>
      <PageHeader title="Runs" />
      <div className="px-6 py-10 text-sm text-muted-foreground">No runs to show yet.</div>
    </>
  );
}
