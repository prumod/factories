/** Where a run's page lives. Built here only, so the run page ticket changes one place. */
export function runPage(runId: string): { to: "/$"; params: { _splat: string } } {
  return { to: "/$", params: { _splat: `runs/${runId}` } };
}
