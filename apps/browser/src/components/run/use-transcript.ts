import type { WorkerTry } from "@factory/api";
import { queryOptions, useQuery } from "@tanstack/react-query";

import { api, TooLarge } from "@/lib/api";

const POLL_MS = 3000;

function transcriptQuery(runId: string, t: Pick<WorkerTry, "id" | "endedAt">) {
  return queryOptions({
    queryKey: ["transcript", runId, t.id, t.endedAt],
    queryFn: () => api.transcript(runId, t.id),
    refetchInterval: t.endedAt ? false : POLL_MS,
    staleTime: t.endedAt ? Infinity : 0,
    retry: (failures, error) => !(error instanceof TooLarge) && failures < 3,
  });
}

export function useTranscript(runId: string, t: Pick<WorkerTry, "id" | "endedAt">) {
  return useQuery(transcriptQuery(runId, t));
}
