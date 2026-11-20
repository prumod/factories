/**
 * The chat's action tools: answer_run, approve_run and retry_run. The model calls them; nothing runs
 * until the operator decides on the card each call renders. The card says exactly what the action
 * will do; Approve runs it through the dashboard API (POST /api/dashboard/runs/:id/<action>), and
 * the outcome, a refusal or the operator's Reject goes back to the model as the call's result.
 */
import { defineToolkit, useAuiState, type ThreadMessage, type ToolCallMessagePartComponent, type ToolCallMessagePartProps } from "@assistant-ui/react";
import type { RunDetail, RunStateClass, RunSummary } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldDescription, FieldLabel } from "@ui-sdk/react/field";
import { Textarea } from "@ui-sdk/react/textarea";
import { Ban, CircleCheck, ClipboardCheck, LoaderCircle, MessageSquareReply, OctagonX, RotateCcw, TriangleAlert, type LucideIcon } from "lucide-react";
import { useContext, useEffect, useState, type ReactNode } from "react";

import { RunStateBadge } from "@/components/run-state";
import { api, NotFound, runAction, SignedOut, type RunAction, type RunActionResponse } from "@/lib/api";
import { ChatHistoryContext } from "@/lib/chat";
import { runPage } from "@/lib/paths";
import { cn } from "@/lib/utils";

/** What the model gets back: what happened, in a sentence it can report, and the facts. */
export type ActionOutcome =
  | { status: "done"; message: string; run: { id: string; state: string; issue: number; page: string }; text?: string; recorded?: boolean }
  | { status: "refused"; message: string; error: string }
  | { status: "declined"; message: string };

interface ActionArgs {
  run_id?: string;
  answer?: string;
  note?: string;
}

interface Spec {
  action: RunAction;
  title: string;
  icon: LucideIcon;
  /** The states the factory accepts the action in (engine.ts ACTION_STATES). */
  accepts: readonly string[];
  /** What Approve will do, for the run the card shows. */
  effect: (issue: string) => ReactNode;
  /** The operator's words the action carries, which they may edit before approving. */
  text?: { arg: "answer" | "note"; label: string; description: (issue: string) => string; required: boolean };
  /** The model's sentence for a done action. */
  done: (run: RunSummary, recorded: boolean | undefined) => string;
  /** The card's line once done. */
  doneTitle: string;
  /** The action in a phrase: "approve the plan". */
  verb: string;
}

const SPECS: Record<"answer_run" | "approve_run" | "retry_run", Spec> = {
  answer_run: {
    action: "answer",
    title: "Answer the run's questions",
    icon: MessageSquareReply,
    accepts: ["NEEDS_INFO"],
    effect: (issue) => <>The run resumes: it goes back to TRIAGE with your answer, which is also posted on {issue} as a comment.</>,
    text: { arg: "answer", label: "Answer", description: (issue) => `Posted on ${issue} as written.`, required: true },
    done: (run, recorded) =>
      `The operator approved. The run resumed with the answer and is now in ${run.state}.` +
      (recorded === false ? " Posting the answer on the issue failed, so the issue lacks it." : " The answer was also posted on the issue."),
    doneTitle: "Answer sent",
    verb: "answer the run's questions",
  },
  approve_run: {
    action: "approve",
    title: "Approve the plan",
    icon: ClipboardCheck,
    accepts: ["AWAIT_PLAN_APPROVAL"],
    effect: () => (
      <>
        Approves the plan, as a <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">/factory approve</code> comment does. The run moves on to IMPLEMENT.
      </>
    ),
    done: (run) => `The operator approved. The plan is approved, and the run is now in ${run.state}.`,
    doneTitle: "Plan approved",
    verb: "approve the plan",
  },
  retry_run: {
    action: "retry",
    title: "Retry the run",
    icon: RotateCcw,
    accepts: ["ESCALATED", "REJECTED"],
    effect: (issue) => <>Starts a new run of {issue}, as unassigning and reassigning the factory does. This run stays as it ended.</>,
    text: { arg: "note", label: "Note for the agents", description: (issue) => `Optional. The new run's agents read it, and it is posted on ${issue}.`, required: false },
    done: (run, recorded) =>
      `The operator approved. A new run of the issue started: ${run.id}, now in ${run.state}.` +
      (recorded === false ? " Posting the note on the issue failed, so the issue lacks it." : recorded ? " The note was also posted on the issue." : ""),
    doneTitle: "Retry started",
    verb: "retry the run",
  },
};

const DECLINED: ActionOutcome = { status: "declined", message: "The operator rejected the action. Nothing changed." };

/** The result as the card reads it: an object, or JSON text once it went through the agent. */
function outcomeOf(result: unknown): ActionOutcome | { status: "other"; message: string } {
  let v = result;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return { status: "other", message: v as string };
    }
  }
  if (typeof v === "object" && v !== null && "status" in v && "message" in v) return v as ActionOutcome;
  return { status: "other", message: JSON.stringify(v) };
}

