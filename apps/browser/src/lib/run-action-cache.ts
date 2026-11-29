import type { QueryClient } from "@tanstack/react-query";

/**
 * Call after a run action reached the factory, whether it was done or refused (a 409 means the browser's copy is stale):
 * the run, the runs list and, for an action taken in a Run Thread, that thread are read again.
 */
export function invalidateAfterRunAction(
  queryClient: QueryClient,
  runId: string,
  thread?: { factory: string; threadId: string },
): Promise<void> {
  const refreshes = [
    queryClient.invalidateQueries({ queryKey: ["run", runId] }),
    queryClient.invalidateQueries({ queryKey: ["runs"] }),
  ];
  if (thread) refreshes.push(queryClient.invalidateQueries({ queryKey: ["thread", thread.factory, thread.threadId] }));
  return Promise.all(refreshes).then(() => undefined);
}
