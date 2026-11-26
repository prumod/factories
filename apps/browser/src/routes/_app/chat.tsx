/**
 * The chat: talk to the factories about their runs, and act on them. The model streams over AG-UI from
 * the backend's chat agent; its action tools (answer, approve, retry) render as approval cards here
 * and run only when the operator approves. v1 has one conversation, kept on the backend.
 */
import { createFileRoute } from "@tanstack/react-router";
import { useMemo } from "react";

import { ChatConversation } from "@/components/assistant-ui/conversation";
import { PageHeader } from "@/components/page-header";
import { chatThreadId } from "@/lib/chat";
import { useFactoryList } from "@/lib/factories";

export const Route = createFileRoute("/_app/chat")({ component: Chat });

function Chat() {
  const { factories } = useFactoryList();
  const threadId = useMemo(() => chatThreadId(), []);
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Chat" />
      <ChatConversation threadId={threadId} factories={factories} />
    </div>
  );
}
