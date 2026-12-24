import type { QueryClient } from "@tanstack/react-query";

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
