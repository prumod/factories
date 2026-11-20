/** Where a run's page lives. Built here only, so every link to a run agrees. */
export function runPage(runId: string): { to: "/runs/$runId"; params: { runId: string } } {
  return { to: "/runs/$runId", params: { runId } };
}

export function agentPage(factory: string, name: string): { to: "/factories/$factory/agents/$name"; params: { factory: string; name: string } } {
  return { to: "/factories/$factory/agents/$name", params: { factory, name } };
}
