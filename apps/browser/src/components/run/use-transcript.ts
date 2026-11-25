import type { WorkerTry } from "@factory/api";
import { queryOptions, useQuery } from "@tanstack/react-query";

import { api, TooLarge } from "@/lib/api";

// A try that is still going is asked again until it ends: its transcript is stored then.
const POLL_MS = 3_000;

function transcriptQuery(runId: string, t: Pick<WorkerTry, "id" | "endedAt">) {
  return queryOptions({
    // The try's end is in the key: the transcript is fetched again once the try has ended.
    queryKey: ["transcript", runId, t.id, t.endedAt],
    queryFn: () => api.transcript(runId, t.id),
    refetchInterval: t.endedAt ? false : POLL_MS,
    staleTime: t.endedAt ? Infinity : 0,
    // A file over the dashboard's limit stays over it.
    retry: (failures, error) => !(error instanceof TooLarge) && failures < 3,
  });
}

export function useTranscript(runId: string, t: Pick<WorkerTry, "id" | "endedAt">) {
  return useQuery(transcriptQuery(runId, t));
}
