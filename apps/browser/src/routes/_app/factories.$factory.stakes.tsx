import type { DeletedStakeHistory, StakeGradeHistoryEntry, StakeState, StakeSummary } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { PageHeader } from "@/components/page-header";
import { CitedLines, STAKE_STATES, StakeGradeBadge, StakeStateBadge } from "@/components/stake-badges";
import { api } from "@/lib/api";
import { startTime } from "@/lib/format";
import { runPage } from "@/lib/paths";

const isStakeState = (v: unknown): v is StakeState => typeof v === "string" && v in STAKE_STATES;

interface StakesSearch {
  state?: StakeState;
}

export const Route = createFileRoute("/_app/factories/$factory/stakes")({
  validateSearch: (search: Record<string, unknown>): StakesSearch =>
    isStakeState(search.state) ? { state: search.state } : {},
  component: Stakes,
});

const POLL_MS = 3000;

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{term}</dt>
      <dd className="mt-1 text-sm tabular-nums">{children}</dd>
    </div>
  );
}

function formatGap(days: number): string {
  return days === 1 ? "1 day" : `${days} days`;
}

function GradeHistory({ grades }: { grades: Array<StakeGradeHistoryEntry> }) {
  if (grades.length === 0) return <p className="py-2 text-sm text-muted-foreground">No grades yet.</p>;
  return (
    <table className="w-full table-fixed text-sm">
      <thead>
        <tr className="text-left text-xs text-muted-foreground">
          <th className="w-1/4 px-3 py-2 font-medium">Run</th>
          <th className="w-24 px-3 py-2 font-medium">Grade</th>
          <th className="w-24 px-3 py-2 font-medium">Violations</th>
          <th className="px-3 py-2 font-medium">Reason</th>
          <th className="w-36 px-3 py-2 font-medium">Attached</th>
        </tr>
      </thead>
      <tbody>
        {grades.map((entry) => (
          <tr key={`${entry.runId}-${entry.attachedAt}`} className="border-t align-top">
            <td className="px-3 py-3">
              <Link {...runPage(entry.runId)} className="font-medium hover:underline">
                {entry.issue.title}
              </Link>
              <div className="text-xs text-muted-foreground">#{entry.issue.number}</div>
            </td>
            <td className="px-3 py-3">
              <StakeGradeBadge grade={entry.grade} />
            </td>
            <td className="px-3 py-3 tabular-nums">{entry.violationCount}</td>
            <td className="px-3 py-3">
              <p className="break-words text-sm text-muted-foreground">{entry.reason}</p>
              <CitedLines lines={entry.citedLines} />
            </td>
            <td className="px-3 py-3 text-muted-foreground">
              <time dateTime={entry.attachedAt}>{startTime(entry.attachedAt)}</time>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function NextDue({ stake }: { stake: StakeSummary }) {
  if (stake.state === "stuck") return <span className="text-muted-foreground">Until edited</span>;
  if (stake.dueAt) return <time dateTime={stake.dueAt}>{startTime(stake.dueAt)}</time>;
  if (stake.suspended) return <span className="text-muted-foreground">Not scheduled</span>;
  return <span>Next run</span>;
}

function StakeCard({ stake }: { stake: StakeSummary }) {
  const heading = `stake-${stake.name}`;
  return (
    <section aria-labelledby={heading} className="rounded-lg border bg-card p-5">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id={heading} className="font-mono text-base font-semibold">
          {stake.name}
        </h2>
        <StakeStateBadge state={stake.state} />
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Fact term="Gap">{formatGap(stake.gapDays)}</Fact>
        <Fact term="Ease">{Math.round(stake.easePercent)}%</Fact>
        <Fact term="Lapses">{stake.lapses}</Fact>
        <Fact term="Next due">
          <NextDue stake={stake} />
        </Fact>
      </dl>
      <h3 className="mt-5 mb-1.5 text-xs font-medium text-muted-foreground">Rule</h3>
      <p className="rounded-md border bg-muted/40 p-3 text-sm whitespace-pre-wrap">{stake.rule}</p>
      <h3 className="mt-4 mb-1.5 text-xs font-medium text-muted-foreground">Check</h3>
      <div className="text-sm">
        {typeof stake.check === "string" ? (
          <p className="text-muted-foreground">{stake.check}</p>
        ) : (
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{stake.check.run}</code>
        )}
      </div>
      <h3 className="mt-6 mb-1 text-xs font-medium text-muted-foreground">Grade history</h3>
      <GradeHistory grades={stake.grades} />
    </section>
  );
}

function DeletedStakeCard({ stake }: { stake: DeletedStakeHistory }) {
  const heading = `deleted-stake-${stake.name}`;
  return (
    <section aria-labelledby={heading} className="rounded-lg border bg-card p-5">
      <div className="flex flex-wrap items-center gap-3">
        <h3 id={heading} className="font-mono text-base font-semibold">
          {stake.name}
        </h3>
        <span className="inline-flex items-center rounded-full bg-zinc-400/15 px-2 py-0.5 text-xs font-medium text-zinc-300">
          Deleted
        </span>
      </div>
      <div className="mt-4">
        <GradeHistory grades={stake.grades} />
      </div>
    </section>
  );
}

function Stakes() {
  const { factory } = Route.useParams();
  const { state: filter } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const { data } = useQuery({
    queryKey: ["stakes", factory],
    queryFn: () => api.stakes(factory),
    refetchInterval: POLL_MS,
  });
  const active = (data?.stakes ?? []).filter((s) => !filter || s.state === filter);
  const deleted = filter ? [] : (data?.deletedStakes ?? []);

  return (
    <>
      <PageHeader factory={factory} title="Stakes" />
      <div className="space-y-4 px-6 py-6">
        {data && data.stakes.length > 0 && (
          <select
            aria-label="Filter by state"
            value={filter ?? ""}
            onChange={(e) =>
              void navigate({ search: { state: isStakeState(e.target.value) ? e.target.value : undefined } })
            }
            className="h-8 rounded-md border border-input bg-card px-2 text-sm"
          >
            <option value="">All states</option>
            {(Object.keys(STAKE_STATES) as Array<StakeState>).map((state) => (
              <option key={state} value={state}>
                {STAKE_STATES[state].label}
              </option>
            ))}
          </select>
        )}
        {data && active.length === 0 && deleted.length === 0 && (
          <p className="py-12 text-center text-sm text-muted-foreground">
            {data.stakes.length === 0
              ? "No stakes yet: add a Markdown file under stakes/ in this factory's definition."
              : "No stakes match this state."}
          </p>
        )}
        {active.map((stake) => (
          <StakeCard key={stake.name} stake={stake} />
        ))}
        {deleted.length > 0 && (
          <div className="space-y-3 pt-4">
            <h2 className="text-sm font-semibold text-muted-foreground">Deleted stakes with grade history</h2>
            {deleted.map((stake) => (
              <DeletedStakeCard key={stake.name} stake={stake} />
            ))}
          </div>
        )}
      </div>
    </>
  );
}
