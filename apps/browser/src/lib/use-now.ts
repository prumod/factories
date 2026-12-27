import { useSyncExternalStore } from "react";

let currentNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | null = null;
const clockListeners = new Set<() => void>();

function subscribeClock(listener: () => void): () => void {
  clockListeners.add(listener);
  if (clockTimer === null) {
    currentNow = Date.now();
    clockTimer = setInterval(() => {
      currentNow = Date.now();
      for (const notify of clockListeners) notify();
    }, 1000);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockTimer !== null) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}

const getClockSnapshot = () => currentNow;

/** The current time, refreshed each second by one shared timer while any live view is mounted. */
export function useNow(): number {
  return useSyncExternalStore(subscribeClock, getClockSnapshot, getClockSnapshot);
}
