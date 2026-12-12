/** A Run Thread inside its factory's chat: its Foreman conversation with the run's milestones between the messages, or an Events-only log. */
import type { RunMilestone } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useState } from "react";

import { ChatConversation } from "@/components/assistant-ui/conversation";
import { PageHeader } from "@/components/page-header";
import { RunStateBadge } from "@/components/run-state";
import { isGatePrompt, RunThreadGate } from "@/components/run-thread-gate";
import { RunThreadPromptCard } from "@/components/run-thread-prompt";
import { api, NotFound } from "@/lib/api";
import { useFactoryList } from "@/lib/factories";
import { startTime } from "@/lib/format";
import { runPage } from "@/lib/paths";

export const Route = createFileRoute("/_app/factories/$factory/chat_/$threadId")({ component: RunThreadPage });

function milestoneText(milestone: RunMilestone) {
  switch (milestone.kind) {
    case "state":
      return milestone.from ? `${milestone.from} → ${milestone.to}` : milestone.to;
    case "gate_verdict":
      return `${milestone.stage} · Gate ${milestone.name} ${milestone.opened ? "opened" : "skipped"}`;
    case "comment_undelivered":
      return `${milestone.stage} · comment on ${milestone.output} not delivered`;
    case "pull_request":
      return `PR #${milestone.number} opened`;
  }
}

/** Conversation View: a horizontal divider between the thread's messages. */
function Divider({ milestone }: { milestone: RunMilestone }) {
  return (
    <li className="py-2 text-xs text-muted-foreground">
      <div role="separator" className="flex items-center gap-3">
        <span className="h-px flex-1 bg-border" />
        <span className="max-w-[70%] truncate">
          {milestone.kind !== "pull_request" ? (
            <>
              <span className="font-mono">{milestoneText(milestone)}</span>
              {milestone.reason && <span> · {milestone.reason}</span>}
            </>
          ) : (
            <a href={milestone.url} target="_blank" rel="noreferrer" className="hover:underline">
              {milestoneText(milestone)}
            </a>
          )}
        </span>
        <time dateTime={milestone.at} className="shrink-0">
          {startTime(milestone.at)}
        </time>
        <span className="h-px flex-1 bg-border" />
      </div>
    </li>
  );
}

/** Events-only: one plain text line per milestone. */
function EventLine({ milestone }: { milestone: RunMilestone }) {
  return (
    <li className="font-mono text-xs leading-6">
      <time dateTime={milestone.at}>{startTime(milestone.at)}</time> {milestoneText(milestone)}
      {milestone.kind !== "pull_request" && milestone.reason ? ` — ${milestone.reason}` : ""}
    </li>
  );
}

/** One stretch of Conversation View's dividers, between two messages. */
function Dividers({ milestones }: { milestones: ReadonlyArray<RunMilestone> }) {
  return (
    <ol aria-label="Run milestones">
      {milestones.map((m, i) => (
        <Divider key={`${m.kind}-${m.at}-${i}`} milestone={m} />
      ))}
    </ol>
  );
}

function RunThreadPage() {
  const { factory, threadId } = Route.useParams();
  const { data: thread, error } = useQuery({
    queryKey: ["thread", factory, threadId],
    queryFn: () => api.thread(factory, threadId),
    refetchInterval: 5000,
  });
  const [eventsOnly, setEventsOnly] = useState(false);
  const { factories } = useFactoryList();
  const renderMilestones = useCallback(
    (milestones: ReadonlyArray<RunMilestone>) => <Dividers milestones={milestones} />,
    [],
  );
  return (
    <div className="flex h-full flex-col">
      <PageHeader
        factory={factory}
        parent={{ label: "Chat", to: "/factories/$factory/chat", params: { factory } }}
        title={thread ? `#${thread.run.issue.number}` : "Thread"}
        heading={false}
      />
      {error && (
        <div className="px-6 py-10 text-sm text-muted-foreground">
          {error instanceof NotFound ? "This factory has no such thread." : "The thread could not be loaded."}
        </div>
      )}
      {thread && (
        <div className="shrink-0 border-b px-6 py-4">
          <div className="flex items-start justify-between gap-4">
            <h1 className="text-lg font-semibold">
              {thread.run.issue.title}{" "}
              <span className="font-normal text-muted-foreground">#{thread.run.issue.number}</span>
            </h1>
            <RunStateBadge stateClass={thread.run.stateClass} state={thread.run.state} />
          </div>
          <Link
            {...runPage(thread.runId)}
            className="mt-1 inline-block text-sm text-muted-foreground hover:text-foreground hover:underline"
          >
            View run
          </Link>
          {thread.prompt && <RunThreadPromptCard prompt={thread.prompt} />}
          <div className="mt-6 mb-1 flex items-center justify-between">
            <h2 className="text-sm font-medium">Milestones</h2>
            <button
              type="button"
              aria-pressed={eventsOnly}
              onClick={() => setEventsOnly(!eventsOnly)}
              className="rounded-md border px-2 py-1 text-xs aria-pressed:bg-accent"
            >
              Events only
            </button>
          </div>
        </div>
      )}
      {thread && eventsOnly && (
        <ol aria-label="Run events" className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {thread.milestones.map((m, i) => (
            <EventLine key={`${m.kind}-${m.at}-${i}`} milestone={m} />
          ))}
        </ol>
      )}
      {/* Hidden, not unmounted: a reply that is streaming and the operator's draft outlive the toggle. */}
      {thread && (
        <div className={eventsOnly ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
          <ChatConversation
            threadId={thread.id}
            factories={factories}
            runThread={{
              factory,
              runId: thread.runId,
              issue: thread.run.issue.number,
              milestones: thread.milestones,
              renderMilestones,
              ...(isGatePrompt(thread.prompt)
                ? {
                    closed: "This run is waiting at a gate.",
                    // Keyed by the run's moves: a gate that comes back after a revised plan gets new controls.
                    gate: (
                      <RunThreadGate
                        key={thread.run.stateSeq}
                        target={{
                          factory,
                          threadId: thread.id,
                          runId: thread.runId,
                          stateSeq: thread.run.stateSeq,
                          prompt: thread.prompt,
                        }}
                      />
                    ),
                  }
                : {}),
            }}
          />
        </div>
      )}
    </div>
  );
}
