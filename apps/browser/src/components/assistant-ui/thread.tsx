/**
 * The chat thread, rebuilt from assistant-ui's registry `thread` on its primitives with the
 * dashboard's look: the operator's messages as quiet bubbles on the right, the assistant's replies as
 * text under its badge, tool calls as compact rows and action approvals as cards between them, and
 * a composer docked at the bottom. The viewport follows the stream and stays put once the reader
 * scrolls up.
 */
import {
  ActionBarPrimitive,
  AuiIf,
  ComposerPrimitive,
  ErrorPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAui,
  useAuiState,
} from "@assistant-ui/react";
import type { AssistantState } from "@assistant-ui/react";
import { Button } from "@ui-sdk/react/button";
import { ArrowDown, ArrowUp, Check, Copy, Factory, Inbox, OctagonAlert, Square, Zap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { RunMilestone } from "@factory/api";
import { useContext, useMemo, useRef, useSyncExternalStore } from "react";
import type { FC, ReactNode } from "react";

import { KeptReply } from "@/components/assistant-ui/kept-reply";
import { MarkdownText } from "@/components/assistant-ui/markdown-text";
import { ToolCallRow } from "@/components/assistant-ui/tool-call";
import { ChatTabsContext, milestonesBetween } from "@/lib/chat";
import { cn } from "@/lib/utils";

/** No message yet, and none loading: the welcome shows. */
const isEmpty = (s: AssistantState) => s.thread.messages.length === 0 && !s.thread.isLoading;

/** What a Run Thread's conversation shows in place of the global chat's welcome and composer. */
export interface RunThreadView {
  /** The issue the run works on: the welcome names it. */
  issue: number;
  /** Why no message may be sent to the Foreman now; the composer is replaced by this. */
  closed?: string;
  /** What resolves the gate that closed the composer, shown under the notice. */
  gate?: ReactNode;
  /** The run's milestones in the API's order, drawn between the messages. */
  milestones: ReadonlyArray<RunMilestone>;
  renderMilestones: (milestones: ReadonlyArray<RunMilestone>) => ReactNode;
}

/** `factories`: the names of every factory the chat serves (the welcome names them). `runThread`: this conversation is one run's. */
export function Thread({ factories, runThread }: { factories: ReadonlyArray<string>; runThread?: RunThreadView }) {
  const messageTimes = useRef(new Map<string, Date>());
  return (
    <ThreadPrimitive.Root className="flex h-full min-h-0 flex-col">
      <ThreadPrimitive.Viewport
        turnAnchor="top"
        className="relative flex min-h-0 flex-1 flex-col overflow-y-auto scroll-smooth [scrollbar-gutter:stable_both-edges]"
      >
        <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col px-6 pt-8">
          <div className="mb-10 flex flex-col gap-7 empty:hidden">
            <ThreadPrimitive.Messages>
              {({ message }) => (
                <>
                  {runThread && (
                    <MilestonesBefore messageId={message.id} view={runThread} times={messageTimes.current} />
                  )}
                  {message.role === "user" ? <UserMessage /> : <AssistantMessage />}
                </>
              )}
            </ThreadPrimitive.Messages>
            {runThread && <MilestonesBefore messageId={null} view={runThread} times={messageTimes.current} />}
          </div>
          <AuiIf condition={isEmpty}>
            {runThread ? <RunThreadWelcome issue={runThread.issue} /> : <Welcome factories={factories} />}
          </AuiIf>
          <ThreadPrimitive.ViewportFooter className="sticky bottom-0 mt-auto flex flex-col gap-2 bg-background pb-5">
            <ScrollToBottom />
            {runThread?.closed ? (
              <>
                <p role="status" className="rounded-lg border bg-card px-3.5 py-3 text-sm text-muted-foreground">
                  {runThread.closed}
                </p>
                {runThread.gate}
              </>
            ) : (
              <Composer />
            )}
          </ThreadPrimitive.ViewportFooter>
        </div>
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
}

/** The assistant's badge: one chat serves every factory, so it has no factory's initial. */
function AssistantBadge({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center rounded-md bg-primary/25 text-primary-text [&_svg]:size-[60%]",
        className,
      )}
    >
      <Factory />
    </span>
  );
}

