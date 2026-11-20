/**
 * The chat's action tools: answer_run, approve_run and retry_run. The model calls them; nothing runs
 * until the operator decides on the card each call renders. The card says exactly what the action
 * will do; Approve runs it through the dashboard API (POST /api/dashboard/runs/:id/<action>), and
 * the outcome, a refusal or the operator's Reject goes back to the model as the call's result.
 *
 * The tools' names, parameters and result are the shared contract (@factory/api/chat). What they do,
 * in words the model reads, is the definition's chat prompt (config/prompts/chat.tsx): the tools
 * carry no description of their own, and the result is data, not sentences.
 */
import { defineToolkit, type ToolCallMessagePartComponent, type ToolCallMessagePartProps } from "@assistant-ui/react";
import type { RunDetail, RunStateClass } from "@factory/api";
import { ACTION_TOOLS, type ActionToolArgs, type ActionToolName, type ActionToolResult } from "@factory/api/chat";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldDescription, FieldLabel } from "@ui-sdk/react/field";
import { Textarea } from "@ui-sdk/react/textarea";
import { Ban, CircleCheck, ClipboardCheck, LoaderCircle, MessageSquareReply, OctagonX, RotateCcw, TriangleAlert, type LucideIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { RunStateBadge } from "@/components/run-state";
import { api, NotFound, runAction, SignedOut, type RunActionResponse } from "@/lib/api";
import { runPage } from "@/lib/paths";
import { cn } from "@/lib/utils";

/** How the card shows one action tool. */
interface ActionView {
  title: string;
  icon: LucideIcon;
  /** The states the factory accepts the action in (engine.ts ACTION_STATES): another one gets a warning. */
  accepts: readonly string[];
  /** What Approve will do, for the run the card shows. */
  effect: (issue: string) => ReactNode;
  /** The operator's words the action carries, which they may edit before approving. */
  text?: { arg: "answer" | "note"; label: string; description: (issue: string) => string; required: boolean };
  /** Runs the action with the operator's words (`text`, when the action carries them). */
  execute: (runId: string, text: string) => Promise<RunActionResponse>;
  /** The card's line once done. */
  doneTitle: string;
  /** The action in a phrase: "approve the plan". */
  verb: string;
}

const VIEWS: Record<ActionToolName, ActionView> = {
  answer_run: {
    title: "Answer the run's questions",
    icon: MessageSquareReply,
    accepts: ["NEEDS_INFO"],
    effect: (issue) => <>The run resumes: it goes back to TRIAGE with your answer, which is also posted on {issue} as a comment.</>,
    text: { arg: "answer", label: "Answer", description: (issue) => `Posted on ${issue} as written.`, required: true },
    execute: (runId, text) => runAction(runId, "answer", { answer: text }),
    doneTitle: "Answer sent",
    verb: "answer the run's questions",
  },
  approve_run: {
    title: "Approve the plan",
    icon: ClipboardCheck,
    accepts: ["AWAIT_PLAN_APPROVAL"],
    effect: () => (
      <>
        Approves the plan, as a <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">/factory approve</code> comment does. The run moves on to IMPLEMENT.
      </>
    ),
    execute: (runId) => runAction(runId, "approve"),
    doneTitle: "Plan approved",
    verb: "approve the plan",
  },
  retry_run: {
    title: "Retry the run",
    icon: RotateCcw,
    accepts: ["ESCALATED", "REJECTED"],
    effect: (issue) => <>Starts a new run of {issue}, as unassigning and reassigning the factory does. This run stays as it ended.</>,
    text: { arg: "note", label: "Note for the agents", description: (issue) => `Optional. The new run's agents read it, and it is posted on ${issue}.`, required: false },
    execute: (runId, text) => runAction(runId, "retry", text.trim() ? { note: text } : {}),
    doneTitle: "Retry started",
    verb: "retry the run",
  },
};

const DECLINED: ActionToolResult = { status: "declined" };

/** A call's result as the card reads it: our result, or anything else as text. */
type ReadResult = ActionToolResult | { status: "other"; text: string };

/** The result as stored on the call: an object, or JSON text once it went through the agent. */
function readResult(result: unknown): ReadResult {
  let v = result;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return { status: "other", text: v as string };
    }
  }
  if (typeof v === "object" && v !== null && "status" in v && ["done", "refused", "declined"].includes(String(v.status))) return v as ActionToolResult;
  return { status: "other", text: JSON.stringify(v) };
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

