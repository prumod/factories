/** A factory's Run Threads, newest first. */
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";

import { PageHeader } from "@/components/page-header";
import { RunStateBadge } from "@/components/run-state";
import { api } from "@/lib/api";
import { startTime } from "@/lib/format";
import { threadPage } from "@/lib/paths";

export const Route = createFileRoute("/_app/factories/$factory/threads")({ component: FactoryThreads });

function FactoryThreads() {
  const { factory } = Route.useParams();
  const { data, error } = useQuery({ queryKey: ["threads", factory], queryFn: () => api.threads(factory) });
  return (
    <>
      <PageHeader factory={factory} title="Threads" />
      <div className="px-6 py-5">
        {error && <p className="text-sm text-muted-foreground">The threads could not be loaded.</p>}
        {data?.threads.length === 0 && (
          <p className="text-sm text-muted-foreground">No Run Threads yet. Create one from a run&apos;s page.</p>
        )}
        {data && data.threads.length > 0 && (
          <ul aria-label="Run Threads" className="divide-y rounded-md border">
            {data.threads.map((thread) => (
              <li key={thread.id} className="flex items-center gap-4 px-4 py-3 text-sm">
                <Link
                  {...threadPage(factory, thread.id)}
                  className="min-w-0 flex-1 truncate font-medium hover:underline"
                >
                  {thread.run.issue.title}
                  {thread.run.kind !== "question" && (
                    <span className="font-normal text-muted-foreground"> #{thread.run.issue.number}</span>
                  )}
                </Link>
                <RunStateBadge stateClass={thread.run.stateClass} state={thread.run.state} />
                <time dateTime={thread.createdAt} className="shrink-0 text-xs text-muted-foreground">
                  {startTime(thread.createdAt)}
                </time>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