const STARTERS: Array<{ icon: LucideIcon; title: string; prompt: string }> = [
  { icon: Inbox, title: "What needs me?", prompt: "What needs me?" },
  { icon: OctagonAlert, title: "Why did a run escalate?", prompt: "Why did the latest escalated run escalate?" },
  { icon: Zap, title: "What ran lately?", prompt: "Summarize the ten newest runs." },
];

function Welcome({ factories }: { factories: ReadonlyArray<string> }) {
  const aui = useAui();
  return (
    <div className="my-auto flex flex-col items-center pb-10 text-center">
      <AssistantBadge className="size-10" />
      <h2 className="mt-5 text-xl font-semibold tracking-tight">
        {factories.length === 1 ? `Ask ${factories[0]}` : "Ask your factories"}
      </h2>
      <p className="mt-2 max-w-md text-sm leading-relaxed text-muted-foreground">
        Ask about the runs of {factories.join(", ")}, find out why one escalated, or answer, approve and retry runs.
        Anything that changes a run waits for your approval.
      </p>
      <ul className="mt-8 grid w-full max-w-xl gap-2 sm:grid-cols-3">
        {STARTERS.map(({ icon: Icon, title, prompt }) => (
          <li key={title}>
            <Button
              onClick={() => aui.thread().append(prompt)}
              className="h-full w-full flex-col items-start justify-start gap-2.5 rounded-lg border bg-card/60 p-3 text-left text-sm font-normal transition-colors hover:border-ring/60 hover:bg-card"
            >
              <Icon aria-hidden className="size-4 text-muted-foreground" />
              <span className="font-medium">{title}</span>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The milestones that come before this message; `messageId` null: those after the last one. `times`
 * keeps each message's first createdAt: the runtime can stamp a live message anew when it converts it,
 * which would pull later milestones above it.
 */
function MilestonesBefore({
  messageId,
  view,
  times,
}: {
  messageId: string | null;
  view: RunThreadView;
  times: Map<string, Date>;
}) {
  const messages = useAuiState((s) => s.thread.messages);
  const { milestones, renderMilestones } = view;
  const between = useMemo(
    () =>
      milestonesBetween(
        milestones,
        messages.map((m) => {
          if (!times.has(m.id)) times.set(m.id, m.createdAt);
          return times.get(m.id)!;
        }),
      ),
    [milestones, messages, times],
  );
  const index = messageId === null ? messages.length : messages.findIndex((m) => m.id === messageId);
  const here = between[index];
  return here?.length ? renderMilestones(here) : null;
}

function RunThreadWelcome({ issue }: { issue: number }) {
  return (
    <div className="my-auto flex flex-col items-center pb-10 text-center">
      <AssistantBadge className="size-10" />
      <h2 className="mt-5 text-xl font-semibold tracking-tight">Ask about #{issue}</h2>
      <p className="mt-2 max-w-md text-sm leading-relaxed text-muted-foreground">
        The Foreman answers about this run and can offer actions on it. Anything that changes the run waits for your
        approval.
      </p>
    </div>
  );
}

function UserMessage() {
  return (
    <MessagePrimitive.Root data-role="user" className="flex justify-end pl-16">
      <div className="max-w-full rounded-lg rounded-br-sm border bg-secondary px-3.5 py-2 text-sm leading-relaxed whitespace-pre-wrap break-words">
        <MessagePrimitive.Parts />
      </div>
    </MessagePrimitive.Root>
  );
}

/** Dots while the factory works on a reply and the reply's last part says nothing yet. */
function Working() {
  const running = useAuiState((s) => s.message.status?.type === "running");
  if (!running) return null;
  return (
    <span role="status" aria-label="Working on a reply" className="flex h-6 items-center gap-1">
      {[0, 150, 300].map((delay) => (
        <span
          key={delay}
          className="size-1.5 animate-pulse rounded-full bg-muted-foreground/70"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  );
}

const AssistantMessage: FC = () => {
  return (
    <MessagePrimitive.Root data-role="assistant" className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3.5">
      <AssistantBadge className="mt-0.5 size-6" />
      <div className="min-w-0">
        <MessagePrimitive.Parts components={{ Text: MarkdownText, Empty: Working, tools: { Fallback: ToolCallRow } }} />
        <KeptReply />
        <MessagePrimitive.Error>
          <ErrorPrimitive.Root
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-md border border-red-400/30 bg-red-400/5 px-3 py-2.5 text-sm text-red-300"
          >
            <OctagonAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            <ErrorPrimitive.Message className="min-w-0 break-words" />
          </ErrorPrimitive.Root>
        </MessagePrimitive.Error>
        <AuiIf condition={(s) => s.message.status?.type === "incomplete" && s.message.status.reason === "cancelled"}>
          <p className="mt-2 text-xs text-muted-foreground">Stopped</p>
        </AuiIf>
        {/* Only under text, at a fixed height: the bar comes and goes with the pointer, the messages below stay put. */}
        <AuiIf condition={(s) => s.message.parts.some((p) => p.type === "text")}>
          <div className="mt-1.5 -ml-1.5 h-7">
            <ActionBarPrimitive.Root
              hideWhenRunning
              autohide="not-last"
              className="flex items-center text-muted-foreground"
            >
              <ActionBarPrimitive.Copy asChild>
                <Button
                  data-variant="ghost"
                  aria-label="Copy"
                  title="Copy"
                  className="size-7 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                >
                  <AuiIf condition={(s) => s.message.isCopied}>
                    <Check aria-hidden />
                  </AuiIf>
                  <AuiIf condition={(s) => !s.message.isCopied}>
                    <Copy aria-hidden />
                  </AuiIf>
                </Button>
              </ActionBarPrimitive.Copy>
            </ActionBarPrimitive.Root>
          </div>
        </AuiIf>
      </div>
    </MessagePrimitive.Root>
  );
};

function ScrollToBottom() {
  return (
    <ThreadPrimitive.ScrollToBottom asChild>
      <Button
        aria-label="Scroll to the latest message"
        className="absolute -top-11 left-1/2 size-8 -translate-x-1/2 rounded-full bg-card shadow-md disabled:invisible [&_svg]:size-4"
      >
        <ArrowDown aria-hidden />
      </Button>
    </ThreadPrimitive.ScrollToBottom>
  );
}

const noSubscribe = () => () => undefined;

/** What the composer's footer says while a message may not be sent (lib/chat.ts ChatTabs.composer). */
const COMPOSER_HINT = {
  deciding: "A decision is on its way. You can send once it is done.",
  behind: "Another tab changed this conversation. Load it to send.",
  loading: "Loading what another tab changed…",
};

function Composer() {
  const running = useAuiState((s) => s.thread.isRunning);
  const tabs = useContext(ChatTabsContext);
  const state = useSyncExternalStore(tabs?.subscribe ?? noSubscribe, () => tabs?.composer() ?? "open");
  const locked = state !== "open";
  return (
    <ComposerPrimitive.Root onSubmit={(e) => locked && e.preventDefault()} className="relative">
      <div className="flex flex-col rounded-lg border bg-card shadow-lg shadow-black/20 transition-colors focus-within:border-ring/70">
        <ComposerPrimitive.Input
          rows={1}
          autoFocus
          placeholder="Ask about a run, or tell the factory what to do…"
          aria-label="Message"
          className="max-h-48 min-h-12 w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-sm leading-6 outline-none placeholder:text-muted-foreground/70"
        />
        <div className="flex items-center gap-2 px-2.5 pb-2.5">
          <p role={locked && !running ? "status" : undefined} className="mr-auto pl-1 text-xs text-muted-foreground/80">
            {running
              ? "The factory is answering…"
              : state !== "open"
                ? COMPOSER_HINT[state]
                : "Enter to send, Shift+Enter for a new line"}
          </p>
          {state === "behind" && !running && (
            <Button data-variant="ghost" onClick={() => tabs?.catchUp()} className="h-8 px-2.5 text-xs">
              Load latest
            </Button>
          )}
          <AuiIf condition={(s) => !s.thread.isRunning}>
            <ComposerPrimitive.Send asChild>
              <Button
                data-variant="solid"
                aria-label="Send"
                title="Send"
                disabled={locked}
                className="size-8 [&_svg]:size-4"
              >
                <ArrowUp aria-hidden />
              </Button>
            </ComposerPrimitive.Send>
          </AuiIf>
          <AuiIf condition={(s) => s.thread.isRunning}>
            <ComposerPrimitive.Cancel asChild>
              <Button aria-label="Stop" title="Stop" className="size-8 [&_svg]:size-3">
                <Square aria-hidden className="fill-current" />
              </Button>
            </ComposerPrimitive.Cancel>
          </AuiIf>
        </div>
      </div>
    </ComposerPrimitive.Root>
  );
}
