/**
 * Reads a stored Transcript, for every backend consumer: the run timeline's ticks and subagents, the
 * step runner's models used and final result. Parsing lives in `@factory/api/transcript` so the
 * backend and dashboard share the same incremental parser.
 */
import type {
  SubagentRun,
  ToolTick,
  TranscriptEvent,
  TranscriptFinish,
  TranscriptToolCall,
  TryToolCalls,
} from "@factory/api";
import { parseTranscript } from "@factory/api/transcript";

import type { Harness } from "./config.js";

export interface Transcript {
  /** The agent's own events, in order. A subagent's events are nested in its call's `activity`. */
  events: Array<TranscriptEvent>;
  /** How many lines the file has: the count the raw view and the ticks share. */
  lineCount: number;
  /** Every model the transcript names, once each, sorted by code point. */
  models: Array<string>;
}

const isToolCall = (e: TranscriptEvent): e is TranscriptToolCall => e.kind === "tool";

/** The tool and what it did, in one line: "Bash: npm test". */
const toolLabel = (c: TranscriptToolCall) => `${c.name}: ${c.summary}`;

/**
 * The events of a stored transcript. The step's Harness picks the adapter; a step with none
 * stored, or with a value this version does not know, is a Claude step. A line that is not a JSON
 * object still counts as a line.
 */
export function readTranscript(provider: Harness, stored: string): Transcript {
  return parseTranscript(provider, stored);
}

/** The run timeline's ticks and subagent lanes. */
export function toolCalls(transcript: Transcript): TryToolCalls {
  const tick = (c: TranscriptToolCall): ToolTick => ({
    label: toolLabel(c),
    line: c.line,
    failed: c.result?.isError === true,
  });
  const top = transcript.events.filter(isToolCall);
  const subagents: Array<SubagentRun> = top.flatMap((c) =>
    c.subagent
      ? [
          {
            id: c.id,
            type: c.subagent.type,
            description: c.subagent.description,
            line: c.line,
            endLine: c.result?.line ?? null,
            durationMs: c.durationMs,
            failed: c.result?.isError === true,
            calls: c.activity.filter(isToolCall).map(tick),
          },
        ]
      : [],
  );
  return { lines: transcript.lineCount, calls: top.map(tick), subagents };
}

/** The last session's outcome, for a step that wrote no result file. */
export function finalResult(transcript: Transcript): { subtype: string; result: string } | null {
  const last = transcript.events.filter((e): e is TranscriptFinish => e.kind === "finish").at(-1);
  return last ? { subtype: last.subtype ?? "", result: last.text ?? "" } : null;
}
