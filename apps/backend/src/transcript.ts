/**
 * Reads a stored Transcript, for every backend consumer: the run timeline's ticks and subagents, the
 * chat's end-of-run text, and the step runner's models used and final result. One function per Agent
 * provider turns that provider's lines into the same events. Lines split on `\n` only, so line numbers
 * agree with the raw view, and a raw U+2028 inside a JSON string stays inside its line. The text read
 * here is the stored file, which the step runner has already redacted.
 */
import type { SubagentRun, ToolTick, TryToolCalls } from "@factory/api";

import type { AgentProvider } from "./config.js";
import { isObject, type Json } from "./json.js";
import { codepointCompare } from "./paths.js";

export interface TranscriptMessage {
  kind: "message";
  id: string;
  text: string;
  /** The line it starts on (0-based). */
  line: number;
  /** The id of the subagent call it belongs to, as its line names it; null for the agent's own. */
  parentId: string | null;
}

export interface TranscriptToolResult {
  text: string;
  isError: boolean;
  /** The provider's structured output for the call, when it recorded one. */
  output: Json | null;
  line: number;
}

export interface TranscriptToolCall {
  kind: "tool";
  id: string;
  name: string;
  input: Json;
  /** The tool and what it did, in one line: "Bash: npm test". */
  label: string;
  result: TranscriptToolResult | null;
  durationMs: number | null;
  line: number;
  parentId: string | null;
  /** What a subagent did: its messages and calls, in order. */
  activity: TranscriptEvent[];
  /** Set when this call started a subagent. */
  subagent: { type: string; description: string } | null;
}

/** The end of one session: a resumed step's file holds one per session. */
export interface TranscriptFinish {
  kind: "finish";
  subtype: string | null;
  isError: boolean;
  /** The session's final text; null when the provider recorded none. */
  text: string | null;
  turns: number | null;
  durationMs: number | null;
  costUsd: number | null;
  line: number;
}

export type TranscriptEvent = TranscriptMessage | TranscriptToolCall | TranscriptFinish;

export interface Transcript {
  /** The agent's own events, in order. A subagent's events are nested in its call's `activity`. */
  events: TranscriptEvent[];
  /** How many lines the file has: the count the raw view and the ticks share. */
  lineCount: number;
  /** Every model the transcript names, once each, sorted by code point. */
  models: string[];
  /** Failed tool results whose call is not in the text, as in a tail read from the middle of a file. */
  unmatchedErrors: { text: string; line: number; parentId: string | null }[];
}

type ParsedLine = { index: number; value: Json };
type Adapted = Omit<Transcript, "lineCount">;

const str = (v: unknown) => (typeof v === "string" ? v : null);
const text = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const firstLine = (s: string) => s.split("\n", 1)[0]!;
const isToolCall = (e: TranscriptEvent): e is TranscriptToolCall => e.kind === "tool";

/** Tools that start a subagent in Claude Code. */
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
/** Where the agent's repository sits in its sandbox: paths are shown relative to it. */
const REPO = "/workspace/repo/";

function label(name: string, input: Json): string {
  const path = text(input.file_path) || text(input.notebook_path) || text(input.path);
  const what =
    text(input.command) ||
    (path.startsWith(REPO) ? path.slice(REPO.length) : path) ||
    text(input.pattern) ||
    text(input.description) ||
    text(input.url) ||
    text(input.query) ||
    text(Object.values(input).find((v) => typeof v === "string"));
  return `${name}: ${firstLine(what)}`;
}

