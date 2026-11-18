import type { AgentTry } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { api } from "@/lib/api";
import { normalise } from "@/lib/transcript";

/** How often a try that is still going is asked for its transcript: it is stored when the try ends. */
const POLL_MS = 3_000;

/** A try's stored transcript and stderr, and the transcript's events. */
export function useTranscript(runId: string, t: Pick<AgentTry, "id" | "endedAt">) {
  const query = useQuery({
    // The try's end is in the key: the transcript is fetched again once the try has ended.
    queryKey: ["transcript", runId, t.id, t.endedAt],
    queryFn: () => api.transcript(runId, t.id),
    refetchInterval: t.endedAt ? false : POLL_MS,
    staleTime: t.endedAt ? Infinity : 0,
  });
  const text = query.data?.transcript ?? null;
  const normalised = useMemo(() => (text === null ? null : normalise(text)), [text]);
  return { ...query, normalised };
}
