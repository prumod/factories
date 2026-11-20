import type { AgentSummary } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";

import { PageHeader } from "@/components/page-header";
import { api } from "@/lib/api";
import { agentPage } from "@/lib/paths";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_app/factories/$factory/agents")({ component: Agents });

function AgentCard({ factory, agent, foreman }: { factory: string; agent: AgentSummary; foreman: boolean }) {
  return (
    <li className={cn("relative rounded-lg border bg-card p-4 hover:bg-accent/40", !foreman && "ml-8")}>
      <div className="min-w-0 flex-1">
        <Link {...agentPage(factory, agent.name)} className="font-medium after:absolute after:inset-0 after:content-['']">
          {agent.name}
        </Link>
        <p className="text-sm text-muted-foreground">{agent.description}</p>
        <p className="mt-2 flex flex-wrap gap-2 text-xs">
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{agent.agentType}</span>
          {agent.steps
            .filter((step) => step !== agent.agentType)
            .map((step) => (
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
  const { factory } = Route.useParams();
  const { data } = useQuery({ queryKey: ["agents", factory], queryFn: () => api.agents(factory), refetchInterval: 3_000 });
  return (
    <>
      <PageHeader factory={factory} title="Agents" />
      <ul aria-label="Agents" className="space-y-3 px-6 py-6">
        {data?.agents.map((agent) => (
          <AgentCard key={agent.name} factory={factory} agent={agent} foreman={agent.agentType === "FOREMAN"} />
        ))}
      </ul>
    </>
  );
}
