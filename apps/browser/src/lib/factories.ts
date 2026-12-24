import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";

const FACTORIES_REFRESH_MS = 3000;

export function useFactoryList() {
  const { data } = useQuery({ queryKey: ["factories"], queryFn: api.factories, refetchInterval: FACTORIES_REFRESH_MS });
  return {
    factories: (data?.factories ?? []).map((f) => f.name),
    registrations: data?.registrations ?? [],
  };
}
