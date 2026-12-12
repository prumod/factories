import type { ForemanFollowUp, RunThreadDetail } from "@factory/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Textarea } from "@ui-sdk/react/textarea";
import { useState } from "react";
import type { ReactNode } from "react";

import { RunActionDecision } from "@/components/assistant-ui/run-actions";
import { followUpUrl, postFollowUp } from "@/lib/api";
import { invalidateAfterRunAction } from "@/lib/run-action-cache";

type ThreadTarget = Pick<RunThreadDetail, "factory" | "id" | "runId">;

const ACTION_LABELS = {
  stop: "Stop the run",
  cancel: "Cancel the run",
  restart: "Restart the run",
  rewind: "Rewind the run",
  rerun: "Rerun the Stage",
};

export function ForemanMessage({ author = "Foreman", children }: { author?: string; children: ReactNode }) {
  return (
    <div className="py-2 text-sm leading-relaxed">
      <p className="font-medium">{author}</p>
      <p className="whitespace-pre-wrap break-words">{children}</p>
    </div>
  );
}

export function ForemanProposal({ thread, turn }: { thread: ThreadTarget; turn: ForemanFollowUp }) {
  const queryClient = useQueryClient();
  const decision = useMutation({
    mutationFn: (approve: boolean) =>
      postFollowUp(`${followUpUrl(thread.factory, thread.id)}/${encodeURIComponent(turn.id)}/decision`, { approve }),
    onSettled: () =>
      invalidateAfterRunAction(queryClient, thread.runId, { factory: thread.factory, threadId: thread.id }),
  });
  const action = turn.action;
  if (!action) return null;
  const title = ACTION_LABELS[action.name];
  const status =
    action.decision &&
    {
      applying: "Applying…",
      approved: "Approved",
      rejected: "Rejected",
      expired: "The run moved on before a decision.",
      failed: "The factory could not confirm the action.",
    }[action.decision];
  return (
    <section aria-label={title} className="my-3 overflow-hidden rounded-lg border bg-card">
      <div className="space-y-1 px-4 py-3 text-sm">
        <h3 className="font-medium">{title}</h3>
        {"stage" in action && <p>Stage {action.stage}</p>}
        {status && <p role="status">{status}</p>}
        {decision.error && (
          <p role="alert" className="text-destructive">
            {decision.error.message}
          </p>
        )}
      </div>
      {!status && (
        <RunActionDecision
          busy={decision.isPending}
          confirm={title}
          approve={() => decision.mutate(true)}
          reject={() => decision.mutate(false)}
        />
      )}
    </section>
  );
}

export function ForemanComposer({ thread }: { thread: ThreadTarget }) {
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const endpoint = followUpUrl(thread.factory, thread.id);
  const send = useMutation({
    mutationFn: (message: string) => postFollowUp(endpoint, { text: message }),
    onSuccess: async () => {
      setText("");
      await queryClient.invalidateQueries({ queryKey: ["thread", thread.factory, thread.id] });
    },
  });
  return (
    <form
      action={endpoint}
      method="post"
      className="grid gap-2 border-t px-6 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && !send.isPending) send.mutate(text.trim());
      }}
    >
      <Field name="text">
        <FieldLabel>Follow-up</FieldLabel>
        <Textarea
          autoResize
          required
          maxLength={16_000}
          value={text}
          onValueChange={setText}
          readOnly={send.isPending}
          className="min-h-16"
        />
      </Field>
      {send.error && (
        <p role="alert" className="text-sm text-destructive">
          {send.error.message}
        </p>
      )}
      <Button type="submit" data-variant="solid" disabled={send.isPending} className="justify-self-end">
        Send follow-up
      </Button>
    </form>
  );
}
