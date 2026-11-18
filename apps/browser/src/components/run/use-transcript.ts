import type { AgentTry, TryTranscript } from "@factory/api";
import { queryOptions, useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { normalise, type Normalised } from "@/lib/transcript";

/** How often a try that is still going is asked for its transcript: it is stored when the try ends. */
const POLL_MS = 3_000;

/** `normalised` is null when the try stored no transcript, or an empty one (Claude Code wrote nothing). */
export type LoadedTranscript = TryTranscript & { normalised: Normalised | null };

// One function for every query: TanStack Query then normalises each fetched transcript once.
const withEvents = (d: TryTranscript): LoadedTranscript => {
  const n = d.transcript === null ? null : normalise(d.transcript);
  return { ...d, normalised: n && n.lineCount > 0 ? n : null };
};

/** A try's stored transcript and stderr, with the transcript's events. */
export function transcriptQuery(runId: string, t: Pick<AgentTry, "id" | "endedAt">) {
  return queryOptions({
    // The try's end is in the key: the transcript is fetched again once the try has ended.
    queryKey: ["transcript", runId, t.id, t.endedAt],
    queryFn: () => api.transcript(runId, t.id),
    select: withEvents,
    refetchInterval: t.endedAt ? false : POLL_MS,
    staleTime: t.endedAt ? Infinity : 0,
  });
}

export function useTranscript(runId: string, t: Pick<AgentTry, "id" | "endedAt">) {
  const query = useQuery(transcriptQuery(runId, t));
  return { ...query, normalised: query.data?.normalised ?? null };
}
