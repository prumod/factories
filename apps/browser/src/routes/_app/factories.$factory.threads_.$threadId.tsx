/** A Run Thread with milestones, Foreman messages, and controls for open waits. */
import type { RunMilestone, RunThreadDetail } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";

import { ForemanComposer, ForemanMessage, ForemanProposal } from "@/components/foreman-conversation";
import { PageHeader } from "@/components/page-header";
import { RunStateBadge } from "@/components/run-state";
import { isGatePrompt, RunThreadGate } from "@/components/run-thread-gate";
import { RunThreadPromptCard } from "@/components/run-thread-prompt";
import { api, NotFound } from "@/lib/api";
import { startTime } from "@/lib/format";
import { runPage } from "@/lib/paths";

export const Route = createFileRoute("/_app/factories/$factory/threads_/$threadId")({ component: RunThreadPage });

function milestoneText(milestone: RunMilestone) {
  switch (milestone.kind) {
    case "state":
      return milestone.from ? `${milestone.from} → ${milestone.to}` : milestone.to;
    case "gate_verdict":
      return `${milestone.stage} · Gate ${milestone.name} ${milestone.opened ? "opened" : "skipped"}`;
    case "comment_undelivered":
      return `${milestone.stage} · comment on ${milestone.output} not delivered`;
    case "follow_up_discarded":
      return "Repository changes from the follow-up were discarded";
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
      {milestones.map((milestone, index) => (
        <Divider key={`${milestone.kind}-${milestone.at}-${index}`} milestone={milestone} />
      ))}
    </ol>
  );
}

function ForemanConversation({
  thread,
  conversation,
  gate,
}: {
  thread: RunThreadDetail;
  conversation: NonNullable<RunThreadDetail["conversation"]>;
  gate: React.ReactNode;
}) {
  const entries = [
    ...thread.milestones.map((milestone, index) => ({
      at: milestone.at,
      node: <Divider key={`milestone-${index}`} milestone={milestone} />,
    })),
    ...thread.comments.map((comment) => ({
      at: comment.at,
      node: (
        <li key={`issue-comment-${comment.id}`}>
          <ForemanMessage author={comment.author}>{comment.text}</ForemanMessage>
        </li>
      ),
    })),
    ...conversation.messages.map((message) => ({
      at: message.at,
      node: (
        <li key={message.id}>
          <ForemanMessage>{message.text}</ForemanMessage>
        </li>
      ),
    })),
    ...conversation.followUps.flatMap((turn) => [
      {
        at: turn.at,
        node: (
          <li key={turn.id}>
            <ForemanMessage author={turn.author}>{turn.text}</ForemanMessage>
          </li>
        ),
      },
      {
        at: turn.answeredAt ?? turn.at,
        node: (
          <li key={`${turn.id}-reply`}>
            <ForemanMessage>
              {turn.reply ??
                (turn.failed ? "The Foreman could not answer this follow-up." : "Waiting for the Foreman…")}
            </ForemanMessage>
            {!thread.readOnly && (
              <ForemanProposal factory={thread.factory} threadId={thread.id} runId={thread.runId} turn={turn} />
            )}
          </li>
        ),
      },
    ]),
  ].sort((first, second) => Date.parse(first.at) - Date.parse(second.at));

  return (
    <>
      <ol aria-label="Run milestones and conversation" className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        {entries.map(({ node }) => node)}
      </ol>
      {gate ??
        (!thread.readOnly && (thread.run.kind !== "question" || thread.run.state === "DONE") && (
          <ForemanComposer factory={thread.factory} threadId={thread.id} />
        ))}
    </>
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
  const gate =
    thread && isGatePrompt(thread.prompt) ? (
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
    ) : null;
  return (
    <div className="flex h-full flex-col">
      <PageHeader
        factory={factory}
        parent={{ label: "Threads", to: "/factories/$factory/threads", params: { factory } }}
        title={thread?.run.kind === "question" ? "Question" : thread ? `#${thread.run.issue.number}` : "Thread"}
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
              {thread.run.kind !== "question" && (
                <span className="font-normal text-muted-foreground">#{thread.run.issue.number}</span>
              )}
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
          {thread.milestones.map((milestone, index) => (
            <EventLine key={`${milestone.kind}-${milestone.at}-${index}`} milestone={milestone} />
          ))}
        </ol>
      )}
      {/* Hidden, not unmounted: The operator's draft outlives the toggle. */}
      {thread && (thread.conversation || !eventsOnly) && (
        <div className={eventsOnly ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
          {thread.conversation ? (
            <ForemanConversation key={thread.id} thread={thread} conversation={thread.conversation} gate={gate} />
          ) : (
            <>
              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
                <Dividers milestones={thread.milestones} />
              </div>
              {gate}
            </>
          )}
        </div>
      )}
    </div>
  );
}
