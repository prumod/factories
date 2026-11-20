/**
 * The chat: talk to the factory about its runs, and act on them. The model streams over AG-UI from
 * the backend's chat agent; its action tools (answer, approve, retry) render as approval cards here
 * and run only when the operator approves. v1 has one conversation, kept on the backend.
 */
import { AssistantRuntimeProvider, AuiConfig, AuiProvider, Tools, useAui } from "@assistant-ui/react";
import { useAgUiRuntime } from "@assistant-ui/react-ag-ui";
import { createFileRoute } from "@tanstack/react-router";
import { useMemo } from "react";

import { runActions } from "@/components/assistant-ui/run-actions";
import { Thread } from "@/components/assistant-ui/thread";
import { PageHeader } from "@/components/page-header";
import { chatAgent, chatHistory, ChatHistoryContext, chatThreadId } from "@/lib/chat";

export const Route = createFileRoute("/_app/chat")({ component: Chat });

function Chat() {
  const { factory } = Route.useRouteContext();
  const threadId = useMemo(chatThreadId, []);
  const agent = useMemo(() => chatAgent(threadId), [threadId]);
  const history = useMemo(() => chatHistory(threadId), [threadId]);
  const runtime = useAgUiRuntime({ agent, adapters: { history } });
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Chat" />
      <AssistantRuntimeProvider runtime={runtime}>
        <ChatHistoryContext.Provider value={history}>
          <WithActions>
            <Thread factoryName={factory.name} />
          </WithActions>
        </ChatHistoryContext.Provider>
      </AssistantRuntimeProvider>
    </div>
  );
}

/** Offers the action tools to the model, and renders their calls as approval cards. */
function WithActions({ children }: { children: React.ReactNode }) {
  const aui = useAui();
  const config = AuiConfig({ tools: Tools({ toolkit: runActions }) });
  return (
    <AuiProvider extends={aui} config={config}>
      <div className="min-h-0 flex-1">{children}</div>
    </AuiProvider>
  );
}
