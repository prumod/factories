import type { WorkerTry } from "@factory/api";
import { queryOptions, useQuery } from "@tanstack/react-query";

import { api, NotFound, SignedOut, TooLarge } from "@/lib/api";

// A try that is still going is asked again until it ends: its transcript is stored then.
const POLL_MS = 3000;

const isTerminalTranscriptError = (error: unknown) =>
  error instanceof TooLarge || error instanceof NotFound || error instanceof SignedOut;

function transcriptQuery(runId: string, t: Pick<WorkerTry, "id" | "endedAt">) {
  return queryOptions({
    // The try's end is in the key: the transcript is fetched again once the try has ended.
    queryKey: ["transcript", runId, t.id, t.endedAt],
    queryFn: () => api.transcript(runId, t.id),
    refetchInterval: (query) => (t.endedAt || isTerminalTranscriptError(query.state.error) ? false : POLL_MS),
    staleTime: t.endedAt ? Infinity : 0,
    // Terminal errors (file too large, missing try, expired session) do not resolve on retry.
    retry: (failures, error) => !isTerminalTranscriptError(error) && failures < 3,
  });
}

export function useTranscript(runId: string, t: Pick<WorkerTry, "id" | "endedAt">) {
  return useQuery(transcriptQuery(runId, t));
}