/** A tool result's text: a string, or its blocks. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(isObject)
    .map((b) => (b.type === "text" ? text(b.text) : `[${String(b.type)}]`))
    .join("\n");
}

/** Claude Code's `stream-json` lines. */
function readClaude(lines: ParsedLine[]): Adapted {
  const events: TranscriptEvent[] = [];
  const models: string[] = [];
  const unmatchedErrors: Transcript["unmatchedErrors"] = [];
  const calls = new Map<string, TranscriptToolCall>();
  const times = new Map<number, number>();
  // A turn's next text block joins its message only while nothing came between them.
  const turnOf = new WeakMap<TranscriptMessage, string>();
  const containerOf = (parent: string | null) => (parent && calls.get(parent)?.activity) || events;

  for (const { index, value: line } of lines) {
    const at = str(line.timestamp);
    if (at && !Number.isNaN(Date.parse(at))) times.set(index, Date.parse(at));
    const parentId = str(line.parent_tool_use_id) || null;
    const message = isObject(line.message) ? line.message : null;
    if (line.type === "system" && str(line.model)) models.push(line.model as string);
    if (line.type === "assistant" && str(message?.model)) models.push(message!.model as string);
    if (line.type === "assistant" && message && Array.isArray(message.content)) {
      const turn = str(message.id) ?? `line-${index}`;
      for (const block of message.content.filter(isObject)) {
        if (block.type === "text" && str(block.text)) {
          const container = containerOf(parentId);
          const last = container.at(-1);
          if (last?.kind === "message" && turnOf.get(last) === turn) last.text += `\n\n${block.text as string}`;
          else {
            const m: TranscriptMessage = { kind: "message", id: `${turn}@${index}`, text: block.text as string, line: index, parentId };
            turnOf.set(m, turn);
            container.push(m);
          }
        } else if (block.type === "tool_use" && str(block.id)) {
          const name = str(block.name) || "tool";
          const input = isObject(block.input) ? block.input : {};
          const call: TranscriptToolCall = { kind: "tool", id: block.id as string, name, input, label: label(name, input), result: null, durationMs: null, line: index, parentId, activity: [], subagent: null };
          containerOf(parentId).push(call);
          calls.set(call.id, call);
        }
      }
    } else if (line.type === "user" && message && Array.isArray(message.content)) {
      for (const block of message.content.filter(isObject)) {
        if (block.type !== "tool_result") continue;
        const call = calls.get(text(block.tool_use_id));
        if (!call) {
          if (block.is_error === true) unmatchedErrors.push({ text: resultText(block.content), line: index, parentId });
          continue;
        }
        const output = isObject(line.tool_use_result) ? line.tool_use_result : null;
        call.result = { text: resultText(block.content), isError: block.is_error === true, output, line: index };
        const started = times.get(call.line);
        const ended = times.get(index);
        call.durationMs = num(output?.durationMs) ?? num(output?.totalDurationMs) ?? (started !== undefined && ended !== undefined ? ended - started : null);
      }
    } else if (line.type === "result") {
      if (isObject(line.modelUsage)) models.push(...Object.keys(line.modelUsage));
      events.push({
        kind: "finish",
        subtype: str(line.subtype),
        isError: line.is_error === true,
        text: str(line.result),
        turns: num(line.num_turns),
        durationMs: num(line.duration_ms),
        costUsd: num(line.total_cost_usd),
        line: index,
      });
    }
  }
  for (const call of calls.values()) {
    if (SUBAGENT_TOOLS.has(call.name) || call.activity.length > 0) call.subagent = { type: text(call.input.subagent_type) || "subagent", description: text(call.input.description) };
  }
  return { events, models, unmatchedErrors };
}

/**
 * `agy --output-format stream-json` lines: `init`, `step_update` and `result`. A step sends several
 * updates under one `step_index` of its conversation, and a subagent's steps carry the subagent's
 * own `conversation_id`. A resumed session may count its steps from zero again.
 */
function readAgy(lines: ParsedLine[]): Adapted {
  const events: TranscriptEvent[] = [];
  const models: string[] = [];
  const calls = new Map<string, TranscriptToolCall>();
  const messages = new Map<string, TranscriptMessage>();
  const subagentCalls = new Map<string, TranscriptToolCall>();
  let session = 0;

  for (const { index, value: line } of lines) {
    if (line.event === "init") {
      const conversation = text(line.conversation_id);
      if (!subagentCalls.has(conversation)) session++;
      if (isObject(line.init) && str(line.init.model)) models.push(line.init.model as string);
    } else if (line.event === "result" && isObject(line.result)) {
      const seconds = num(line.result.duration_seconds);
      events.push({
        kind: "finish",
        subtype: str(line.result.status),
        isError: line.result.status === "ERROR",
        text: str(line.result.response) || str(line.result.error) || null,
        turns: num(line.result.num_turns),
        durationMs: seconds === null ? null : seconds * 1000,
        costUsd: null,
        line: index,
      });
      session++;
    } else if (line.event === "step_update" && isObject(line.step_update)) {
      const update = line.step_update;
      const conversation = str(update.conversation_id) ?? text(line.conversation_id);
      const key = `${session}:${conversation}:${String(update.step_index)}`;
      const parent = subagentCalls.get(conversation) ?? null;
      const container = parent?.activity ?? events;
      const info = isObject(update.tool_info) ? update.tool_info : null;
      const started = isObject(update.subagent_info) && Array.isArray(update.subagent_info.subagents) ? update.subagent_info.subagents.filter(isObject) : [];
      if (update.step_type === "agent_response") {
        const delta = str(update.text_delta);
        if (!delta) continue;
        const message = messages.get(key);
        if (message) message.text += delta;
        else {
          const m: TranscriptMessage = { kind: "message", id: key, text: delta, line: index, parentId: parent?.id ?? null };
          messages.set(key, m);
          container.push(m);
        }
      } else if (update.step_type === "tool" || update.step_type === "subagent" || info || str(update.tool_name) || started.length > 0) {
        let call = calls.get(key);
        if (!call) {
          call = { kind: "tool", id: key, name: "tool", input: {}, label: "", result: null, durationMs: null, line: index, parentId: parent?.id ?? null, activity: [], subagent: null };
          calls.set(key, call);
          container.push(call);
        }
        call.name = str(info?.name) || str(update.tool_name) || (update.step_type === "subagent" ? "subagent" : call.name);
        if (isObject(info?.parameters)) call.input = info.parameters;
        if (started.length > 0 || update.step_type === "subagent") {
          const first = started[0];
          call.subagent = { type: text(first?.type_name) || call.subagent?.type || "subagent", description: firstLine(text(first?.initial_prompt)) || call.subagent?.description || "" };
          if (Object.keys(call.input).length === 0 && call.subagent.description) call.input = { description: call.subagent.description };
          for (const s of started) if (str(s.conversation_id)) subagentCalls.set(s.conversation_id as string, call);
        }
        call.label = label(call.name, call.input);
        if (update.state === "DONE" || update.state === "ERROR") {
          const error = isObject(info?.error) ? info.error : null;
          call.result = { text: [str(error?.message), str(info?.output)].filter(Boolean).join("\n"), isError: update.state === "ERROR" || error !== null, output: info, line: index };
          const seconds = num(update.duration_seconds);
          call.durationMs = seconds === null ? null : seconds * 1000;
        }
      }
    }
  }
  return { events, models, unmatchedErrors: [] };
}

