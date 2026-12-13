import type { WorkerDetail, WorkerRecentTry } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { ReactNode } from "react";

import { PageHeader } from "@/components/page-header";
import { TRY_RESULTS } from "@/components/run/phases";
import { api, NotFound } from "@/lib/api";
import { duration, startTime } from "@/lib/format";
import { useNow } from "@/lib/use-now";

export const Route = createFileRoute("/_app/factories/$factory/workers_/$name")({ component: WorkerPage });

function Field({ term, children }: { term: string; children: ReactNode }) {
  return (
    <li className="border-t py-4 first:border-t-0">
      <dl className="grid grid-cols-[10rem_1fr] gap-4">
        <dt className="text-sm text-muted-foreground">{term}</dt>
        <dd className="min-w-0 text-sm">{children}</dd>
      </dl>
    </li>
  );
}

function DefaultBadge() {
  return <span className="ml-2 rounded-full bg-violet-400/15 px-2 py-0.5 text-xs text-violet-300">Default</span>;
}

function Settings({ worker }: { worker: WorkerDetail }) {
  return (
    <ul aria-label="Settings">
      <Field term="Worker role">{worker.workerRole}</Field>
      <Field term="Steps">{worker.steps.join(", ") || "None"}</Field>
      <Field term="MCP servers">{worker.mcpServers.length === 0 ? "None" : worker.mcpServers.join(", ")}</Field>
      <Field term="Secrets">
        {worker.secrets.length === 0
          ? "None"
          : worker.secrets.map((s) => (
              <code key={s} className="mr-2 rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                {s}
              </code>
            ))}
      </Field>
      <Field term="Model">
        <span className="font-mono">{worker.model}</span>
        {worker.modelIsDefault && <DefaultBadge />}
      </Field>
      <Field term="Reasoning level">
        {worker.reasoningLevel ?? "Harness default"}
        {worker.reasoningLevel && worker.reasoningLevelIsDefault && <DefaultBadge />}
      </Field>
      <Field term="Runner">
        {worker.runner}
        {worker.runnerIsDefault && <DefaultBadge />}
      </Field>
      <Field term="Skills">
        <ul className="space-y-2">
          {worker.skills.map((skill) => (
            <li key={`${skill.scope}/${skill.name}`}>
              <span className="font-mono">{skill.name}</span>
              {skill.scope === "worker" && <span className="ml-2 text-xs text-muted-foreground">this Worker only</span>}
              <p className="text-muted-foreground">{skill.description}</p>
            </li>
          ))}
        </ul>
      </Field>
    </ul>
  );
}

function Tries({ tries, now }: { tries: Array<WorkerRecentTry>; now: number }) {
  if (tries.length === 0)
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">
        No tries yet: this Worker has not worked on a run.
      </p>
    );
  return (
    <table className="w-full table-fixed text-sm">
      <thead>
        <tr className="text-left text-xs text-muted-foreground">
          <th className="px-3 py-2 font-medium">Run</th>
          <th className="px-3 py-2 font-medium">Step</th>
          <th className="px-3 py-2 font-medium">Outcome</th>
          <th className="px-3 py-2 font-medium">Started</th>
          <th className="px-3 py-2 font-medium">Duration</th>
        </tr>
      </thead>
      <tbody>
        {tries.map((t) => {
          const result = TRY_RESULTS[t.result];
          return (
            <tr key={t.id} className="border-t align-top">
              <td className="px-3 py-3">
                <Link
                  to="/runs/$runId"
                  params={{ runId: t.runId }}
                  search={{ try: t.id }}
                  className="font-medium hover:underline"
                >
                  {t.issue.title}
                </Link>
                <div className="text-xs text-muted-foreground">#{t.issue.number}</div>
              </td>
              <td className="px-3 py-3 font-mono text-xs">
                {t.state}
                <div className="text-muted-foreground">try {t.try}</div>
              </td>
              <td className="px-3 py-3">
                <span className={result.tone}>{result.label}</span>
                {t.error && <p className="mt-1 text-xs break-words text-muted-foreground">{t.error}</p>}
              </td>
              <td className="px-3 py-3 text-muted-foreground">
                <time dateTime={t.startedAt}>{startTime(t.startedAt)}</time>
              </td>
              <td className="px-3 py-3 tabular-nums text-muted-foreground">
                {duration((t.endedAt ? Date.parse(t.endedAt) : now) - Date.parse(t.startedAt))}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function WorkerPage() {
  const { factory, name } = Route.useParams();
  const now = useNow();
  const { data: worker, error } = useQuery({
    queryKey: ["worker", factory, name],
    queryFn: () => api.worker(factory, name),
    refetchInterval: 3000,
    retry: (n, e) => !(e instanceof NotFound) && n < 3,
  });
  if (!worker) {
    return (
      <>
        <PageHeader
          factory={factory}
          parent={{ label: "Workers", to: "/factories/$factory/workers", params: { factory } }}
          title="Worker"
        />
        {error && (
          <div className="px-6 py-10 text-sm text-muted-foreground">
            {error instanceof NotFound
              ? "There is no Worker with this name."
              : "The Worker could not be loaded. Retrying…"}
          </div>
        )}
      </>
    );
  }
  return (
    <>
      <PageHeader
        factory={factory}
        parent={{ label: "Workers", to: "/factories/$factory/workers", params: { factory } }}
        title={worker.name}
        heading={false}
      />
      <div className="mx-auto max-w-4xl px-6 py-8">
        <h1 className="text-3xl font-semibold">{worker.name}</h1>
        <p className="mt-2 mb-8 text-muted-foreground">{worker.description}</p>
        <Tabs defaultValue="settings">
          <TabsList aria-label="Worker views" className="mb-6">
            <TabsTab value="settings">Settings</TabsTab>
            <TabsTab value="prompt">Prompt</TabsTab>
            <TabsTab value="tries">Tries</TabsTab>
          </TabsList>
          <TabsPanel value="settings">
            <Settings worker={worker} />
          </TabsPanel>
          <TabsPanel value="prompt">
            <pre className="overflow-auto rounded-md border bg-muted/40 p-4 font-mono text-xs whitespace-pre-wrap">
              {worker.prompt}
            </pre>
          </TabsPanel>
          <TabsPanel value="tries">
            <Tries tries={worker.tries} now={now} />
          </TabsPanel>
        </Tabs>
      </div>
    </>
  );
}
