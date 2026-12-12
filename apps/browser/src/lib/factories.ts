/** What the factory runs right now: its factories and the repositories registered to it. It follows the process, so a factory that starts appears without a reload. */
import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";

/** How often the dashboard asks which factories run: a registered repository's factory starts without the owner doing anything. */
const FACTORIES_REFRESH_MS = 3000;

export function useFactoryList() {
  const { data } = useQuery({ queryKey: ["factories"], queryFn: api.factories, refetchInterval: FACTORIES_REFRESH_MS });
  return {
    factories: (data?.factories ?? []).map((f) => f.name),
    ofsFactories: (data?.factories ?? []).filter((f) => f.blueprintFormat === "0.1").map((f) => f.name),
    registrations: data?.registrations ?? [],
  };
}
