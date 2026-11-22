/** A Run Thread inside its factory's chat: the run's milestones so far, and the conversation with its Foreman. */
import type { RunMilestone } from "@factory/api";
import { RUN_THREAD_GATES } from "@factory/api/chat";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";

import { ChatConversation } from "@/components/assistant-ui/conversation";
import { PageHeader } from "@/components/page-header";
import { RunStateBadge } from "@/components/run-state";
import { api, NotFound } from "@/lib/api";
import { startTime } from "@/lib/format";
import { runPage } from "@/lib/paths";

export const Route = createFileRoute("/_app/factories/$factory/chat_/$threadId")({ component: RunThreadPage });

function Milestone({ milestone }: { milestone: RunMilestone }) {
  return (
    <li className="flex items-baseline gap-3 border-t py-2.5 text-sm first:border-t-0">
      {milestone.kind === "state" ? (
        <>
          <span className="font-mono text-xs">{milestone.from ? `${milestone.from} → ${milestone.to}` : milestone.to}</span>
          {milestone.reason && <span className="min-w-0 truncate text-muted-foreground">{milestone.reason}</span>}
        </>
      ) : (
        <a href={milestone.url} target="_blank" rel="noreferrer" className="hover:underline">
          PR #{milestone.number} opened
        </a>
      )}
      <time dateTime={milestone.at} className="ml-auto shrink-0 text-xs text-muted-foreground">
        {startTime(milestone.at)}
      </time>
    </li>
  );
}

function RunThreadPage() {
  const { factory, threadId } = Route.useParams();
  const { data: thread, error } = useQuery({ queryKey: ["thread", factory, threadId], queryFn: () => api.thread(factory, threadId) });
  const { factories } = Route.useRouteContext();
  return (
    <div className="flex h-full flex-col">
      <PageHeader factory={factory} parent={{ label: "Chat", to: "/factories/$factory/chat", params: { factory } }} title={thread ? `#${thread.run.issue.number}` : "Thread"} heading={false} />
      {error && <div className="px-6 py-10 text-sm text-muted-foreground">{error instanceof NotFound ? "This factory has no such thread." : "The thread could not be loaded."}</div>}
      {thread && (
        <div className="max-h-[40%] shrink-0 overflow-y-auto border-b px-6 py-5">
          <div className="flex items-start justify-between gap-4">
            <h1 className="text-lg font-semibold">
              {thread.run.issue.title} <span className="font-normal text-muted-foreground">#{thread.run.issue.number}</span>
            </h1>
            <RunStateBadge stateClass={thread.run.stateClass} state={thread.run.state} />
          </div>
          <Link {...runPage(thread.runId)} className="mt-1 inline-block text-sm text-muted-foreground hover:text-foreground hover:underline">
            View run
          </Link>
          <h2 className="mt-6 mb-1 text-sm font-medium">Milestones</h2>
          <ol aria-label="Run milestones">
            {thread.milestones.map((m, i) => (
              <Milestone key={`${m.kind}-${m.at}-${i}`} milestone={m} />
            ))}
          </ol>
        </div>
      )}
      {thread && <ChatConversation threadId={thread.id} factories={factories} runThread={{ factory, issue: thread.run.issue.number, ...(RUN_THREAD_GATES.includes(thread.run.state) ? { closed: "This run is waiting at a gate." } : {}) }} />}
    </div>
  );
}
