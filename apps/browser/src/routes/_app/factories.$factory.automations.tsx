import type { AutomationSummary } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";

import { PageHeader } from "@/components/page-header";
import { RunStateBadge } from "@/components/run-state";
import { api } from "@/lib/api";
import { duration, startTime } from "@/lib/format";
import { runPage } from "@/lib/paths";
import { useNow } from "@/lib/use-now";

export const Route = createFileRoute("/_app/factories/$factory/automations")({ component: Automations });

const PROVIDERS: Record<string, string> = { github: "GitHub" };
const EVENTS: Record<string, string> = { issue_assigned: "Issue assigned" };

/** What a filter excludes: drawn only when it excludes something, so a trigger with no exclusion looks as before. */
function Exclusion({ term, values }: { term: string; values: Array<string> }) {
  if (values.length === 0) return null;
  return (
    <li>
      <dl>
        <dt className="text-xs text-muted-foreground">Excluded {term.toLowerCase()}</dt>
        <dd className="mt-1 text-sm">{values.join(", ")}</dd>
      </dl>
    </li>
  );
}

function Filter({ term, values }: { term: string; values: Array<string> }) {
  return (
    <li>
      <dl>
        <dt className="text-xs text-muted-foreground">{term}</dt>
        <dd className="mt-1 text-sm">{values.length === 0 ? "Any" : values.join(", ")}</dd>
      </dl>
    </li>
  );
}

function Runs({ runs, now }: { runs: AutomationSummary["runs"]; now: number }) {
  if (runs.length === 0)
    return (
      <p className="py-4 text-sm text-muted-foreground">
        No runs yet: no issue has started a run through this automation.
      </p>
    );
  return (
    <table className="w-full table-fixed text-sm">
      <thead>
        <tr className="text-left text-xs text-muted-foreground">
          <th className="px-3 py-2 font-medium">Issue</th>
          <th className="px-3 py-2 font-medium">State</th>
          <th className="px-3 py-2 font-medium">Started</th>
          <th className="px-3 py-2 font-medium">Duration</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((r) => (
          <tr key={r.id} className="border-t">
            <td className="px-3 py-3">
              <Link {...runPage(r.id)} className="font-medium hover:underline">
                {r.issue.title}
              </Link>
              <div className="text-xs text-muted-foreground">#{r.issue.number}</div>
            </td>
            <td className="px-3 py-3">
              <RunStateBadge stateClass={r.stateClass} state={r.state} />
            </td>
            <td className="px-3 py-3 text-muted-foreground">
              <time dateTime={r.startedAt}>{startTime(r.startedAt)}</time>
            </td>
            <td className="px-3 py-3 tabular-nums text-muted-foreground">
              {duration((r.endedAt ? Date.parse(r.endedAt) : now) - Date.parse(r.startedAt))}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function paragraphs(text: string): Array<{ at: number; text: string }> {
  let from = 0;
  return text
    .split(/\n\s*\n/)
    .filter((part) => part !== "")
    .map((part) => {
      const at = text.indexOf(part, from);
      from = at + part.length;
      return { at, text: part };
    });
}

function Automation({ automation, now }: { automation: AutomationSummary; now: number }) {
  const heading = `automation-${automation.name}`;
  return (
    <section aria-labelledby={heading} className="rounded-lg border bg-card p-5">
      <h2 id={heading} className="text-base font-semibold">
        {automation.name}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {PROVIDERS[automation.provider] ?? automation.provider} · {EVENTS[automation.event] ?? automation.event}
      </p>
      <ul aria-label="Filters" className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Filter term="Repositories" values={automation.filter.repositories} />
        <Filter term="Assignees" values={automation.filter.assignees} />
        <Filter term="Labels" values={automation.filter.labels} />
        <Filter term="Authors" values={automation.filter.authors} />
        <Exclusion term="Repositories" values={automation.filter.exclude.repositories} />
        <Exclusion term="Assignees" values={automation.filter.exclude.assignees} />
        <Exclusion term="Labels" values={automation.filter.exclude.labels} />
        <Exclusion term="Authors" values={automation.filter.exclude.authors} />
      </ul>
      <h3 className="mt-6 mb-2 text-xs font-medium text-muted-foreground">Instruction</h3>
      <div className="space-y-2 rounded-md border bg-muted/40 p-3 text-sm">
        {paragraphs(automation.instruction).map((paragraph) => (
          <p key={paragraph.at}>{paragraph.text}</p>
        ))}
      </div>
      <h3 className="mt-6 mb-1 text-xs font-medium text-muted-foreground">Runs it started</h3>
      <Runs runs={automation.runs} now={now} />
    </section>
  );
}

function Automations() {
  const now = useNow();
  const { factory } = Route.useParams();
  const { data } = useQuery({
    queryKey: ["automations", factory],
    queryFn: () => api.automations(factory),
    refetchInterval: 3000,
  });
  return (
    <>
      <PageHeader factory={factory} title="Automations" />
      <div className="space-y-4 px-6 py-6">
        {data?.automations.map((a) => (
          <Automation key={a.name} automation={a} now={now} />
        ))}
      </div>
    </>
  );
}
