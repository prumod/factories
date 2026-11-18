/** The Agents list, laid out like Warp's: the foreman on top, the step agents under it. */
import type { AgentSummary } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Bot, Workflow } from "lucide-react";

import { PageHeader } from "@/components/page-header";
import { api } from "@/lib/api";
import { agentPage } from "@/lib/paths";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_app/agents")({ component: Agents });

function AgentCard({ agent, foreman }: { agent: AgentSummary; foreman: boolean }) {
  const Icon = foreman ? Workflow : Bot;
  return (
    <li className={cn("relative flex items-start gap-4 rounded-lg border bg-card p-4 hover:bg-accent/40", !foreman && "ml-8")}>
      <span aria-hidden className={cn("flex size-10 shrink-0 items-center justify-center rounded-md", foreman ? "bg-violet-400/15 text-violet-300" : "bg-sky-400/15 text-sky-300")}>
        <Icon className="size-5" />
      </span>
      <div className="min-w-0 flex-1">
        <Link {...agentPage(agent.name)} className="font-medium after:absolute after:inset-0 after:content-['']">
          {agent.name}
        </Link>
        <p className="text-sm text-muted-foreground">{agent.description}</p>
        <p className="mt-2 flex flex-wrap gap-2 text-xs">
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{agent.agentType}</span>
          {agent.steps.map((step) => (
            <span key={step} className="rounded bg-muted px-1.5 py-0.5 font-mono text-muted-foreground">
              {step}
            </span>
          ))}
        </p>
      </div>
    </li>
  );
}

function Agents() {
  const { data } = useQuery({ queryKey: ["agents"], queryFn: api.agents, refetchInterval: 3_000 });
  return (
    <>
      <PageHeader title="Agents" />
      <ul aria-label="Agents" className="space-y-3 px-6 py-6">
        {data?.agents.map((agent) => (
          <AgentCard key={agent.name} agent={agent} foreman={agent.agentType === "FOREMAN"} />
        ))}
      </ul>
    </>
  );
}
