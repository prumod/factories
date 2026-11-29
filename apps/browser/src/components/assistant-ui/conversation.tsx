/**
 * One chat conversation on the backend: the model's runtime over AG-UI, its stored history, the
 * action tools as approval cards, and its link to the other tabs. The global chat and each Run
 * Thread render one.
 */
import { AssistantRuntimeProvider, AuiConfig, AuiProvider, Tools, useAui, useAuiState } from "@assistant-ui/react";
import { useAgUiRuntime } from "@assistant-ui/react-ag-ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";

import { runActions } from "@/components/assistant-ui/run-actions";
import { Thread } from "@/components/assistant-ui/thread";
import type { RunThreadView } from "@/components/assistant-ui/thread";
import { chatAgent, chatHistory, ChatHistoryContext, chatTabs, ChatTabsContext, RunThreadContext } from "@/lib/chat";
import type { ChatHistoryAdapter, ChatTabs } from "@/lib/chat";

type RunThreadProps = RunThreadView & { factory: string; runId: string };

/** `runThread`: this conversation is the Run Thread of run `runId` of `factory`; without it, the global chat. */
export function ChatConversation(props: {
  threadId: string;
  factories: ReadonlyArray<string>;
  runThread?: RunThreadProps;
}) {
  // One conversation per thread: moving to another thread (a link inside a reply) starts a new one, with no messages, draft or load count of the last.
  return <ThreadConversation key={props.threadId} {...props} />;
}

function ThreadConversation({
  threadId,
  factories,
  runThread,
}: {
  threadId: string;
  factories: ReadonlyArray<string>;
  runThread?: RunThreadProps;
}) {
  const factory = runThread?.factory;
  const history = useMemo(() => chatHistory(threadId, factory), [threadId, factory]);
  useEffect(() => () => history.close(), [history]);
  // Another tab of this browser stored a message: load the conversation again, as the backend holds it.
  const [loads, setLoads] = useState(0);
  const reload = useCallback(() => setLoads((n) => n + 1), []);
  // What the operator is typing outlives a load of the conversation.
  const draft = useRef("");
  const keepDraft = useCallback((text: string) => {
    draft.current = text;
  }, []);
  const runId = runThread?.runId;
  const gated = runThread?.closed !== undefined;
  const scope = useMemo(
    () => (factory && runId ? { factory, threadId, runId, gated } : null),
    [factory, threadId, runId, gated],
  );
  return (
    <RunThreadContext.Provider value={scope}>
      <Conversation
        key={loads}
        threadId={threadId}
        factory={factory}
        history={history}
        factories={factories}
        runThread={runThread}
        onSavedElsewhere={reload}
        draft={draft}
        onDraft={keepDraft}
      />
    </RunThreadContext.Provider>
  );
}

/** The conversation as loaded once from the backend, with the model's runtime. */
function Conversation({
  threadId,
  factory,
  history,
  factories,
  runThread,
  onSavedElsewhere,
  draft,
  onDraft,
}: {
  threadId: string;
  factory: string | undefined;
  history: ChatHistoryAdapter;
  factories: ReadonlyArray<string>;
  runThread: RunThreadView | undefined;
  onSavedElsewhere: () => void;
  draft: RefObject<string>;
  onDraft: (text: string) => void;
}) {
  const agent = useMemo(() => chatAgent(threadId, factory), [threadId, factory]);
  const tabs = useMemo(() => chatTabs(history, agent, onSavedElsewhere), [history, agent, onSavedElsewhere]);
  useEffect(() => tabs.start(), [tabs]);
  // The agent streams each model turn as its own message and ends the run with a snapshot of them:
  // joined into one reply, a tool call shows once (not once streamed and once from the snapshot).
  const runtime = useAgUiRuntime({
    agent,
    joinStrategy: "concat-content",
    joinAdjacentAssistantMessages: true,
    adapters: { history },
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ChatHistoryContext.Provider value={history}>
        <ChatTabsContext.Provider value={tabs}>
          <FollowRun tabs={tabs} />
          <KeepDraft draft={draft} onDraft={onDraft} />
          <ChatThread factories={factories} runThread={runThread} />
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
function KeepDraft({ draft, onDraft }: { draft: RefObject<string>; onDraft: (text: string) => void }) {
  const aui = useAui();
  const text = useAuiState((s) => s.composer.text);
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) {
      onDraft(text);
      return;
    }
    restored.current = true;
    if (draft.current) aui.composer().setText(draft.current);
  }, [aui, draft, onDraft, text]);
  return null;
}

/** The thread, with the action tools offered to the model and their calls rendered as approval cards. */
function ChatThread({
  factories,
  runThread,
}: {
  factories: ReadonlyArray<string>;
  runThread: RunThreadView | undefined;
}) {
  const aui = useAui();
  return (
    <AuiProvider extends={aui} config={AuiConfig({ tools: Tools({ toolkit: runActions }) })}>
      <div className="min-h-0 flex-1">
        <Thread factories={factories} runThread={runThread} />
      </div>
    </AuiProvider>
  );
}
