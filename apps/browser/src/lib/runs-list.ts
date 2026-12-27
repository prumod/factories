import type { RunList, RunStateClass, RunSummary } from "@factory/api";

export interface RunsPageInput extends RunList {
  syncedAt?: string | null;
}

export interface RunsListState {
  runs: Array<RunSummary>;
  nextCursor: string | null;
  hasAnyRuns: boolean;
  hasLoadedMore: boolean;
  /** Server timestamp from which older loaded pages are tracked for delta refresh. */
  syncedAt: string | null;
}

/** Roll the delta-refresh watermark forward at most once per minute when updates arrived so unchanged polls keep hitting ETag 304. */
const WATERMARK_ROLL_MS = 60_000;

function sameRunSummary(first: RunSummary, second: RunSummary): boolean {
  if (first === second) return true;
  return (
    first.id === second.id &&
    first.kind === second.kind &&
    first.factory === second.factory &&
    first.state === second.state &&
    first.stateSeq === second.stateSeq &&
    first.stateClass === second.stateClass &&
    first.startedAt === second.startedAt &&
    first.endedAt === second.endedAt &&
    first.fixAttempts === second.fixAttempts &&
    first.issue.ref === second.issue.ref &&
    first.issue.number === second.issue.number &&
    first.issue.title === second.issue.title &&
    first.issue.url === second.issue.url &&
    first.pr?.url === second.pr?.url &&
    first.pr?.number === second.pr?.number
  );
}

function reuseUnchangedRuns(
  incoming: ReadonlyArray<RunSummary>,
  previousById: ReadonlyMap<string, RunSummary>,
): Array<RunSummary> {
  return incoming.map((run) => {
    const existing = previousById.get(run.id);
    return existing && sameRunSummary(existing, run) ? existing : run;
  });
}

function sameRunsList(first: ReadonlyArray<RunSummary>, second: ReadonlyArray<RunSummary>): boolean {
  return first.length === second.length && first.every((run, index) => run === second[index]);
}

function sameState(previous: RunsListState | null, next: RunsListState): RunsListState {
  if (
    previous &&
    previous.nextCursor === next.nextCursor &&
    previous.hasAnyRuns === next.hasAnyRuns &&
    previous.hasLoadedMore === next.hasLoadedMore &&
    previous.syncedAt === next.syncedAt &&
    sameRunsList(previous.runs, next.runs)
  ) {
    return previous;
  }
  return next;
}

function compareRunsOrder(first: RunSummary, second: RunSummary): number {
  const startedDiff = Date.parse(second.startedAt) - Date.parse(first.startedAt);
  if (startedDiff !== 0) return startedDiff;
  return first.id < second.id ? -1 : first.id > second.id ? 1 : 0;
}

function nextWatermark(
  previousSyncedAt: string | null,
  headSyncedAt: string | null | undefined,
  updatedCount: number,
): string | null {
  if (!previousSyncedAt) return headSyncedAt ?? null;
  if (!headSyncedAt || updatedCount === 0) return previousSyncedAt;
  return Date.parse(headSyncedAt) - Date.parse(previousSyncedAt) >= WATERMARK_ROLL_MS ? headSyncedAt : previousSyncedAt;
}

/**
 * Merge a fresh first page (plus any delta updates for loaded older pages) into the displayed list.
 * Keeps loaded older pages fresh, removes rows that left a state filter, avoids gaps when more
 * than one page of new runs arrives, and preserves object identity for unchanged rows.
 */
export function mergeHeadPage(
  previous: RunsListState | null,
  head: RunsPageInput,
  stateFilter?: RunStateClass,
): RunsListState {
  const previousById = new Map((previous?.runs ?? []).map((run) => [run.id, run]));
  const reconciledHead = reuseUnchangedRuns(head.runs, previousById);

  if (!previous || !previous.hasLoadedMore) {
    return sameState(previous, {
      runs: reconciledHead,
      nextCursor: head.nextCursor,
      hasAnyRuns: head.hasAnyRuns,
      hasLoadedMore: false,
      syncedAt: head.syncedAt ?? previous?.syncedAt ?? null,
    });
  }
  if (head.nextCursor === null) {
    return sameState(previous, {
      runs: reconciledHead,
      nextCursor: null,
      hasAnyRuns: head.hasAnyRuns,
      hasLoadedMore: false,
      syncedAt: head.syncedAt ?? previous.syncedAt,
    });
  }

  const previousIndexById = new Map(previous.runs.map((run, index) => [run.id, index]));
  let anchorIndex = -1;
  for (let index = reconciledHead.length - 1; index >= 0; index -= 1) {
    const match = previousIndexById.get(reconciledHead[index]!.id);
    if (match !== undefined) {
      anchorIndex = match;
      break;
    }
  }

  // No run of the new head is in the old list (more than one page of new runs arrived):
  // reset to head rather than appending old rows after a silent gap.
  if (anchorIndex < 0) {
    return sameState(previous, {
      runs: reconciledHead,
      nextCursor: head.nextCursor,
      hasAnyRuns: head.hasAnyRuns,
      hasLoadedMore: false,
      syncedAt: head.syncedAt ?? null,
    });
  }

  const headIds = new Set(reconciledHead.map((run) => run.id));
  const updatedRuns = head.updatedRuns ?? [];
  const updatedById = new Map(updatedRuns.map((run) => [run.id, run]));
  const headLastStartedMs = reconciledHead.length > 0 ? Date.parse(reconciledHead.at(-1)!.startedAt) : null;

  const refreshedTail = previous.runs.slice(anchorIndex + 1).flatMap((run) => {
    if (headIds.has(run.id)) return [];
    if (headLastStartedMs !== null && Date.parse(run.startedAt) > headLastStartedMs) return [];
    const updated = updatedById.get(run.id);
    if (!updated) return [run];
    if (stateFilter && updated.stateClass !== stateFilter) return [];
    return [sameRunSummary(run, updated) ? run : updated];
  });

  const tailIds = new Set(refreshedTail.map((run) => run.id));
  const newlyEnteredTail = updatedRuns.filter(
    (run) =>
      !headIds.has(run.id) &&
      !tailIds.has(run.id) &&
      (!stateFilter || run.stateClass === stateFilter) &&
      (headLastStartedMs === null || Date.parse(run.startedAt) <= headLastStartedMs),
  );
  const tail =
    newlyEnteredTail.length > 0 ? [...refreshedTail, ...newlyEnteredTail].toSorted(compareRunsOrder) : refreshedTail;

  return sameState(previous, {
    runs: [...reconciledHead, ...tail],
    nextCursor: previous.nextCursor,
    hasAnyRuns: head.hasAnyRuns,
    hasLoadedMore: tail.length > 0,
    syncedAt: nextWatermark(previous.syncedAt, head.syncedAt, updatedRuns.length),
  });
}

/** Append an older cursor page returned by "Load more", deduplicating by run ID. */
export function appendOlderPage(previous: RunsListState, page: RunsPageInput): RunsListState {
  const seen = new Set(previous.runs.map((run) => run.id));
  const appended = page.runs.filter((run) => !seen.has(run.id));
  return {
    runs: [...previous.runs, ...appended],
    nextCursor: page.nextCursor,
    hasAnyRuns: previous.hasAnyRuns || page.hasAnyRuns,
    hasLoadedMore: true,
    syncedAt: previous.hasLoadedMore
      ? (previous.syncedAt ?? page.syncedAt ?? null)
      : (page.syncedAt ?? previous.syncedAt),
  };
}
