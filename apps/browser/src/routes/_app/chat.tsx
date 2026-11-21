/**
 * The chat: talk to the factories about their runs, and act on them. The model streams over AG-UI from
 * the backend's chat agent; its action tools (answer, approve, retry) render as approval cards here
 * and run only when the operator approves. v1 has one conversation, kept on the backend.
 */
import { AssistantRuntimeProvider, AuiConfig, AuiProvider, Tools, useAui, useAuiState } from "@assistant-ui/react";
import { useAgUiRuntime } from "@assistant-ui/react-ag-ui";
import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";

import { runActions } from "@/components/assistant-ui/run-actions";
import { Thread } from "@/components/assistant-ui/thread";
import { PageHeader } from "@/components/page-header";
import { chatAgent, chatHistory, ChatHistoryContext, chatThreadId, type ChatHistoryAdapter } from "@/lib/chat";

export const Route = createFileRoute("/_app/chat")({ component: Chat });

function Chat() {
  const { factories } = Route.useRouteContext();
  const threadId = useMemo(chatThreadId, []);
  const history = useMemo(() => chatHistory(threadId), [threadId]);
  useEffect(() => () => history.close(), [history]);
  // Another tab of this browser stored a message: load the conversation again, as the backend holds it.
  const [loads, setLoads] = useState(0);
  const reload = useCallback(() => setLoads((n) => n + 1), []);
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Chat" />
      <Conversation key={loads} threadId={threadId} history={history} factories={factories} onSavedElsewhere={reload} />
    </div>
  );
}

/** The conversation as loaded once from the backend, with the model's runtime. */
function Conversation({ threadId, history, factories, onSavedElsewhere }: { threadId: string; history: ChatHistoryAdapter; factories: readonly string[]; onSavedElsewhere: () => void }) {
  const agent = useMemo(() => chatAgent(threadId), [threadId]);
  // The agent streams each model turn as its own message and ends the run with a snapshot of them:
  // joined into one reply, a tool call shows once (not once streamed and once from the snapshot).
  const runtime = useAgUiRuntime({ agent, joinStrategy: "concat-content", joinAdjacentAssistantMessages: true, adapters: { history } });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ChatHistoryContext.Provider value={history}>
        <OtherTabs history={history} onSaved={onSavedElsewhere} />
        <ChatThread factories={factories} />
      </ChatHistoryContext.Provider>
    </AssistantRuntimeProvider>
  );
}

/**
 * Follows the other tabs of this browser, which show the same conversation: when one stores a
 * message, this one loads the conversation again, so it neither shows a card another tab decided
 * as still waiting nor sends a message after an outdated one. Not while this tab's own reply runs.
 */
function OtherTabs({ history, onSaved }: { history: ChatHistoryAdapter; onSaved: () => void }) {
  const running = useAuiState((s) => s.thread.isRunning);
  useEffect(() => (running ? undefined : history.onSavedElsewhere(onSaved)), [running, history, onSaved]);
  return null;
}

/** The thread, with the action tools offered to the model and their calls rendered as approval cards. */
function ChatThread({ factories }: { factories: readonly string[] }) {
  const aui = useAui();
  return (
    <AuiProvider extends={aui} config={AuiConfig({ tools: Tools({ toolkit: runActions }) })}>
      <div className="min-h-0 flex-1">
        <Thread factories={factories} />
      </div>
    </AuiProvider>
  );
}
