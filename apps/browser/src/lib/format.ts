/** "12m 5s", "2h 5m", "45s": a length of time, in the largest two units. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

/** "Explore subagent: Find the callers": how the run page names a subagent. */
export function subagentName(subagent: { type: string; description: string }): string {
  return `${subagent.type} subagent${subagent.description ? `: ${subagent.description}` : ""}`;
}

/** "Nov 17, 14:03" in the viewer's time zone. */
export function startTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