/** The card of a call that has its result, or was stopped before the operator decided. */
function OutcomeCard({ view, outcome }: { view: ActionView; outcome: ReadResult }) {
  const look = {
    done: { icon: CircleCheck, tone: "text-emerald-400", title: view.doneTitle },
    refused: { icon: OctagonX, tone: "text-red-400", title: `The factory refused to ${view.verb}` },
    declined: { icon: Ban, tone: "text-muted-foreground", title: `You chose not to ${view.verb}` },
    other: { icon: Ban, tone: "text-muted-foreground", title: `Not done: ${view.verb}` },
  }[outcome.status];
  const Icon = look.icon;
  return (
    <section aria-label={look.title} data-outcome={outcome.status} className="my-3 flex items-start gap-3 rounded-lg border bg-card/50 px-4 py-3 text-sm">
      <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", look.tone)} />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-medium">{look.title}</p>
        {outcome.status === "refused" && <p className="text-red-300">{outcome.error}</p>}
        {outcome.status === "declined" && <p className="text-muted-foreground">Nothing changed.</p>}
        {outcome.status === "other" && <p className="text-muted-foreground">{outcome.text}</p>}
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

const STOPPED: ReadResult = { status: "other", text: "Stopped before you decided." };

/** An action call: its outcome once it has one, else the card that waits for the operator. */
function ActionCall({ tool, args, status, result, addResult }: ToolCallMessagePartProps<ActionToolArgs, ActionToolResult> & { tool: ActionToolName }) {
  if (result !== undefined) return <OutcomeCard view={VIEWS[tool]} outcome={readResult(result)} />;
  if (status.type === "incomplete") return <OutcomeCard view={VIEWS[tool]} outcome={STOPPED} />;
  return <PendingCard tool={tool} args={args} streaming={status.type === "running"} addResult={addResult} />;
}

function PendingCard({ tool, args, streaming, addResult }: { tool: ActionToolName; args: Partial<ActionToolArgs>; streaming: boolean; addResult: (result: ActionToolResult) => void }) {
  const view = VIEWS[tool];
  const runId = args.run_id;
  const { data: run, isLoading, error: runError } = useQuery({ queryKey: ["run", runId], queryFn: () => api.run(runId!), enabled: !!runId && !streaming });
  const [edited, setEdited] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Approve's request is on its way: neither button may decide again. The ref holds it between renders.
  const [deciding, setDeciding] = useState(false);
  const decided = useRef(false);

  const issue = run ? `issue #${run.issue.number}` : "the issue";
  const text = view.text ? (edited ?? args[view.text.arg] ?? "") : "";
  const wrongState = run && !view.accepts.includes(run.state);
  const blocked = streaming || !runId || (view.text?.required && !text.trim());

  /** Gives the call its one result: a second decision is dropped. */
  function decide(result: ActionToolResult) {
    if (decided.current) return;
    decided.current = true;
    addResult(result);
  }

  async function approve() {
    if (decided.current) return;
    setError(null);
    setDeciding(true);
    let response: RunActionResponse;
    try {
      response = await view.execute(runId!, text);
    } catch (e) {
      // No decision reached the factory: the card stays, so the operator can try again.
      setDeciding(false);
      setError(e instanceof SignedOut ? "Your session ended. Reload the page to sign in again." : `The request failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!response.ok) return decide({ status: "refused", error: response.error });
    const { run: after, recorded } = response.result;
    decide({
      status: "done",
      run: { id: after.id, state: after.state, issue: after.issue.number, page: `/runs/${after.id}` },
      ...(text.trim() ? { text } : {}),
      ...(recorded === undefined ? {} : { recorded }),
    });
  }

  const Icon = view.icon;
  return (
    <section aria-label={view.title} data-pending-action={tool} className="my-3 overflow-hidden rounded-lg border bg-card shadow-[0_1px_0_0_rgb(255_255_255/0.03)_inset]">
      <header className="flex items-center gap-2.5 border-b px-4 py-2.5">
        <span aria-hidden className="flex size-6 items-center justify-center rounded-md bg-amber-400/10 text-amber-400">
          <Icon className="size-3.5" />
        </span>
        <h3 className="text-sm font-medium">{view.title}</h3>
        <span className="ml-auto flex items-center gap-1.5 text-xs text-amber-400">
          {streaming && <LoaderCircle aria-hidden className="size-3 animate-spin" />}
          Waiting for you
        </span>
      </header>
      <div className="space-y-3 px-4 py-3.5 text-sm">
        <RunHeader runId={runId} run={run} loading={streaming || isLoading} missing={runError instanceof NotFound} />
        <p className="leading-relaxed text-muted-foreground">{view.effect(issue)}</p>
        {view.text && (
          <Field name={view.text.arg}>
            <FieldLabel>{view.text.label}</FieldLabel>
            <Textarea autoResize value={text} onValueChange={setEdited} disabled={streaming || deciding} className="max-h-64 min-h-16 bg-background/60 text-sm leading-relaxed" />
            <FieldDescription>{view.text.description(issue)}</FieldDescription>
          </Field>
        )}
        {wrongState && (
          <p className="flex items-start gap-1.5 text-amber-400">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            The run is in {run.state}; the factory takes this only in {view.accepts.join(" or ")}, so it will refuse.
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
        <Button data-variant="ghost" disabled={streaming || deciding} onClick={() => decide(DECLINED)} className="h-8 text-muted-foreground hover:text-foreground">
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

/** One action tool as the model is offered it: the contract's parameters, and its calls rendered as cards. */
function actionTool(name: ActionToolName) {
  const render: ToolCallMessagePartComponent<ActionToolArgs, ActionToolResult> = (props) => <ActionCall {...props} tool={name} />;
  // No description: the chat prompt says what the tool does.
  return { description: "", parameters: ACTION_TOOLS[name].parameters, render };
}

export const runActions = defineToolkit({
  answer_run: actionTool("answer_run"),
  approve_run: actionTool("approve_run"),
  retry_run: actionTool("retry_run"),
});
