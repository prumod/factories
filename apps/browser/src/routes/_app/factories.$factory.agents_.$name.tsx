import type { AgentDetail, AgentRecentTry } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { ReactNode } from "react";

import { PageHeader } from "@/components/page-header";
import { TRY_RESULTS } from "@/components/run/phases";
import { api, NotFound } from "@/lib/api";
import { duration, startTime } from "@/lib/format";
import { useNow } from "@/lib/use-now";

export const Route = createFileRoute("/_app/factories/$factory/agents_/$name")({ component: AgentPage });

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

function Settings({ agent }: { agent: AgentDetail }) {
  return (
    <ul aria-label="Settings">
      <Field term="Agent type">{agent.agentType}</Field>
      <Field term="Steps">{agent.steps.join(", ") || "None"}</Field>
      <Field term="MCP servers">{agent.mcpServers.length === 0 ? "None" : agent.mcpServers.join(", ")}</Field>
      <Field term="Secrets">{agent.secrets.length === 0 ? "None" : agent.secrets.map((s) => <code key={s} className="mr-2 rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{s}</code>)}</Field>
      <Field term="Model">
        <span className="font-mono">{agent.model}</span>
        {agent.modelIsDefault && <DefaultBadge />}
      </Field>
      <Field term="Effort">
        {agent.effort ?? "Claude Code's default"}
        {agent.effort && agent.effortIsDefault && <DefaultBadge />}
      </Field>
      <Field term="Runner">
        {agent.runner}
        {agent.runnerIsDefault && <DefaultBadge />}
      </Field>
      <Field term="Skills">
        <ul className="space-y-2">
          {agent.skills.map((skill) => (
            <li key={`${skill.scope}/${skill.name}`}>
              <span className="font-mono">{skill.name}</span>
              {skill.scope === "agent" && <span className="ml-2 text-xs text-muted-foreground">this agent only</span>}
              <p className="text-muted-foreground">{skill.description}</p>
            </li>
          ))}
        </ul>
      </Field>
    </ul>
  );
}

function Tries({ tries, now }: { tries: Array<AgentRecentTry>; now: number }) {
  if (tries.length === 0) return <p className="py-6 text-center text-sm text-muted-foreground">No tries yet: this agent has not worked on a run.</p>;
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
                <Link to="/runs/$runId" params={{ runId: t.runId }} search={{ try: t.id }} className="font-medium hover:underline">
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
              <td className="px-3 py-3 tabular-nums text-muted-foreground">{duration((t.endedAt ? Date.parse(t.endedAt) : now) - Date.parse(t.startedAt))}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function AgentPage() {
  const { factory, name } = Route.useParams();
  const now = useNow();
  const { data: agent, error } = useQuery({ queryKey: ["agent", factory, name], queryFn: () => api.agent(factory, name), refetchInterval: 3_000, retry: (n, e) => !(e instanceof NotFound) && n < 3 });
  if (!agent) {
    return (
      <>
        <PageHeader factory={factory} parent={{ label: "Agents", to: "/factories/$factory/agents", params: { factory } }} title="Agent" />
        {error && <div className="px-6 py-10 text-sm text-muted-foreground">{error instanceof NotFound ? "There is no agent with this name." : "The agent could not be loaded. Retrying…"}</div>}
      </>
    );
  }
  return (
    <>
      <PageHeader factory={factory} parent={{ label: "Agents", to: "/factories/$factory/agents", params: { factory } }} title={agent.name} heading={false} />
      <div className="mx-auto max-w-4xl px-6 py-8">
        <h1 className="text-3xl font-semibold">{agent.name}</h1>
        <p className="mt-2 mb-8 text-muted-foreground">{agent.description}</p>
        <Tabs defaultValue="settings">
          <TabsList aria-label="Agent views" className="mb-6">
            <TabsTab value="settings">Settings</TabsTab>
            <TabsTab value="prompt">Prompt</TabsTab>
            <TabsTab value="tries">Tries</TabsTab>
          </TabsList>
          <TabsPanel value="settings">
            <Settings agent={agent} />
          </TabsPanel>
          <TabsPanel value="prompt">
            <pre className="overflow-auto rounded-md border bg-muted/40 p-4 font-mono text-xs whitespace-pre-wrap">{agent.prompt}</pre>
          </TabsPanel>
          <TabsPanel value="tries">
            <Tries tries={agent.tries} now={now} />
          </TabsPanel>
        </Tabs>
      </div>
    </>
  );
}