function RunHeader({ runId, run, loading, missing }: { runId: string | undefined; run: RunDetail | undefined; loading: boolean; missing: boolean }) {
  if (run) {
    return (
      <div className="flex min-w-0 items-center gap-2.5">
        <Link {...runPage(run.id)} className="min-w-0 truncate font-medium hover:underline">
          <span className="text-muted-foreground">#{run.issue.number}</span> {run.issue.title}
        </Link>
        <RunStateBadge stateClass={run.stateClass as RunStateClass} state={run.state} />
      </div>
    );
  }
  if (loading) return <div aria-hidden className="h-5 w-2/3 animate-pulse rounded bg-muted" />;
  return <p className="text-red-400">{missing ? `There is no run ${runId}.` : `Run ${runId ?? "?"}`}</p>;
}

/** The card once the call has its result. */
function Decided({ spec, outcome }: { spec: Spec; outcome: ReturnType<typeof outcomeOf> }) {
  const view = {
    done: { icon: CircleCheck, tone: "text-emerald-400", title: spec.doneTitle },
    refused: { icon: OctagonX, tone: "text-red-400", title: `The factory refused to ${spec.verb}` },
    declined: { icon: Ban, tone: "text-muted-foreground", title: `You chose not to ${spec.verb}` },
    other: { icon: Ban, tone: "text-muted-foreground", title: `Not done: ${spec.verb}` },
  }[outcome.status];
  const Icon = view.icon;
  const detail =
    outcome.status === "done"
      ? null
      : outcome.status === "refused"
        ? outcome.error
        : outcome.status === "declined"
          ? "Nothing changed."
          : outcome.message;
  return (
    <section aria-label={view.title} data-outcome={outcome.status} className="my-3 flex items-start gap-3 rounded-lg border bg-card/50 px-4 py-3 text-sm">
      <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", view.tone)} />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-medium">{view.title}</p>
        {detail && <p className={cn(outcome.status === "refused" ? "text-red-300" : "text-muted-foreground")}>{detail}</p>}
        {outcome.status === "done" && (
          <p className="text-muted-foreground">
            The run is now in <span className="text-foreground">{outcome.run.state}</span>.{" "}
            <Link {...runPage(outcome.run.id)} className="font-medium text-primary-text hover:underline">
              Open the run
            </Link>
          </p>
        )}
        {outcome.status === "done" && outcome.recorded === false && (
          <p role="status" className="flex items-start gap-1.5 text-amber-400">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            It took effect, but posting it on the issue failed: the issue does not have it.
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * Keeps the reply that holds this card in the chat's history. The AG-UI runtime (react-ag-ui
 * 0.1.11) stores a reply paused on an interrupt or an approval gate, but never one paused on a
 * frontend tool call, nor that reply once the call has its result: after a reload the card and the
 * model's words before it were gone. So the card stores its reply: once paused, so a reload shows it
 * still waiting, and once decided, as complete, so a reload shows the outcome and does not resume.
 */
function useKeptInHistory(streaming: boolean, decided: boolean) {
  const history = useContext(ChatHistoryContext);
  const message = useAuiState((s) => s.message);
  useEffect(() => {
    if (!history?.update || streaming || message.role !== "assistant") return;
    const { id, createdAt, role, content, metadata } = message;
    const status = decided ? ({ type: "complete", reason: "unknown" } as const) : message.status;
    history.update({ parentId: message.parentId, message: { id, createdAt, role, content, metadata, status } as ThreadMessage }).catch(() => undefined);
    // Once per state of the card: the message object changes with every part that streams.
  }, [history, streaming, decided, message.id]);
}

function ActionCard({ spec, args, status, result, addResult }: ToolCallMessagePartProps<ActionArgs, ActionOutcome> & { spec: Spec }) {
  const streaming = status.type === "running";
  const runId = args.run_id;
  const pending = result === undefined && status.type !== "incomplete";
  const { data: run, isLoading, error: runError } = useQuery({
    queryKey: ["run", runId],
    queryFn: () => api.run(runId!),
    enabled: !!runId && !streaming && pending,
  });
  const [edited, setEdited] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useKeptInHistory(streaming, result !== undefined);

  if (!pending) {
    return <Decided spec={spec} outcome={result === undefined ? { status: "other", message: "Stopped before you decided." } : outcomeOf(result)} />;
  }

  const issue = run ? `issue #${run.issue.number}` : "the issue";
  const text = spec.text ? (edited ?? args[spec.text.arg] ?? "") : undefined;
  const wrongState = run && !spec.accepts.includes(run.state);
  const blocked = streaming || !runId || (spec.text?.required && !text?.trim());

  async function approve() {
    setError(null);
    let response: RunActionResponse;
    try {
      response =
        spec.action === "answer"
          ? await runAction(runId!, "answer", { answer: text! })
          : spec.action === "retry"
            ? await runAction(runId!, "retry", text?.trim() ? { note: text } : {})
            : await runAction(runId!, "approve");
    } catch (e) {
      // No decision reached the factory: the card stays, so the operator can try again.
      setError(e instanceof SignedOut ? "Your session ended. Reload the page to sign in again." : `The request failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!response.ok) {
      addResult({ status: "refused", error: response.error, message: `The operator approved, but the factory refused: ${response.error}. Nothing changed.` });
      return;
    }
    const { run: after, recorded } = response.result;
    addResult({
      status: "done",
      message: spec.done(after, recorded),
      run: { id: after.id, state: after.state, issue: after.issue.number, page: `/runs/${after.id}` },
      ...(text?.trim() ? { text } : {}),
      ...(recorded === undefined ? {} : { recorded }),
    });
  }

  const Icon = spec.icon;
  return (
    <section aria-label={spec.title} data-pending-action={spec.action} className="my-3 overflow-hidden rounded-lg border bg-card shadow-[0_1px_0_0_rgb(255_255_255/0.03)_inset]">
      <header className="flex items-center gap-2.5 border-b px-4 py-2.5">
        <span aria-hidden className="flex size-6 items-center justify-center rounded-md bg-amber-400/10 text-amber-400">
          <Icon className="size-3.5" />
        </span>
        <h3 className="text-sm font-medium">{spec.title}</h3>
        <span className="ml-auto flex items-center gap-1.5 text-xs text-amber-400">
          {streaming && <LoaderCircle aria-hidden className="size-3 animate-spin" />}
          Waiting for you
        </span>
      </header>
      <div className="space-y-3 px-4 py-3.5 text-sm">
        <RunHeader runId={runId} run={run} loading={streaming || isLoading} missing={runError instanceof NotFound} />
        <p className="leading-relaxed text-muted-foreground">{spec.effect(issue)}</p>
        {spec.text && (
          <Field name={spec.text.arg}>
            <FieldLabel>{spec.text.label}</FieldLabel>
            <Textarea autoResize value={text} onValueChange={setEdited} disabled={streaming} className="max-h-64 min-h-16 bg-background/60 text-sm leading-relaxed" />
            <FieldDescription>{spec.text.description(issue)}</FieldDescription>
          </Field>
        )}
        {wrongState && (
          <p className="flex items-start gap-1.5 text-amber-400">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            The run is in {run.state}; the factory takes this only in {spec.accepts.join(" or ")}, so it will refuse.
          </p>
        )}
        {error && (
          <p role="alert" className="text-red-400">
            {error}
          </p>
        )}
      </div>
      <footer className="flex items-center gap-2 border-t bg-background/40 px-4 py-2.5">
        <p className="mr-auto text-xs text-muted-foreground">Nothing changes until you approve.</p>
        <Button data-variant="ghost" disabled={streaming} onClick={() => addResult(DECLINED)} className="h-8 text-muted-foreground hover:text-foreground">
          Reject
        </Button>
        <Button data-variant="solid" disabled={blocked} onClick={approve} pendingAnnouncement="Approving" className="h-8 px-3.5">
          <LoaderCircle aria-hidden data-show="pending" className="size-3.5 animate-spin" />
          Approve
        </Button>
      </footer>
    </section>
  );
}

const card = (name: keyof typeof SPECS): ToolCallMessagePartComponent<ActionArgs, ActionOutcome> =>
  function Card(props) {
    return <ActionCard {...props} spec={SPECS[name]} />;
  };

const RUN_ID = { type: "string", description: "The run's id, as list_runs or get_run give it." } as const;
const DECIDES =
  "The operator sees what the action will do and approves or rejects it; nothing changes before that. The result's status says what happened: " +
  "done (with the run as it is now), refused (the factory refused it; nothing changed) or declined (the operator rejected it; nothing changed).";

/** The action tools, as the model sees them: their names and parameters are the chat prompt's (config/prompts/chat.tsx). */
export const runActions = defineToolkit({
  answer_run: {
    description: `Answer the questions of a run that waits in NEEDS_INFO, in the operator's words. The run resumes with the answer, and the answer is posted on the run's issue. The operator may edit the answer before approving. ${DECIDES}`,
    parameters: {
      type: "object",
      properties: { run_id: RUN_ID, answer: { type: "string", description: "The answer to the run's questions, as the operator gave it." } },
      required: ["run_id", "answer"],
    },
    render: card("answer_run"),
  },
  approve_run: {
    description: `Approve the plan of a run that waits in AWAIT_PLAN_APPROVAL, as a \`/factory approve\` comment does: the run moves on to IMPLEMENT. ${DECIDES}`,
    parameters: { type: "object", properties: { run_id: RUN_ID }, required: ["run_id"] },
    render: card("approve_run"),
  },
  retry_run: {
    description: `Retry a run that ended ESCALATED or REJECTED, as unassigning and reassigning the factory does: a new run of the issue starts, and the old one stays as it ended. An optional note goes to the new run's agents and is posted on the issue. ${DECIDES}`,
    parameters: {
      type: "object",
      properties: { run_id: RUN_ID, note: { type: "string", description: "Optional: a note for the new run's agents, in the operator's words." } },
      required: ["run_id"],
    },
    render: card("retry_run"),
  },
});
