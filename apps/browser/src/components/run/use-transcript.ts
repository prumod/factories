import type { AgentTry, TryTranscript } from "@factory/api";
import { queryOptions, useQuery } from "@tanstack/react-query";

import { api, TooLarge } from "@/lib/api";
import { normalise, type Normalised } from "@/lib/transcript";

// A try that is still going is asked again until it ends: its transcript is stored then.
const POLL_MS = 3_000;

export type LoadedTranscript = TryTranscript & { normalised: Normalised | null };

// One function for every query: TanStack Query then normalises each fetched transcript once.
const withEvents = (d: TryTranscript): LoadedTranscript => {
  const n = d.transcript === null ? null : normalise(d.transcript);
  return { ...d, normalised: n && n.lineCount > 0 ? n : null };
};

function transcriptQuery(runId: string, t: Pick<AgentTry, "id" | "endedAt">) {
  return queryOptions({
    // The try's end is in the key: the transcript is fetched again once the try has ended.
    queryKey: ["transcript", runId, t.id, t.endedAt],
    queryFn: () => api.transcript(runId, t.id),
    select: withEvents,
    refetchInterval: t.endedAt ? false : POLL_MS,
    staleTime: t.endedAt ? Infinity : 0,
    // A file over the dashboard's limit stays over it.
    retry: (failures, error) => !(error instanceof TooLarge) && failures < 3,
  });
}

export function useTranscript(runId: string, t: Pick<AgentTry, "id" | "endedAt">) {
  const query = useQuery(transcriptQuery(runId, t));
  return { ...query, normalised: query.data?.normalised ?? null };
}
