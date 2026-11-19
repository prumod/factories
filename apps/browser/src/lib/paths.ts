/** Where a run's page lives. Built here only, so every link to a run agrees. */
export function runPage(runId: string): { to: "/runs/$runId"; params: { runId: string } } {
  return { to: "/runs/$runId", params: { runId } };
}

export function agentPage(name: string): { to: "/agents/$name"; params: { name: string } } {
  return { to: "/agents/$name", params: { name } };
}
