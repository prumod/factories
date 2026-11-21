/**
 * The chat: talk to the factories about their runs, and act on them. The model streams over AG-UI from
 * the backend's chat agent; its action tools (answer, approve, retry) render as approval cards here
 * and run only when the operator approves. v1 has one conversation, kept on the backend.
 */
import { AssistantRuntimeProvider, AuiConfig, AuiProvider, Tools, useAui, useAuiState } from "@assistant-ui/react";
import { useAgUiRuntime } from "@assistant-ui/react-ag-ui";
import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { runActions } from "@/components/assistant-ui/run-actions";
import { Thread } from "@/components/assistant-ui/thread";
import { PageHeader } from "@/components/page-header";
import { chatAgent, chatHistory, ChatHistoryContext, chatTabs, ChatTabsContext, chatThreadId, type ChatHistoryAdapter, type ChatTabs } from "@/lib/chat";

export const Route = createFileRoute("/_app/chat")({ component: Chat });

function Chat() {
  const { factories } = Route.useRouteContext();
  const threadId = useMemo(chatThreadId, []);
  const history = useMemo(() => chatHistory(threadId), [threadId]);
  useEffect(() => () => history.close(), [history]);
  // Another tab of this browser stored a message: load the conversation again, as the backend holds it.
  const [loads, setLoads] = useState(0);
  const reload = useCallback(() => setLoads((n) => n + 1), []);
  // What the operator is typing outlives a load of the conversation.
  const draft = useRef("");
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Chat" />
      <Conversation key={loads} threadId={threadId} history={history} factories={factories} onSavedElsewhere={reload} draft={draft} />
    </div>
  );
}

/** The conversation as loaded once from the backend, with the model's runtime. */
function Conversation({ threadId, history, factories, onSavedElsewhere, draft }: { threadId: string; history: ChatHistoryAdapter; factories: readonly string[]; onSavedElsewhere: () => void; draft: RefObject<string> }) {
  const agent = useMemo(() => chatAgent(threadId), [threadId]);
  const tabs = useMemo(() => chatTabs(history, agent, onSavedElsewhere), [history, agent, onSavedElsewhere]);
  useEffect(() => tabs.start(), [tabs]);
  // The agent streams each model turn as its own message and ends the run with a snapshot of them:
  // joined into one reply, a tool call shows once (not once streamed and once from the snapshot).
  const runtime = useAgUiRuntime({ agent, joinStrategy: "concat-content", joinAdjacentAssistantMessages: true, adapters: { history } });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ChatHistoryContext.Provider value={history}>
        <ChatTabsContext.Provider value={tabs}>
          <FollowRun tabs={tabs} />
          <KeepDraft draft={draft} />
          <ChatThread factories={factories} />
        </ChatTabsContext.Provider>
      </ChatHistoryContext.Provider>
    </AssistantRuntimeProvider>
  );
}

/** Tells the link to the other tabs when this tab's reply runs, which a reload waits for, and when the conversation loads (lib/chat.ts chatTabs). */
function FollowRun({ tabs }: { tabs: ChatTabs }) {
  const running = useAuiState((s) => s.thread.isRunning);
  const loading = useAuiState((s) => s.thread.isLoading);
  useEffect(() => tabs.setRunning(running), [tabs, running]);
  useEffect(() => tabs.setLoading(loading), [tabs, loading]);
  return null;
}

/** Puts the composer's text back after a load of the conversation, and remembers it for the next one. */
function KeepDraft({ draft }: { draft: RefObject<string> }) {
  const aui = useAui();
  const text = useAuiState((s) => s.composer.text);
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) {
      draft.current = text;
      return;
    }
    restored.current = true;
    if (draft.current) aui.composer().setText(draft.current);
  }, [aui, draft, text]);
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
