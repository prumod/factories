export function runPage(runId: string): { to: "/runs/$runId"; params: { runId: string } } {
  return { to: "/runs/$runId", params: { runId } };
}

export function workerPage(
  factory: string,
  name: string,
): { to: "/factories/$factory/workers/$name"; params: { factory: string; name: string } } {
  return { to: "/factories/$factory/workers/$name", params: { factory, name } };
}

export function threadPage(
  factory: string,
  threadId: string,
): { to: "/factories/$factory/threads/$threadId"; params: { factory: string; threadId: string } } {
  return { to: "/factories/$factory/threads/$threadId", params: { factory, threadId } };
}
