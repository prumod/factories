/**
 * Stateless incremental transcript reader for the dashboard API.
 * Reads only newly appended bytes past the client's committed newline offset, verifies file
 * identity (dev, ino, size, head and boundary SHA-256 windows) to force a full reload on
 * truncation, replacement or cross-try cursors, and checks a lookback window so secrets split
 * across reads or newlines never escape redaction.
 */
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

import type {
  TranscriptProvider,
  TryTranscript,
  TryTranscriptDelta,
  TryTranscriptFull,
  TryTranscriptResponse,
} from "@factory/api";
import { normalizeTranscriptProvider } from "@factory/api/transcript";
import { z } from "zod";

import { Redactor } from "./redact.js";
import { megabytes } from "./run-views.js";
import type { StoredFile } from "./run-views.js";
import { readTranscript } from "./transcript.js";

export const CURSOR_HEADER = "X-Transcript-Cursor";
export const PROVIDER_HEADER = "X-Transcript-Provider";

const HASH_WINDOW_BYTES = 256;
const MIN_LOOKBACK_BYTES = 4096;
const MAX_CURSOR_LENGTH = 2048;

const cursorParamSchema = z.string().min(1).max(MAX_CURSOR_LENGTH);

const fileCursorSchema = z.object({
  exists: z.boolean(),
  dev: z.number().int().nonnegative(),
  ino: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  headHash: z.string(),
  boundaryHash: z.string(),
  reset: z.boolean().optional(),
});

const transcriptCursorSchema = z.object({
  version: z.literal(1),
  runId: z.string(),
  tryId: z.string(),
  provider: z.enum(["claude", "agy"]),
  transcript: fileCursorSchema,
  stderr: fileCursorSchema,
});

type FileCursor = z.infer<typeof fileCursorSchema>;
type TranscriptCursor = z.infer<typeof transcriptCursorSchema>;

const MISSING_FILE_CURSOR: FileCursor = {
  exists: false,
  dev: 0,
  ino: 0,
  offset: 0,
  headHash: "",
  boundaryHash: "",
};

export interface TranscriptRedaction {
  redact: (text: string) => string;
  lookbackBytes: number;
  hasDotAllPattern: boolean;
}

export function redactionInfo(
  redactors: ReadonlyArray<Pick<Redactor, "text">>,
  redact: (text: string) => string,
): TranscriptRedaction {
  const realRedactors = redactors.filter((entry): entry is Redactor => entry instanceof Redactor);
  const hasDotAllPattern = realRedactors.some((entry) => entry.patterns.some((pattern) => pattern.dotAll));
  const maxSecretBytes = realRedactors.reduce((largest, entry) => {
    const entryMax = entry.values().reduce((best, value) => Math.max(best, Buffer.byteLength(value, "utf8")), 0);
    return Math.max(largest, entryMax);
  }, 0);
  return {
    redact,
    lookbackBytes: Math.max(MIN_LOOKBACK_BYTES, maxSecretBytes),
    hasDotAllPattern,
  };
}

function hashWindow(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("base64url").slice(0, 22);
}

