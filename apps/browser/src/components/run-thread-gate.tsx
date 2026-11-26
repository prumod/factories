/**
 * The controls that resolve a Run Thread's gate in place of the Foreman's composer: a reply to a
 * NEEDS_INFO run's questions, Approve or Request changes on an AWAIT_PLAN_APPROVAL run's plan, and at a
 * blueprint gate, one button per route it declares and a reply. Each sends one action through the
 * thread's own route (the backend acts only on the thread's run), carrying the run's stateSeq as the
 * page showed it. The thread's milestones then show the resolution, derived from the run's records.
 */
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Textarea } from "@ui-sdk/react/textarea";
import { LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";

import type { RunThreadGateState } from "@factory/api/chat";

import { runAction, SignedOut } from "@/lib/api";
import { invalidateAfterRunAction } from "@/lib/run-action-cache";

/** A route button of a blueprint gate: its target Stage, and its button text when the definition gives one. */
export interface GateRoute {
  to: string;
  when: string;
  label: string | null;
}

/** What the controls act on: the thread, and the run it is bound to. */
export interface GateTarget {
  factory: string;
  threadId: string;
  runId: string;
  /** The run's `stateSeq` as the thread showed it: every decision names the gate it decides, and no newer one. */
  stateSeq: number;
  /** The gate the run is at. */
  state: RunThreadGateState;
  /** A blueprint gate's label and route buttons, from the thread's prompt; absent at a fixed gate. */
  gate?: { label: string; routes: Array<GateRoute> };
}

type Action = "answer" | "approve" | "request-changes" | "route" | "reply";

const REGIONS = { NEEDS_INFO: "Answer the run's questions", AWAIT_PLAN_APPROVAL: "Review the plan" } as const;

/**
 * Mount it with a key that changes whenever the run moves (its `stateSeq`): a
 * gate that comes back after a revised plan is then a new set of controls, not the submitted one.
 */
export function RunThreadGate({ target }: { target: GateTarget }) {
  const { factory, threadId, runId, stateSeq, state, gate } = target;
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [sending, setSending] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  // One submit per gate: set at once, so a second click in the same tick finds it taken.
  const submitted = useRef(false);
  const atPlan = state === "AWAIT_PLAN_APPROVAL";
  const blueprintGate = gate !== undefined;

  async function submit(action: Action, route?: string) {
    if (submitted.current) return;
    submitted.current = true;
    setSending(action);
    setError(null);
    try {
      const body =
        action === "answer"
          ? { answer: text }
          : action === "request-changes"
            ? { stateSeq, feedback: text }
            : action === "route"
              ? { stateSeq, route }
              : action === "reply"
                ? { stateSeq, reply: text }
                : { stateSeq };
      const response = await runAction(runId, action, body, { factory, threadId });
      if (!response.ok) {
        // The run is not at this gate any more (or the request was refused): show why, and read the run again.
        submitted.current = false;
        setError(response.error);
      }
    } catch (error_) {
      submitted.current = false;
      setError(error_ instanceof SignedOut ? "Your session ended. Reload the page to sign in again." : `The request failed: ${error_ instanceof Error ? error_.message : String(error_)}`);
    } finally {
      setSending(null);
      await invalidateAfterRunAction(queryClient, runId, { factory, threadId });
    }
  }

  const busy = submitted.current || sending !== null;
  const empty = text.trim() === "";
  const region = blueprintGate ? `Decide at ${gate.label}` : REGIONS[state as keyof typeof REGIONS];
  return (
    <section aria-label={region} className="space-y-3 rounded-lg border bg-card px-4 py-3 text-sm">
      <Field name="reply">
        <FieldLabel>Reply</FieldLabel>
        <Textarea
          autoResize
          value={text}
          onValueChange={setText}
          disabled={busy}
          placeholder={blueprintGate ? "Reply to the gate, or choose a route below" : atPlan ? "Say what the plan should change, then send it back" : "Answer the questions above"}
          className="max-h-64 min-h-16 bg-background/60 text-sm leading-relaxed"
        />
      </Field>
      {error && (
        <p role="alert" className="text-red-400">
          {error}
        </p>
      )}
      {blueprintGate ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {gate.routes.map((r) => (
            <Button key={r.to} data-variant="ghost" disabled={busy} title={r.when} onClick={() => void submit("route", r.to)} className="h-8">
              {sending === "route" && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
              {r.label ?? r.to}
            </Button>
          ))}
          <Button data-variant="solid" disabled={busy || empty} onClick={() => void submit("reply")} className="h-8 px-3.5">
            {sending === "reply" && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
            Send reply
          </Button>
        </div>
      ) : (
        <div className="flex items-center justify-end gap-2">
          {atPlan ? (
            <>
              <Button data-variant="ghost" disabled={busy || empty} onClick={() => void submit("request-changes")} className="h-8">
                {sending === "request-changes" && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
                Request changes
              </Button>
              {/* Approve sends no text: a reply left in the box would be lost, so it is sent back or cleared first. */}
              <Button data-variant="solid" disabled={busy || !empty} title={empty ? undefined : "Clear the reply to approve, or send it with Request changes"} onClick={() => void submit("approve")} className="h-8 px-3.5">
                {sending === "approve" && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
                Approve
              </Button>
            </>
          ) : (
            <Button data-variant="solid" disabled={busy || empty} onClick={() => void submit("answer")} className="h-8 px-3.5">
              {sending === "answer" && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
              Send answer
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
