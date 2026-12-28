/**
 * Stateless incremental transcript reader for the dashboard API.
 * Each request reads and redacts the whole stored file, as a full load does, and sends only the text after the lines the
 * client already has. The cursor names those lines by their length and SHA-256, so any change to them (a truncation, a
 * replacement, an in-place rewrite, or a redaction that now reaches back into them) forces a full reload.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import type {
  TranscriptProvider,
  TryTranscript,
  TryTranscriptDelta,
  TryTranscriptFull,
  TryTranscriptResponse,
} from "@factory/api";
import { normalizeTranscriptProvider } from "@factory/api/transcript";
import { z } from "zod";

import type { StoredFile } from "./run-views.js";
import { readTranscript } from "./transcript.js";

export const CURSOR_HEADER = "X-Transcript-Cursor";
export const PROVIDER_HEADER = "X-Transcript-Provider";

const MAX_CURSOR_LENGTH = 2048;
const NEWLINE = 0x0a;

const cursorParamSchema = z.string().min(1).max(MAX_CURSOR_LENGTH);

/** The complete lines of one redacted file that the client has: their UTF-8 length and hash. Null: no file yet. */
const fileCursorSchema = z.object({ bytes: z.number().int().nonnegative(), hash: z.string() }).nullable();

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

/** A stored file's redacted text, and the cursor of its complete lines. */
interface RedactedFile {
  text: string;
  bytes: Buffer;
  cursor: NonNullable<FileCursor>;
}

function hashOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("base64url");
}

async function readRedacted(
  stored: StoredFile | undefined,
  redact: (text: string) => string,
): Promise<RedactedFile | null> {
  if (!stored) return null;
  const text = redact(await readFile(stored.path, "utf8"));
  const bytes = Buffer.from(text, "utf8");
  const committed = bytes.lastIndexOf(NEWLINE) + 1;
  return { text, bytes, cursor: { bytes: committed, hash: hashOf(bytes.subarray(0, committed)) } };
}

/** What follows the lines `previous` names: whole lines to append, then the unfinished last one. Null: reload. */
function textAfter(file: RedactedFile | null, previous: FileCursor): { append: string; tail: string } | null {
  if (file === null) return previous === null ? { append: "", tail: "" } : null;
  const known = previous?.bytes ?? 0;
  const committed = file.cursor.bytes;
  if (known > committed) return null;
  if (previous !== null && hashOf(file.bytes.subarray(0, known)) !== previous.hash) return null;
  return {
    append: file.bytes.subarray(known, committed).toString("utf8"),
    tail: file.bytes.subarray(committed).toString("utf8"),
  };
}

export interface TranscriptReply {
  body: TryTranscriptResponse;
  headers: Record<string, string>;
}

export interface ReadTranscriptOptions {
  runId: string;
  tryId: string;
  provider: string | null | undefined;
  files: { transcript?: StoredFile; stderr?: StoredFile };
  cursorParam: string | undefined;
  redact: (text: string) => string;
}

export async function readTranscriptResponse(options: ReadTranscriptOptions): Promise<TranscriptReply> {
  const { runId, tryId, files, cursorParam, redact } = options;
  const provider: TranscriptProvider = normalizeTranscriptProvider(options.provider);
  const transcript = await readRedacted(files.transcript, redact);
  const stderr = await readRedacted(files.stderr, redact);
  const cursor = encodeCursor({
    version: 1,
    runId,
    tryId,
    provider,
    transcript: transcript?.cursor ?? null,
    stderr: stderr?.cursor ?? null,
  });
  const headers = { [CURSOR_HEADER]: cursor, [PROVIDER_HEADER]: provider };

  const previous = cursorParam === undefined ? null : decodeCursor(cursorParam);
  if (previous && previous.runId === runId && previous.tryId === tryId && previous.provider === provider) {
    const newTranscript = textAfter(transcript, previous.transcript);
    const newStderr = textAfter(stderr, previous.stderr);
    if (newTranscript && newStderr) {
      const body: TryTranscriptDelta = {
        mode: "delta",
        cursor,
        provider,
        transcriptAppend: newTranscript.append,
        transcriptTail: newTranscript.tail,
        hasTranscript: transcript !== null,
        stderrAppend: newStderr.append,
        stderrTail: newStderr.tail,
        hasStderr: stderr !== null,
      };
      return { body, headers };
    }
  }

  const { events, lineCount } =
    transcript === null ? { events: [], lineCount: 0 } : readTranscript(provider, transcript.text);
  const base: TryTranscript = { transcript: transcript?.text ?? null, stderr: stderr?.text ?? null, events, lineCount };
  if (cursorParam === undefined) return { body: base, headers };
  const full: TryTranscriptFull = { mode: "full", cursor, provider, ...base };
  return { body: full, headers };
}
