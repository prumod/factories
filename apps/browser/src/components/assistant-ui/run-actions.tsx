/**
 * The chat's action tools: answer_run, approve_run, request_changes_run and retry_run. The model calls them; nothing runs
 * until the operator decides on the card each call renders. The card says exactly what the action
 * will do; Approve runs it through the dashboard API (POST /api/dashboard/runs/:id/<action>), and
 * the outcome, a refusal or the operator's Reject goes back to the model as the call's result.
 *
 * The tools' names, parameters and result are the shared contract (@factory/api/chat). What they do,
 * in words the model reads, is the core's chat prompt (core-templates.tsx): the tools
 * carry no description of their own, and the result is data, not sentences.
 */
import { defineToolkit } from "@assistant-ui/react";
import type { ToolCallMessagePartComponent, ToolCallMessagePartProps } from "@assistant-ui/react";
import type { RunDetail } from "@factory/api";
import { ACTION_STATES, ACTION_TOOLS } from "@factory/api/chat";
import type { ActionToolArgs, ActionToolName, ActionToolResult } from "@factory/api/chat";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldDescription, FieldLabel } from "@ui-sdk/react/field";
import { Textarea } from "@ui-sdk/react/textarea";
import {
  Ban,
  CircleCheck,
  ClipboardCheck,
  ClipboardPen,
  LoaderCircle,
  MessageSquareReply,
  OctagonX,
  RotateCcw,
  TriangleAlert,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import { RunStateBadge } from "@/components/run-state";
import { api, NotFound, runAction, SignedOut } from "@/lib/api";
import type { RunActionResponse } from "@/lib/api";
import { ChatTabsContext, keptCards, RunThreadContext, startDecision } from "@/lib/chat";
import type { DecisionEnd } from "@/lib/chat";
import { runPage } from "@/lib/paths";
import { invalidateAfterRunAction } from "@/lib/run-action-cache";
import { isRecord, parseToolResult } from "@/lib/tool-result";
import { cn } from "@/lib/utils";

/** How the card shows one action tool. */
interface ActionView {
  title: string;
  icon: LucideIcon;
  /** What Approve will do, for the run the card shows. */
  effect: (issue: string) => ReactNode;
  /**
   * The operator's words the action carries, which they may edit before approving: the action's
   * body field of the same name. An optional one is sent only when it is not blank.
   */
  text?: {
    arg: "answer" | "feedback" | "note";
    label: string;
    description: (issue: string) => string;
    required: boolean;
  };
  /** The card's line once done. */
  doneTitle: string;
  /** The action in a phrase: "approve the plan". */
  verb: string;
}

const VIEWS: Record<ActionToolName, ActionView> = {
  answer_run: {
    title: "Answer the run's questions",
    icon: MessageSquareReply,
    effect: (issue) => (
      <>
        The run resumes: it goes back to the Stage that asked, with your answer, which is also posted on {issue} as a
        comment.
      </>
    ),
    text: { arg: "answer", label: "Answer", description: (issue) => `Posted on ${issue} as written.`, required: true },
    doneTitle: "Answer sent",
    verb: "answer the run's questions",
  },
  approve_run: {
    title: "Approve the plan",
    icon: ClipboardCheck,
    effect: () => (
      <>
        Approves the plan, as a <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">/factory approve</code>{" "}
        comment does. The run moves on to the Stage its plan routed to.
      </>
    ),
    doneTitle: "Plan approved",
    verb: "approve the plan",
  },
  decline_run: {
    title: "Decline the approval request",
    icon: Ban,
    effect: () => (
      <>Sends the run back to the Stage that asked, with your note, and counts toward that Stage&apos;s Rework limit.</>
    ),
    text: {
      arg: "note",
      label: "Note",
      description: () => "Why the request is declined and what the Worker should change.",
      required: true,
    },
    doneTitle: "Approval request declined",
    verb: "decline the approval request",
  },
  request_changes_run: {
    title: "Request changes to the plan",
    icon: ClipboardPen,
    effect: (issue) => (
      <>
        Sends the plan back to the Stage that wrote it, with your feedback, which that Stage&apos;s Worker reads. A
        revised plan that still needs approval returns to this gate. The feedback is kept on the run, not posted on{" "}
        {issue}.
      </>
    ),
    text: { arg: "feedback", label: "Feedback", description: () => "What the new plan should change.", required: true },
    doneTitle: "Changes requested",
    verb: "request changes to the plan",
  },
  retry_run: {
    title: "Retry the run",
    icon: RotateCcw,
    effect: (issue) => (
      <>Starts a new run of {issue}, as unassigning and reassigning the factory does. This run stays as it ended.</>
    ),
    text: {
      arg: "note",
      label: "Note for the Workers",
      description: (issue) => `Optional. The new run's Workers read it, and it is posted on ${issue}.`,
      required: false,
    },
    doneTitle: "Retry started",
    verb: "retry the run",
  },
};

const DECLINED: ActionToolResult = { status: "declined" };

/** A call's result as the card reads it: our result, or anything else as text. */
type ReadResult = ActionToolResult | { status: "other"; text: string };

function readResult(result: unknown): ReadResult {
  const v = parseToolResult(result);
  if (isRecord(v) && ["done", "refused", "declined"].includes(String(v.status))) return v as ActionToolResult;
  return { status: "other", text: typeof v === "string" ? v : JSON.stringify(v) };
}

function RunHeader({
  runId,
  run,
  loading,
  missing,
}: {
  runId: string | undefined;
  run: RunDetail | undefined;
  loading: boolean;
  missing: boolean;
}) {
  if (run) {
    return (
      <div className="flex min-w-0 items-center gap-2.5">
        <Link {...runPage(run.id)} className="min-w-0 truncate font-medium hover:underline">
          <span className="text-muted-foreground">#{run.issue.number}</span> {run.issue.title}
        </Link>
        <RunStateBadge stateClass={run.stateClass} state={run.state} />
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
    <section
      aria-label={look.title}
      data-outcome={outcome.status}
      className="my-3 flex items-start gap-3 rounded-lg border bg-card/50 px-4 py-3 text-sm"
    >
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

const noSubscribe = () => () => undefined;

/** An action call: its outcome once it has one, else the card that waits for the operator. */
function ActionCall({
  tool,
  toolCallId,
  args,
  status,
  result,
  addResult,
}: ToolCallMessagePartProps<ActionToolArgs, ActionToolResult> & { tool: ActionToolName }) {
  // Decided, here or in another tab: what the card kept for its decision is over, once its request
  // ended. What the factory did outranks an outcome that says it did nothing.
  useEffect(() => {
    if (result === undefined) return;
    const kept = keptCards.get(toolCallId);
    if (!kept?.flight && !kept?.result) {
      keptCards.delete(toolCallId);
      return;
    }
    let current = true;
    const ended: Promise<DecisionEnd> = kept.flight ?? Promise.resolve({ result: kept.result! });
    void ended.then((end) => {
      if (!current) return;
      keptCards.delete(toolCallId);
      if ("result" in end && end.result.status === "done" && readResult(result).status !== "done")
        addResult(end.result);
    });
    return () => {
      current = false;
    };
  }, [result, toolCallId, addResult]);
  if (result !== undefined) return <OutcomeCard view={VIEWS[tool]} outcome={readResult(result)} />;
  if (status.type === "incomplete") return <OutcomeCard view={VIEWS[tool]} outcome={STOPPED} />;
  return (
    <PendingCard
      tool={tool}
      toolCallId={toolCallId}
      args={args}
      streaming={status.type === "running"}
      addResult={addResult}
    />
  );
}

function PendingCard({
  tool,
  toolCallId,
  args,
  streaming,
  addResult,
}: {
  tool: ActionToolName;
  toolCallId: string;
  args: Partial<ActionToolArgs>;
  streaming: boolean;
  addResult: (result: ActionToolResult) => void;
}) {
  const view = VIEWS[tool];
  const { action } = ACTION_TOOLS[tool];
  const accepts = ACTION_STATES[action];
  const runId = args.run_id;
  const tabs = useContext(ChatTabsContext);
  const runThread = useContext(RunThreadContext);
  const queryClient = useQueryClient();
  // The model's word is not the thread's scope: a call for another run is neither loaded nor offered.
  const foreign = runThread !== null && !!runId && runId !== runThread.runId;
  const {
    data: run,
    isLoading,
    error: runError,
  } = useQuery({
    queryKey: ["run", runId],
    queryFn: () => api.run(runId!),
    enabled: !!runId && !streaming && !foreign,
  });
  const pinsSeq = ACTION_TOOLS[tool].pinsStateSeq;
  const [seenSeq, setSeenSeq] = useState<number | null>(() => keptCards.get(toolCallId)?.stateSeq ?? null);
  useEffect(() => {
    if (!pinsSeq || seenSeq !== null || !run) return;
    setSeenSeq(run.stateSeq);
    keptCards.set(toolCallId, { ...keptCards.get(toolCallId), stateSeq: run.stateSeq });
  }, [pinsSeq, seenSeq, run, toolCallId]);
  const [edited, setEdited] = useState<string | null>(() => keptCards.get(toolCallId)?.edit ?? null);
  const [recheck] = useState(() => keptCards.get(toolCallId)?.recheck === true);
  const [error, setError] = useState<string | null>(null);
  // Approve's request is on its way, from this card or the one it replaced: neither button may decide again.
  const [deciding, setDeciding] = useState(() => keptCards.get(toolCallId)?.flight !== undefined);
  const elsewhere = useSyncExternalStore(
    tabs?.subscribe ?? noSubscribe,
    () => tabs?.decidingElsewhere(toolCallId) ?? false,
  );
  const decided = useRef(false);
  const mounted = useRef(false);
  const following = useRef(false);

  const issue = run ? `issue #${run.issue.number}` : "the issue";
  const text = view.text ? (edited ?? args[view.text.arg] ?? "") : "";
  const wrongState = run && !accepts.includes(run.state);
  const atGate = runThread?.gated === true;
  const blocked =
    streaming || !runId || foreign || (view.text?.required && !text.trim()) || (pinsSeq && seenSeq === null);
  const moved = pinsSeq && run !== undefined && seenSeq !== null && run.stateSeq !== seenSeq;
  const hasEdit = !!view.text && edited !== null && edited !== (args[view.text.arg] ?? "");

  // An edit lives only in this card: the conversation does not load again under it.
  useEffect(() => (hasEdit ? tabs?.hold("edit") : undefined), [hasEdit, tabs]);

  useEffect(() => {
    mounted.current = true;
    const kept = keptCards.get(toolCallId);
    if (kept?.recheck) keptCards.set(toolCallId, { ...kept, recheck: false });
    // The factory answered while this card was away: its call gets the result now, on the live runtime.
    if (kept?.result && !decided.current) {
      decided.current = true;
      keptCards.delete(toolCallId);
      addResult(kept.result);
    } else if (kept?.flight) {
      void follow(kept.flight);
    } else {
      // The request ended between this card's first render and now, without a result.
      setDeciding(false);
    }
    return () => {
      mounted.current = false;
    };
  }, [toolCallId, addResult]);

  /** Gives the call its one result: a second decision is dropped. */
  function decide(result: ActionToolResult) {
    if (decided.current) return;
    decided.current = true;
    keptCards.delete(toolCallId);
    addResult(result);
  }

  /** Waits for the decision's request. A card that left does nothing: keptCards holds the end for the one that comes back. */
  async function follow(flight: Promise<DecisionEnd>) {
    if (following.current) return;
    following.current = true;
    setDeciding(true);
    const release = tabs?.hold("decision");
    try {
      const end = await flight;
      if (!mounted.current) return;
      if ("result" in end) return deliver(end.result);
      // No decision reached the factory: the card stays, so the operator can try again.
      setDeciding(false);
      if ("failed" in end) setError(end.failed);
    } finally {
      following.current = false;
      release?.();
    }
  }

  /** The factory's response. In a tab that fell behind, the card that comes back after the load gives it (keptCards). */
  function deliver(result: ActionToolResult) {
    if (!tabs?.behind()) return decide(result);
    if (decided.current) return;
    decided.current = true;
    tabs.catchUp();
  }

  /** Another tab stored something this one has not shown: load it first, so the operator decides on what is true now. */
  function catchUpFirst(): boolean {
    if (!tabs?.behind()) return false;
    keptCards.set(toolCallId, { ...(edited === null ? {} : { edit: edited }), recheck: true });
    tabs.catchUp();
    return true;
  }

  function reject() {
    if (decided.current || catchUpFirst() || !tabs) return;
    // Under the card's lock: a Reject cannot land while another tab's Approve is on its way.
    void tabs.claimDecision(toolCallId, async () => {
      if (mounted.current) decide(DECLINED);
    });
  }

  function approve() {
    if (decided.current || catchUpFirst() || !tabs) return;
    setError(null);
    const body = {
      ...(pinsSeq ? { stateSeq: seenSeq! } : {}),
      ...(view.text && (view.text.required || text.trim()) ? { [view.text.arg]: text } : {}),
    };
    void follow(
      startDecision(toolCallId, tabs, async () => {
        let response: RunActionResponse;
        try {
          response = await runAction(runId!, action, body, runThread ?? undefined);
        } catch (error_) {
          return {
            failed:
              error_ instanceof SignedOut
                ? "Your session ended. Reload the page to sign in again."
                : `The request failed: ${error_ instanceof Error ? error_.message : String(error_)}`,
          };
        } finally {
          // Done or refused, the factory has the action's outcome: the copies of the run are read again.
          void invalidateAfterRunAction(queryClient, runId!, runThread ?? undefined);
        }
        if (!response.ok) return { result: { status: "refused", error: response.error } };
        const { run: after, recorded } = response.result;
        return {
          result: {
            status: "done",
            run: { id: after.id, state: after.state, issue: after.issue.number, page: `/runs/${after.id}` },
            ...(text.trim() ? { text } : {}),
            ...(recorded === undefined ? {} : { recorded }),
          },
        };
      }),
    );
  }

  function edit(value: string) {
    setEdited(value);
    keptCards.set(toolCallId, { ...keptCards.get(toolCallId), edit: value });
  }

  const Icon = view.icon;
  return (
    <section
      aria-label={view.title}
      data-pending-action={tool}
      className="my-3 overflow-hidden rounded-lg border bg-card shadow-[0_1px_0_0_rgb(255_255_255/0.03)_inset]"
    >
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
        {foreign ? (
          <p className="text-red-400">This thread can act only on its own run, not on run {runId}.</p>
        ) : (
          <RunHeader runId={runId} run={run} loading={streaming || isLoading} missing={runError instanceof NotFound} />
        )}
        <p className="leading-relaxed text-muted-foreground">{view.effect(issue)}</p>
        {view.text && (
          <Field name={view.text.arg}>
            <FieldLabel>{view.text.label}</FieldLabel>
            <Textarea
              autoResize
              value={text}
              onValueChange={edit}
              disabled={streaming || deciding || elsewhere}
              className="max-h-64 min-h-16 bg-background/60 text-sm leading-relaxed"
            />
            <FieldDescription>{view.text.description(issue)}</FieldDescription>
          </Field>
        )}
        {atGate && (
          <p className="flex items-start gap-1.5 text-amber-400">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            The run is at a gate: resolve it first, and this card waits.
          </p>
        )}
        {wrongState && (
          <p className="flex items-start gap-1.5 text-amber-400">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            The run is in {run.state}; the factory takes this only in {accepts.join(" or ")}, so it will refuse.
          </p>
        )}
        {moved && (
          <p className="flex items-start gap-1.5 text-amber-400">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            The run has moved on since this card showed its plan (now in {run.state}); the factory will refuse this, so
            reject it and ask again.
          </p>
        )}
        {elsewhere && (
          <p role="status" className="text-amber-400">
            Another tab is deciding this card.
          </p>
        )}
        {recheck && !deciding && !elsewhere && (
          <p role="status" className="text-amber-400">
            Another tab changed this conversation. Check this card, then decide again.
          </p>
        )}
        {error && (
          <p role="alert" className="text-red-400">
            {error}
          </p>
        )}
      </div>
      <RunActionDecision
        busy={deciding}
        approveDisabled={blocked || elsewhere || atGate}
        rejectDisabled={streaming || elsewhere || atGate}
        approve={approve}
        reject={reject}
      />
    </section>
  );
}

export function RunActionDecision({
  busy,
  confirm,
  approveDisabled = false,
  rejectDisabled = false,
  approve,
  reject,
}: {
  busy: boolean;
  confirm?: string;
  approveDisabled?: boolean;
  rejectDisabled?: boolean;
  approve: () => void;
  reject: () => void;
}) {
  return (
    <footer className="flex items-center gap-2 border-t bg-background/40 px-4 py-2.5">
      <p className="mr-auto text-xs text-muted-foreground">Nothing changes until you approve.</p>
      <Button
        data-variant="ghost"
        disabled={busy || rejectDisabled}
        onClick={reject}
        className="h-8 text-muted-foreground hover:text-foreground"
      >
        Reject
      </Button>
      <Button
        data-variant="solid"
        disabled={busy || approveDisabled}
        aria-busy={busy}
        onClick={approve}
        data-agent-confirm={confirm}
        className="h-8 px-3.5"
      >
        {busy && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
        {busy && (
          <span role="status" className="sr-only">
            Approving
          </span>
        )}
        Approve
      </Button>
    </footer>
  );
}

/** One action tool as the model is offered it: the contract's parameters, and its calls rendered as cards. */
function actionTool(name: ActionToolName) {
  const render: ToolCallMessagePartComponent<ActionToolArgs, ActionToolResult> = (props) => (
    <ActionCall {...props} tool={name} />
  );
  // No description: the chat prompt says what the tool does.
  return { description: "", parameters: ACTION_TOOLS[name].parameters, render };
}

export const runActions = defineToolkit({
  answer_run: actionTool("answer_run"),
  approve_run: actionTool("approve_run"),
  decline_run: actionTool("decline_run"),
  request_changes_run: actionTool("request_changes_run"),
  retry_run: actionTool("retry_run"),
});
