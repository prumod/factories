import type { TranscriptEvent, TranscriptProvider, TryTranscript, TryTranscriptResponse } from "./index.d.ts";

export interface ParsedTranscript {
  /** The agent's own events, in order. A subagent's events are nested in its call's `activity`. */
  events: Array<TranscriptEvent>;
  /** How many lines the file has: the count the raw view and the ticks share. */
  lineCount: number;
  /** Every model the transcript names, once each, sorted by code point. */
  models: Array<string>;
}

/**
 * Incremental streaming parser for stored transcripts. Committed complete lines (each terminated
 * by `\n`) advance the parser state using copy-on-write on mutated events, while an incomplete
 * trailing line (`tail`) is evaluated transiently without mutating committed state.
 */
export interface TranscriptParser {
  readonly provider: TranscriptProvider;
  /** Feed newly committed complete lines (terminated by `\n`). Returns whether any line was added. */
  feedCommitted(chunk: string): boolean;
  /** Current immutable snapshot, optionally incorporating one trailing incomplete line without committing it. */
  snapshot(tail?: string): ParsedTranscript;
}

export interface TranscriptFetchReply {
  body: TryTranscriptResponse;
  cursor: string | null;
  provider: TranscriptProvider | null;
}

export type TranscriptFetcher = (
  runId: string,
  tryId: string,
  cursor: string | null,
  signal?: AbortSignal,
) => Promise<TranscriptFetchReply>;

export interface TranscriptClient {
  fetch(
    runId: string,
    tryId: string,
    fetcher: TranscriptFetcher,
    options?: { signal?: AbortSignal; keepParser?: boolean },
  ): Promise<TryTranscript>;
  cursorOf(runId: string, tryId: string): string | null;
  clear(): void;
}

/** Normalize a stored provider name; unknown or missing values default to `"claude"`. */
export declare function normalizeTranscriptProvider(provider: string | null | undefined): TranscriptProvider;

/** Split text at its last `\n` into committed complete lines and an optional trailing incomplete line. */
export declare function splitCommittedLines(text: string): { committed: string; tail: string };

/** Create an incremental transcript parser for `provider`. */
export declare function createTranscriptParser(provider: string | null | undefined): TranscriptParser;

/** Parse a complete stored transcript string into events, line count, and sorted unique model names. */
export declare function parseTranscript(provider: string | null | undefined, stored: string): ParsedTranscript;

/** Create a client-side transcript accumulator that merges stateless server deltas safely across overlapping polls. */
export declare function createTranscriptClient(maxSessions?: number): TranscriptClient;