/**
 * The events of a stored transcript. The step's provider picks the adapter; a step with no stored
 * provider is a Claude step. A line that is not a JSON object still counts as a line.
 */
export function readTranscript(provider: AgentProvider, stored: string): Transcript {
  const raw = stored.split("\n");
  if (raw.at(-1) === "") raw.pop();
  const lines: ParsedLine[] = [];
  raw.forEach((line, index) => {
    try {
      const value: unknown = JSON.parse(line);
      if (isObject(value)) lines.push({ index, value });
    } catch {
      // Not a JSON line, or a tail that starts mid-line.
    }
  });
  const adapted = provider === "agy" ? readAgy(lines) : readClaude(lines);
  return { ...adapted, lineCount: raw.length, models: [...new Set(adapted.models)].sort(codepointCompare) };
}

/** The run timeline's ticks and subagent lanes. */
export function toolCalls(transcript: Transcript): TryToolCalls {
  const tick = (c: TranscriptToolCall): ToolTick => ({ label: c.label, line: c.line, failed: c.result?.isError === true });
  const top = transcript.events.filter(isToolCall);
  const subagents: SubagentRun[] = top.flatMap((c) =>
    c.subagent
      ? [{ id: c.id, type: c.subagent.type, description: c.subagent.description, line: c.line, endLine: c.result?.line ?? null, durationMs: c.durationMs, failed: c.result?.isError === true, calls: c.activity.filter(isToolCall).map(tick) }]
      : [],
  );
  return { lines: transcript.lineCount, calls: top.map(tick), subagents };
}

/** The last session's outcome, for a step that wrote no result file. */
export function finalResult(transcript: Transcript): { subtype: string; result: string } | null {
  const last = transcript.events.filter((e): e is TranscriptFinish => e.kind === "finish").at(-1);
  return last ? { subtype: last.subtype ?? "", result: last.text ?? "" } : null;
}

/** The most text transcriptEnd gives: enough for the chat model to explain a try, small enough for a tool result. */
export const TRANSCRIPT_END_CHARS = 4000;
/** The most of one step (a message, a tool call, a tool error) the end of an unfinished try shows. */
const STEP_CHARS = 1000;

/** `s` cut to `max` characters, keeping its start (`end` false) or its end. */
function cut(s: string, max: number, end: boolean): string {
  if (s.length <= max) return s;
  return end ? `…${s.slice(s.length - max + 1)}` : `${s.slice(0, max - 1)}…`;
}

/**
 * How a try's transcript ends, at most TRANSCRIPT_END_CHARS long. A try that finished has a finish
 * event with text (`finished`). A try that was killed or timed out has none: then the last things
 * the agent said, the tool calls it made and the tool errors it got, oldest first, with the newest
 * kept when they do not all fit. Subagents' lines are left out. Null when there is nothing to show.
 */
export function transcriptEnd(transcript: Transcript): { finished: boolean; text: string } | null {
  const finish = transcript.events.filter((e): e is TranscriptFinish => e.kind === "finish" && e.text !== null).at(-1);
  if (finish) return { finished: true, text: cut(finish.text!, TRANSCRIPT_END_CHARS, false) };
  const steps: { line: number; text: string }[] = [];
  for (const event of transcript.events) {
    if (event.kind === "finish" || event.parentId !== null) continue;
    if (event.kind === "message") {
      if (event.text.trim()) steps.push({ line: event.line, text: event.text.trim() });
      continue;
    }
    steps.push({ line: event.line, text: `[tool call] ${event.label}` });
    if (event.result?.isError) steps.push({ line: event.result.line, text: `[tool error] ${event.result.text}` });
  }
  for (const error of transcript.unmatchedErrors) if (error.parentId === null) steps.push({ line: error.line, text: `[tool error] ${error.text}` });
  steps.sort((a, b) => a.line - b.line);
  const kept: string[] = [];
  let size = 0;
  for (const step of steps.reverse()) {
    const shown = cut(step.text, Math.min(STEP_CHARS, TRANSCRIPT_END_CHARS - size), true);
    if (size > 0 && size + shown.length + 1 > TRANSCRIPT_END_CHARS) break;
    kept.unshift(shown);
    size += shown.length + 1;
  }
  return kept.length ? { finished: false, text: kept.join("\n") } : null;
}