function encodeCursor(cursor: TranscriptCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(raw: string): TranscriptCursor | null {
  const validString = cursorParamSchema.safeParse(raw);
  if (!validString.success) return null;
  try {
    const json: unknown = JSON.parse(Buffer.from(validString.data, "base64url").toString("utf8"));
    const parsed = transcriptCursorSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Skip up to 3 leading UTF-8 continuation bytes (`10xxxxxx`) when slicing mid-file. */
function skipLeadingUtf8Continuations(buffer: Buffer, slicedMidFile: boolean): Buffer {
  if (!slicedMidFile) return buffer;
  let start = 0;
  while (start < buffer.length && start < 3 && (buffer[start]! & 0xc0) === 0x80) start++;
  return start === 0 ? buffer : buffer.subarray(start);
}

type OpenResult =
  | { kind: "missing" }
  | { kind: "too_large"; size: number }
  | { kind: "open"; handle: FileHandle; size: number; dev: number; ino: number };

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function openStoredFile(path: string, limit: number): Promise<OpenResult> {
  let handle: FileHandle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (isEnoent(error)) return { kind: "missing" };
    throw error;
  }
  try {
    const fileStat = await handle.stat();
    if (fileStat.size > limit) {
      await handle.close();
      return { kind: "too_large", size: fileStat.size };
    }
    return { kind: "open", handle, size: fileStat.size, dev: fileStat.dev, ino: fileStat.ino };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readRange(
  handle: FileHandle,
  position: number,
  length: number,
): Promise<{ buffer: Buffer; complete: boolean }> {
  if (length === 0) return { buffer: Buffer.alloc(0), complete: true };
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, position + totalRead);
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return { buffer: buffer.subarray(0, totalRead), complete: totalRead === length };
}

type FullFileResult = { kind: "too_large"; size: number } | { kind: "ok"; text: string | null; cursor: FileCursor };

async function readFullFile(
  stored: StoredFile | undefined,
  limit: number,
  redaction: TranscriptRedaction,
): Promise<FullFileResult> {
  if (!stored) return { kind: "ok", text: null, cursor: MISSING_FILE_CURSOR };
  const opened = await openStoredFile(stored.path, limit);
  if (opened.kind === "too_large") return opened;
  if (opened.kind === "missing") return { kind: "ok", text: null, cursor: MISSING_FILE_CURSOR };
  try {
    const { buffer } = await readRange(opened.handle, 0, opened.size);
    const redactedFull = redaction.redact(buffer.toString("utf8"));
    const lastNewline = buffer.lastIndexOf(0x0a);
    const committedBytes = lastNewline === -1 ? 0 : lastNewline + 1;
    let reset = false;
    if (committedBytes > 0) {
      const lookbackStart = Math.max(0, committedBytes - redaction.lookbackBytes);
      const lookbackSlice = skipLeadingUtf8Continuations(
        buffer.subarray(lookbackStart, committedBytes),
        lookbackStart > 0,
      );
      const lookbackText = lookbackSlice.toString("utf8");
      const tailText = buffer.subarray(committedBytes).toString("utf8");
      const redactedLookback = redaction.redact(lookbackText);
      const redactedTail = redaction.redact(tailText);
      const redactedCombined = redaction.redact(lookbackText + tailText);
      if (
        redactedCombined !== redactedLookback + redactedTail ||
        !redactedLookback.endsWith("\n") ||
        redactedTail.includes("\n")
      ) {
        reset = true;
      }
    }
    const cursor: FileCursor = {
      exists: true,
      dev: opened.dev,
      ino: opened.ino,
      offset: committedBytes,
      headHash: committedBytes > 0 ? hashWindow(buffer.subarray(0, Math.min(committedBytes, HASH_WINDOW_BYTES))) : "",
      boundaryHash:
        committedBytes > 0
          ? hashWindow(buffer.subarray(Math.max(0, committedBytes - HASH_WINDOW_BYTES), committedBytes))
          : "",
      ...(reset ? { reset: true } : {}),
    };
    return { kind: "ok", text: redactedFull, cursor };
  } finally {
    await opened.handle.close();
  }
}

type DeltaFileResult =
  | { kind: "too_large"; size: number }
  | { kind: "reload" }
  | { kind: "ok"; exists: boolean; append: string; tail: string; cursor: FileCursor };

async function readDeltaFile(
  stored: StoredFile | undefined,
  previous: FileCursor,
  limit: number,
  redaction: TranscriptRedaction,
): Promise<DeltaFileResult> {
  if (previous.reset) return { kind: "reload" };
  if (!stored) {
    return previous.exists
      ? { kind: "reload" }
      : { kind: "ok", exists: false, append: "", tail: "", cursor: MISSING_FILE_CURSOR };
  }
  const opened = await openStoredFile(stored.path, limit);
  if (opened.kind === "too_large") return opened;
  if (opened.kind === "missing") {
    return previous.exists
      ? { kind: "reload" }
      : { kind: "ok", exists: false, append: "", tail: "", cursor: MISSING_FILE_CURSOR };
  }
  try {
    if (previous.exists) {
      if (opened.dev !== previous.dev || opened.ino !== previous.ino || opened.size < previous.offset) {
        return { kind: "reload" };
      }
      if (previous.offset > 0) {
        const headLength = Math.min(previous.offset, HASH_WINDOW_BYTES);
        const headRead = await readRange(opened.handle, 0, headLength);
        if (!headRead.complete || hashWindow(headRead.buffer) !== previous.headHash) {
          return { kind: "reload" };
        }
      }
    }

    const startOffset = previous.exists ? previous.offset : 0;
    const overlapBytes = Math.max(HASH_WINDOW_BYTES, redaction.lookbackBytes);
    const readStart = Math.max(0, startOffset - overlapBytes);
    const readLength = opened.size - readStart;
    const windowRead = await readRange(opened.handle, readStart, readLength);
    if (!windowRead.complete) return { kind: "reload" };

    const windowBuffer = windowRead.buffer;
    const relativeOffset = startOffset - readStart;
    if (previous.exists && startOffset > 0) {
      const boundaryLength = Math.min(startOffset, HASH_WINDOW_BYTES);
      const boundarySlice = windowBuffer.subarray(relativeOffset - boundaryLength, relativeOffset);
      if (hashWindow(boundarySlice) !== previous.boundaryHash) return { kind: "reload" };
    }

    const addedBuffer = windowBuffer.subarray(relativeOffset);
    if (addedBuffer.length === 0) {
      const unchangedCursor: FileCursor = previous.exists
        ? previous
        : { exists: true, dev: opened.dev, ino: opened.ino, offset: 0, headHash: "", boundaryHash: "" };
      return { kind: "ok", exists: true, append: "", tail: "", cursor: unchangedCursor };
    }

    const lastNewline = addedBuffer.lastIndexOf(0x0a);
    const committedBuffer = lastNewline === -1 ? Buffer.alloc(0) : addedBuffer.subarray(0, lastNewline + 1);
    const tailBuffer = lastNewline === -1 ? addedBuffer : addedBuffer.subarray(lastNewline + 1);
    const nextOffset = startOffset + committedBuffer.length;

    const prefixSlice = skipLeadingUtf8Continuations(windowBuffer.subarray(0, relativeOffset), readStart > 0);
    const prefixText = prefixSlice.toString("utf8");
    const committedText = committedBuffer.toString("utf8");
    const tailText = tailBuffer.toString("utf8");

    const redactedPrefix = redaction.redact(prefixText);
    const redactedCommitted = redaction.redact(committedText);
    const redactedTail = redaction.redact(tailText);
    const redactedCombined = redaction.redact(prefixText + committedText + tailText);
    if (
      redactedCombined !== redactedPrefix + redactedCommitted + redactedTail ||
      (committedText !== "" && !redactedCommitted.endsWith("\n")) ||
      redactedTail.includes("\n")
    ) {
      return { kind: "reload" };
    }

    let nextHeadHash = "";
    let nextBoundaryHash = "";
    if (nextOffset > 0) {
      const nextHeadLength = Math.min(nextOffset, HASH_WINDOW_BYTES);
      if (previous.exists && previous.offset >= HASH_WINDOW_BYTES) {
        nextHeadHash = previous.headHash;
      } else if (readStart === 0) {
        nextHeadHash = hashWindow(windowBuffer.subarray(0, nextHeadLength));
      } else {
        const nextHeadRead = await readRange(opened.handle, 0, nextHeadLength);
        if (!nextHeadRead.complete) return { kind: "reload" };
        nextHeadHash = hashWindow(nextHeadRead.buffer);
      }
      const nextBoundaryLength = Math.min(nextOffset, HASH_WINDOW_BYTES);
      const nextBoundaryEnd = nextOffset - readStart;
      nextBoundaryHash = hashWindow(windowBuffer.subarray(nextBoundaryEnd - nextBoundaryLength, nextBoundaryEnd));
    }

    return {
      kind: "ok",
      exists: true,
      append: redactedCommitted,
      tail: redactedTail,
      cursor: {
        exists: true,
        dev: opened.dev,
        ino: opened.ino,
        offset: nextOffset,
        headHash: nextHeadHash,
        boundaryHash: nextBoundaryHash,
      },
    };
  } finally {
    await opened.handle.close();
  }
}

function tooLargeMessage(kind: "transcript" | "stderr", size: number, limit: number): string {
  const subject = kind === "stderr" ? "Its stderr" : "This try's transcript";
  return `${subject} is ${megabytes(size)}, too large to show here (the limit is ${megabytes(limit)}). It is in the run's data directory on the factory host.`;
}

export type TranscriptRouteResult =
  | { status: 413; error: string }
  | { status: 200; body: TryTranscriptResponse; headers: Record<string, string> };

export interface ReadTranscriptOptions {
  runId: string;
  tryId: string;
  provider: string | null | undefined;
  files: { transcript?: StoredFile; stderr?: StoredFile };
  limit: number;
  cursorParam: string | undefined;
  deltaEnabled: boolean;
  redaction: TranscriptRedaction;
}

export async function readTranscriptResponse(options: ReadTranscriptOptions): Promise<TranscriptRouteResult> {
  const { runId, tryId, files, limit, cursorParam, deltaEnabled, redaction } = options;
  const provider: TranscriptProvider = normalizeTranscriptProvider(options.provider);

  if (files.transcript && files.transcript.size > limit) {
    return { status: 413, error: tooLargeMessage("transcript", files.transcript.size, limit) };
  }
  if (files.stderr && files.stderr.size > limit) {
    return { status: 413, error: tooLargeMessage("stderr", files.stderr.size, limit) };
  }

  const serveFull = async (withMode: boolean): Promise<TranscriptRouteResult> => {
    const transcriptResult = await readFullFile(files.transcript, limit, redaction);
    if (transcriptResult.kind === "too_large") {
      return { status: 413, error: tooLargeMessage("transcript", transcriptResult.size, limit) };
    }
    const stderrResult = await readFullFile(files.stderr, limit, redaction);
    if (stderrResult.kind === "too_large") {
      return { status: 413, error: tooLargeMessage("stderr", stderrResult.size, limit) };
    }
    const { events, lineCount } =
      transcriptResult.text === null ? { events: [], lineCount: 0 } : readTranscript(provider, transcriptResult.text);
    const base: TryTranscript = {
      transcript: transcriptResult.text,
      stderr: stderrResult.text,
      events,
      lineCount,
    };
    if (!deltaEnabled) return { status: 200, body: base, headers: {} };
    const cursor = encodeCursor({
      version: 1,
      runId,
      tryId,
      provider,
      transcript: transcriptResult.cursor,
      stderr: stderrResult.cursor,
    });
    const headers = { [CURSOR_HEADER]: cursor, [PROVIDER_HEADER]: provider };
    if (withMode) {
      const fullBody: TryTranscriptFull = { mode: "full", cursor, provider, ...base };
      return { status: 200, body: fullBody, headers };
    }
    return { status: 200, body: base, headers };
  };

  if (!deltaEnabled || cursorParam === undefined) {
    return serveFull(false);
  }

  const parsedCursor = decodeCursor(cursorParam);
  if (
    !parsedCursor ||
    parsedCursor.runId !== runId ||
    parsedCursor.tryId !== tryId ||
    parsedCursor.provider !== provider ||
    redaction.hasDotAllPattern
  ) {
    return serveFull(true);
  }

  const transcriptDelta = await readDeltaFile(files.transcript, parsedCursor.transcript, limit, redaction);
  if (transcriptDelta.kind === "too_large") {
    return { status: 413, error: tooLargeMessage("transcript", transcriptDelta.size, limit) };
  }
  if (transcriptDelta.kind === "reload") return serveFull(true);

  const stderrDelta = await readDeltaFile(files.stderr, parsedCursor.stderr, limit, redaction);
  if (stderrDelta.kind === "too_large") {
    return { status: 413, error: tooLargeMessage("stderr", stderrDelta.size, limit) };
  }
  if (stderrDelta.kind === "reload") return serveFull(true);

  const nextCursor = encodeCursor({
    version: 1,
    runId,
    tryId,
    provider,
    transcript: transcriptDelta.cursor,
    stderr: stderrDelta.cursor,
  });
  const body: TryTranscriptDelta = {
    mode: "delta",
    cursor: nextCursor,
    provider,
    transcriptAppend: transcriptDelta.append,
    transcriptTail: transcriptDelta.tail,
    hasTranscript: transcriptDelta.exists,
    stderrAppend: stderrDelta.append,
    stderrTail: stderrDelta.tail,
    hasStderr: stderrDelta.exists,
  };
  return {
    status: 200,
    body,
    headers: { [CURSOR_HEADER]: nextCursor, [PROVIDER_HEADER]: provider },
  };
}
