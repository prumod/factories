/** The top of a run's page, like a GitHub Actions run or a Vercel deployment: what the run is about, where it stands, how long it took and where its work lives. */
import type { RunDetail } from "@factory/api";
import { isTerminalState } from "@factory/api/run-states";
import { CircleDot, GitBranch, GitPullRequest } from "lucide-react";
import type { ReactNode } from "react";

import { RUN_STATE_CLASSES, RunStateBadge } from "@/components/run-state";
import { RunLifecycleButtons, useRunLifecycleControls } from "@/components/run/run-controls";
import { duration, startTime } from "@/lib/format";
import { useNow } from "@/lib/use-now";
import { cn } from "@/lib/utils";

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">{children}</dd>
    </div>
  );
}

function ExternalLink({
  href,
  label,
  icon: Icon,
  children,
}: {
  href: string;
  label: string;
  icon: typeof GitBranch;
  children: ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label={label}
      className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground hover:text-foreground hover:underline"
    >
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate">{children}</span>
    </a>
  );
}

const fixAttempts = (n: number) => (n === 0 ? "No fix attempts" : n === 1 ? "1 fix attempt" : `${n} fix attempts`);

export function RunSummary({ run, action }: { run: RunDetail; action?: ReactNode }) {
  const now = useNow();
  const controls = useRunLifecycleControls(run);
  const stoppedAt = run.endedAt ?? run.stop?.at ?? null;
  const total = (stoppedAt ? Date.parse(stoppedAt) : now) - Date.parse(run.startedAt);
  const { icon: ReasonIcon, tone } = RUN_STATE_CLASSES[run.stateClass];
  // A run stored before the definition format was recorded is read only; while it is unfinished, Cancel is its way out.
  const openWithoutDefinition = run.readOnly === true && !isTerminalState(run.state);
  return (
    <section aria-label="Run summary" className="border-b px-6 py-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <h2 className="text-lg font-semibold">
          {run.issue.title}{" "}
          {run.kind !== "question" && <span className="font-normal text-muted-foreground">#{run.issue.number}</span>}
        </h2>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {(!run.readOnly || openWithoutDefinition) && (
            <RunLifecycleButtons
              canStop={!run.readOnly && controls.canStop}
              canContinue={!run.readOnly && controls.canContinue}
              canCancel={controls.canCancel}
              canRestart={!run.readOnly && controls.canRestart}
              canRestartOnBranch={!run.readOnly && controls.canRestartOnBranch}
              isPending={controls.isPending}
              pendingAction={controls.pendingAction}
              onTrigger={controls.trigger}
            />
          )}
          {action}
        </div>
      </div>
      {controls.feedback && (
        <p
          role="alert"
          className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {controls.feedback}
        </p>
      )}
      <p className="mt-0.5 font-mono text-xs text-muted-foreground">{run.repo}</p>
      <dl className="mt-4 grid grid-cols-2 gap-x-8 gap-y-4 sm:grid-cols-3 lg:grid-cols-5">
        <Fact label="State">
          <RunStateBadge stateClass={run.stateClass} state={run.state} />
          <span className="font-mono text-xs text-muted-foreground">{run.state}</span>
        </Fact>
        <Fact label="Started">
          <time dateTime={run.startedAt}>{startTime(run.startedAt)}</time>
        </Fact>
        <Fact label="Duration">
          <span aria-label="Total duration" className="tabular-nums">
            {duration(total)}
          </span>
        </Fact>
        {run.kind !== "question" && (
          <>
            <Fact label="Fix attempts">{fixAttempts(run.fixAttempts)}</Fact>
            <Fact label="Links">
              <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <ExternalLink href={run.issue.url} label={`Issue #${run.issue.number}`} icon={CircleDot}>
                  #{run.issue.number}
                </ExternalLink>
                {run.branch && (
                  <ExternalLink href={run.branch.url} label={`Branch ${run.branch.name}`} icon={GitBranch}>
                    {run.branch.name}
                  </ExternalLink>
                )}
                {run.pr && (
                  <ExternalLink href={run.pr.url} label={`PR #${run.pr.number}`} icon={GitPullRequest}>
                    #{run.pr.number}
                  </ExternalLink>
                )}
              </span>
            </Fact>
          </>
        )}
      </dl>
      {run.end?.reason && (
        <p className={cn("mt-4 flex items-start gap-2 rounded-md border border-current/30 px-3 py-2 text-sm", tone)}>
          <ReasonIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>
            {run.end.reason}
            {run.end.state === "CANCELLED" ? ` · Cancelled ${startTime(run.end.at)}` : ""}
          </span>
        </p>
      )}
      {run.stop && (
        <p className={cn("mt-4 flex items-start gap-2 rounded-md border border-current/30 px-3 py-2 text-sm", tone)}>
          <ReasonIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>
            {run.stop.reason ?? "Stopped"}
            {run.resumeState ? ` · Resume at ${run.resumeState}` : ""}
            {` · Stopped ${startTime(run.stop.at)}`}
          </span>
        </p>
      )}
    </section>
  );
}
