import type { WorkerSummary } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";

import { PageHeader } from "@/components/page-header";
import { api } from "@/lib/api";
import { workerPage } from "@/lib/paths";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_app/factories/$factory/workers")({ component: Workers });

function WorkerCard({ factory, worker, foreman }: { factory: string; worker: WorkerSummary; foreman: boolean }) {
  return (
    <li className={cn("relative rounded-lg border bg-card p-4 hover:bg-accent/40", !foreman && "ml-8")}>
      <div className="min-w-0 flex-1">
        <Link
          {...workerPage(factory, worker.name)}
          className="font-medium after:absolute after:inset-0 after:content-['']"
        >
          {worker.name}
        </Link>
        <p className="text-sm text-muted-foreground">{worker.description}</p>
        <p className="mt-2 flex flex-wrap gap-2 text-xs">
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{worker.workerRole}</span>
          {worker.steps
            .filter((step) => step.toUpperCase() !== worker.workerRole)
            .map((step) => (
              <span key={step} className="rounded bg-muted px-1.5 py-0.5 font-mono text-muted-foreground">
                {step}
              </span>
            ))}
        </p>
      </div>
    </li>
  );
}

function Workers() {
  const { factory } = Route.useParams();
  const { data } = useQuery({
    queryKey: ["workers", factory],
    queryFn: () => api.workers(factory),
    refetchInterval: 3000,
  });
  return (
    <>
      <PageHeader factory={factory} title="Workers" />
      <ul aria-label="Workers" className="space-y-3 px-6 py-6">
        {data?.workers.map((worker) => (
          <WorkerCard key={worker.name} factory={factory} worker={worker} foreman={worker.workerRole === "FOREMAN"} />
        ))}
      </ul>
    </>
  );
}
