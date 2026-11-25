/**
 * Keeps a reply that holds action calls (run-actions.tsx) in the chat's history: stored paused once
 * its run ends, and again each time one of its calls gets its result (lib/chat.ts keepReply). A
 * reply the backend did not store says so under it.
 */
import { useAuiState } from "@assistant-ui/react";
import { TriangleAlert } from "lucide-react";
import { useContext, useEffect, useState } from "react";

import { actionCallsState, ChatHistoryContext } from "@/lib/chat";

export function KeptReply() {
  const history = useContext(ChatHistoryContext);
  const message = useAuiState((s) => s.message);
  const settled = message.status?.type !== "running";
  const state = actionCallsState(message);
  // The effect's key for the state: a new object each render, the same calls answered keep it.
  const stateKey = state && `${state.decided}:${state.answered.join(",")}`;
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (!history || !settled || stateKey === null) return;
    let current = true;
    history.keepReply(message.parentId, message).then(
      () => current && setFailure(null),
      (error: unknown) => current && setFailure(error instanceof Error ? error.message : String(error)),
    );
    return () => {
      current = false;
    };
    // Once per state of the reply's calls: the message object changes with every part that streams.
  }, [history, settled, stateKey, message.id]);

  if (!failure) return null;
  return (
    <p role="alert" className="mt-2 flex items-start gap-1.5 text-xs text-amber-400">
      <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      The chat could not save this reply ({failure}). After a reload it may be missing, or show your decisions undone.
    </p>
  );
}
