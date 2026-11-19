import { useEffect, useState } from "react";

/** The current time, refreshed each second, so what goes on (a run's duration, its current bar) keeps growing. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);
  return now;
}
