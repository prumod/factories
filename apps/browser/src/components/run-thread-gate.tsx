/** Run Thread controls for Questions and Gates, fenced by the displayed state sequence. */
import type { RunThreadPrompt } from "@factory/api";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Textarea } from "@ui-sdk/react/textarea";
import { LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { runAction, SignedOut } from "@/lib/api";
import { invalidateAfterRunAction } from "@/lib/run-action-cache";

/** Prompts that represent an operator wait gate in a Run Thread (excludes terminal escalations). */
export type GatePrompt = Exclude<RunThreadPrompt, { kind: "escalation" }>;

/** True when a thread prompt represents an active gate with operator controls. */
export function isGatePrompt(prompt: RunThreadPrompt | null): prompt is GatePrompt {
  return prompt !== null && prompt.kind !== "escalation";
}

/** What the controls act on: the thread, the run it is bound to, and the prompt it waits on. */
export interface GateTarget {
  factory: string;
  threadId: string;
  runId: string;
  /** The run's `stateSeq` as the thread showed it: every decision names the gate it decides, and no newer one. */
  stateSeq: number;
  /** What the run is waiting on, from the thread's prompt. */
  prompt: GatePrompt;
}

type Action = "answer" | "reply";

/** Explicit submission lifecycle of one gate instance (remounted per `stateSeq`). */
export type SubmitState =
  | { kind: "idle" }
  | { kind: "submitting"; action: Action }
  | { kind: "error"; message: string }
  | { kind: "submitted" };

function assertNever(value: never): never {
  throw new Error(`Unhandled gate prompt: ${JSON.stringify(value)}`);
}

/** The request body of `action`. `option` is the selected Question choice. */
function actionBody(action: Action, stateSeq: number, text: string, option?: string) {
  switch (action) {
    case "answer":
      return { stateSeq, answer: option ?? text };
    case "reply":
      return { stateSeq, reply: text };
    default:
      return assertNever(action);
  }
}

interface GateView {
  region: string;
  placeholder: string;
  actions: ReactNode;
}

function renderGateView(
  prompt: GatePrompt,
  opts: {
    busy: boolean;
    empty: boolean;
    submittingAction: Action | null;
    onSubmit: (action: Action, option?: string) => void;
  },
): GateView {
  const { busy, empty, submittingAction, onSubmit } = opts;
  switch (prompt.kind) {
    case "question":
      return {
        region: "Answer the question",
        placeholder: prompt.choices.length > 0 ? "Choose an answer below, or write your own" : "Write your answer",
        actions: (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {/* A choice is the answer as the Worker wrote it: one click sends it, whatever the box holds. */}
            {prompt.choices.map((choice, i) => (
              <Button
                key={`${i}:${choice}`}
                data-variant="ghost"
                disabled={busy}
                onClick={() => onSubmit("answer", choice)}
                className="h-8"
              >
                {choice}
              </Button>
            ))}
            <Button
              data-variant="solid"
              disabled={busy || empty}
              onClick={() => onSubmit("answer")}
              className="h-8 px-3.5"
            >
              {submittingAction === "answer" && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
              Send answer
            </Button>
          </div>
        ),
      };
    case "gate":
      return {
        region: `Decide at ${prompt.label}`,
        placeholder: "Write your reply",
        actions: (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              data-variant="solid"
              disabled={busy || empty}
              onClick={() => onSubmit("reply")}
              className="h-8 px-3.5"
            >
              {submittingAction === "reply" && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
              Send reply
            </Button>
          </div>
        ),
      };
    default:
      return assertNever(prompt);
  }
}

/**
 * Mount it with a key that changes whenever the run moves (its `stateSeq`): a
 * gate that comes back after a revised plan is then a new set of controls, not the submitted one.
 */
export function RunThreadGate({ target }: { target: GateTarget }) {
  const { factory, threadId, runId, stateSeq, prompt } = target;
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [submitState, setSubmitState] = useState<SubmitState>({ kind: "idle" });
  // Mirrors submitState synchronously so a second click in the same tick before React re-renders is ignored.
  const submitStateRef = useRef<SubmitState>(submitState);

  function setSubmit(next: SubmitState) {
    submitStateRef.current = next;
    setSubmitState(next);
  }

  async function submit(action: Action, option?: string) {
    const current = submitStateRef.current.kind;
    if (current === "submitting" || current === "submitted") return;
    setSubmit({ kind: "submitting", action });
    try {
      const response = await runAction(runId, action, actionBody(action, stateSeq, text, option), {
        factory,
        threadId,
      });
      if (!response.ok) {
        // The run is not at this gate any more (or the request was refused): show why, and read the run again.
        setSubmit({ kind: "error", message: response.error });
        return;
      }
      setSubmit({ kind: "submitted" });
    } catch (error_) {
      const message =
        error_ instanceof SignedOut
          ? "Your session ended. Reload the page to sign in again."
          : `The request failed: ${error_ instanceof Error ? error_.message : String(error_)}`;
      setSubmit({ kind: "error", message });
    } finally {
      await invalidateAfterRunAction(queryClient, runId, { factory, threadId });
    }
  }

  const busy = submitState.kind === "submitting" || submitState.kind === "submitted";
  const submittingAction = submitState.kind === "submitting" ? submitState.action : null;
  const empty = text.trim() === "";
  const view = renderGateView(prompt, {
    busy,
    empty,
    submittingAction,
    onSubmit: (action, option) => void submit(action, option),
  });

  return (
    <section aria-label={view.region} className="space-y-3 rounded-lg border bg-card px-4 py-3 text-sm">
      <Field name="reply">
        <FieldLabel>Reply</FieldLabel>
        <Textarea
          autoResize
          value={text}
          onValueChange={setText}
          disabled={busy}
          placeholder={view.placeholder}
          className="max-h-64 min-h-16 bg-background/60 text-sm leading-relaxed"
        />
      </Field>
      {submitState.kind === "error" && (
        <p role="alert" className="text-red-400">
          {submitState.message}
        </p>
      )}
      {view.actions}
    </section>
  );
}
