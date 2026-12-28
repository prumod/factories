/**
 * Reads a stored Transcript, for every backend consumer: the run timeline's ticks and subagents, the
 * step runner's models used and final result. One function per Harness
 * turns its lines into the same events. Lines split on `\n` only, so line numbers agree with the raw
 * view, and a raw U+2028 inside a JSON string stays inside its line. The text read here is the
 * stored file, which the step runner has already redacted.
 */
import type {
  SubagentRun,
  ToolTick,
  TranscriptEvent,
  TranscriptFinish,
  TranscriptMessage,
  TranscriptToolCall,
  TryToolCalls,
} from "@factory/api";

import type { Harness } from "./config.js";
import { isObject } from "./json.js";
import type { Json } from "./json.js";
import { codepointCompare } from "./paths.js";

export interface Transcript {
  /** The agent's own events, in order. A subagent's events are nested in its call's `activity`. */
  events: Array<TranscriptEvent>;
  /** How many lines the file has: the count the raw view and the ticks share. */
  lineCount: number;
  /** Every model the transcript names, once each, sorted by code point. */
  models: Array<string>;
}

type ParsedLine = { index: number; value: Json };
type Adapted = Omit<Transcript, "lineCount">;

const stringOrNull = (v: unknown) => (typeof v === "string" ? v : null);
const text = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
function msFromSeconds(v: unknown): number | null {
  const seconds = num(v);
  return seconds === null ? null : seconds * 1000;
}
const firstLine = (s: string) => s.split("\n", 1)[0]!;
const isToolCall = (e: TranscriptEvent): e is TranscriptToolCall => e.kind === "tool";

/** Tools that start a subagent in Claude Code. */
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
/** Where the agent's repository sits in its sandbox: paths are shown relative to it. */
const REPO = "/workspace/repo/";

/** The file a call's input names, relative to the repository; "" when it names none. */
function repoFile(input: Json): string {
  const path = text(input.file_path) || text(input.notebook_path) || text(input.path);
  return path.startsWith(REPO) ? path.slice(REPO.length) : path;
}

/** What a call did, in one line. */
function summarise(input: Json): string {
  const what =
    text(input.command) ||
    repoFile(input) ||
    text(input.pattern) ||
    text(input.description) ||
    text(input.url) ||
    text(input.query) ||
    text(Object.values(input).find((v) => typeof v === "string"));
  return firstLine(what);
}

/** The tool and what it did, in one line: "Bash: npm test". */
const toolLabel = (c: TranscriptToolCall) => `${c.name}: ${c.summary}`;

/** A call that has no result yet. */
function newToolCall(id: string, name: string, input: Json, line: number, parentId: string | null): TranscriptToolCall {
  return {
    kind: "tool",
    id,
    name,
    input,
    summary: summarise(input),
    path: repoFile(input) || null,
    result: null,
    durationMs: null,
    line,
    parentId,
    activity: [],
    subagent: null,
  };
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
function readClaude(lines: Array<ParsedLine>): Adapted {
  const events: Array<TranscriptEvent> = [];
  const models: Array<string> = [];
  const calls = new Map<string, TranscriptToolCall>();
  const times = new Map<number, number>();
  // A turn's next text block joins its message only while nothing came between them.
  const turnOf = new WeakMap<TranscriptMessage, string>();
  const containerOf = (parent: string | null) => (parent && calls.get(parent)?.activity) || events;

  const appendText = (parentId: string | null, turn: string, textValue: string, lineIndex: number) => {
    const container = containerOf(parentId);
    const last = container.at(-1);
    if (last?.kind === "message" && turnOf.get(last) === turn) {
      last.text += `\n\n${textValue}`;
      return;
    }
    const entry: TranscriptMessage = {
      kind: "message",
      id: `${turn}@${lineIndex}`,
      text: textValue,
      line: lineIndex,
      parentId,
    };
    turnOf.set(entry, turn);
    container.push(entry);
  };

  for (const { index, value: line } of lines) {
    const at = stringOrNull(line.timestamp);
    if (at && !Number.isNaN(Date.parse(at))) times.set(index, Date.parse(at));
    const parentId = stringOrNull(line.parent_tool_use_id) || null;
    const message = isObject(line.message) ? line.message : null;
    if (line.type === "system" && stringOrNull(line.model)) models.push(line.model as string);
    if (line.type === "assistant" && stringOrNull(message?.model)) models.push(message!.model as string);
    if (line.type === "assistant" && message && Array.isArray(message.content)) {
      const turn = stringOrNull(message.id) ?? `line-${index}`;
      for (const block of message.content.filter(isObject)) {
        if (block.type === "text" && stringOrNull(block.text)) {
          appendText(parentId, turn, block.text as string, index);
        } else if (block.type === "tool_use" && stringOrNull(block.id)) {
          const call = newToolCall(
            block.id as string,
            stringOrNull(block.name) || "tool",
            isObject(block.input) ? block.input : {},
            index,
            parentId,
          );
          containerOf(parentId).push(call);
          calls.set(call.id, call);
        }
      }
    } else if (line.type === "user" && message && Array.isArray(message.content)) {
      for (const block of message.content.filter(isObject)) {
        if (block.type !== "tool_result") continue;
        const call = calls.get(text(block.tool_use_id));
        if (!call) continue;
        const output = isObject(line.tool_use_result) ? line.tool_use_result : null;
        call.result = { text: resultText(block.content), isError: block.is_error === true, output, line: index };
        const started = times.get(call.line);
        const ended = times.get(index);
        call.durationMs =
          num(output?.durationMs) ??
          num(output?.totalDurationMs) ??
          (started !== undefined && ended !== undefined ? ended - started : null);
      }
    } else if (line.type === "result") {
      if (isObject(line.modelUsage)) models.push(...Object.keys(line.modelUsage));
      events.push({
        kind: "finish",
        subtype: stringOrNull(line.subtype),
        isError: line.is_error === true,
        text: stringOrNull(line.result),
        turns: num(line.num_turns),
        durationMs: num(line.duration_ms),
        costUsd: num(line.total_cost_usd),
        line: index,
      });
    }
  }
  for (const call of calls.values()) {
    if (SUBAGENT_TOOLS.has(call.name) || call.activity.length > 0)
      call.subagent = { type: text(call.input.subagent_type) || "subagent", description: text(call.input.description) };
  }
  return { events, models };
}

/**
 * `agy --output-format stream-json` lines: `init`, `step_update` and `result`. A step sends several
 * updates under one `step_index` of its conversation, and a subagent's steps carry the subagent's
 * own `conversation_id`. A resumed session may count its steps from zero again.
 */
function readAgy(lines: Array<ParsedLine>): Adapted {
  const events: Array<TranscriptEvent> = [];
  const models: Array<string> = [];
  const calls = new Map<string, TranscriptToolCall>();
  const messages = new Map<string, TranscriptMessage>();
  const subagentCalls = new Map<string, TranscriptToolCall>();
  let session = 0;

  for (const { index, value: line } of lines) {
    if (line.event === "init") {
      const conversation = text(line.conversation_id);
      if (!subagentCalls.has(conversation)) session++;
      if (isObject(line.init) && stringOrNull(line.init.model)) models.push(line.init.model as string);
    } else if (line.event === "result" && isObject(line.result)) {
      // A subagent's own result ends the subagent, not the session: its parent call is still running.
      const subagent = subagentCalls.get(text(line.conversation_id));
      (subagent?.activity ?? events).push({
        kind: "finish",
        subtype: stringOrNull(line.result.status),
        isError: line.result.status === "ERROR",
        text: stringOrNull(line.result.response) || stringOrNull(line.result.error) || null,
        turns: num(line.result.num_turns),
        durationMs: msFromSeconds(line.result.duration_seconds),
        costUsd: null,
        line: index,
      });
      if (!subagent) session++;
    } else if (line.event === "step_update" && isObject(line.step_update)) {
      const update = line.step_update;
      const conversation = stringOrNull(update.conversation_id) ?? text(line.conversation_id);
      const key = `${session}:${conversation}:${String(update.step_index)}`;
      const parent = subagentCalls.get(conversation) ?? null;
      const container = parent?.activity ?? events;
      const info = isObject(update.tool_info) ? update.tool_info : null;
      const started =
        isObject(update.subagent_info) && Array.isArray(update.subagent_info.subagents)
          ? update.subagent_info.subagents.filter(isObject)
          : [];
      if (update.step_type === "agent_response") {
        const delta = stringOrNull(update.text_delta);
        if (!delta) continue;
        const message = messages.get(key);
        if (message) message.text += delta;
        else {
          const m: TranscriptMessage = {
            kind: "message",
            id: key,
            text: delta,
            line: index,
            parentId: parent?.id ?? null,
          };
          messages.set(key, m);
          container.push(m);
        }
      } else if (
        update.step_type === "tool" ||
        update.step_type === "subagent" ||
        info ||
        stringOrNull(update.tool_name) ||
        started.length > 0
      ) {
        let call = calls.get(key);
        if (!call) {
          call = newToolCall(key, "tool", {}, index, parent?.id ?? null);
          calls.set(key, call);
          container.push(call);
        }
        call.name =
          stringOrNull(info?.name) ||
          stringOrNull(update.tool_name) ||
          (update.step_type === "subagent" ? "subagent" : call.name);
        if (isObject(info?.parameters)) call.input = info.parameters;
        if (started.length > 0 || update.step_type === "subagent") {
          attachSubagentInfo(call, started, subagentCalls);
        }
        call.summary = summarise(call.input);
        call.path = repoFile(call.input) || null;
        if (update.state === "DONE" || update.state === "ERROR") {
          const error = isObject(info?.error) ? info.error : null;
          call.result = {
            text: [stringOrNull(error?.message), stringOrNull(info?.output)].filter(Boolean).join("\n"),
            isError: update.state === "ERROR" || error !== null,
            output: info,
            line: index,
          };
          call.durationMs = msFromSeconds(update.duration_seconds);
        }
      }
    }
  }
  return { events, models };
}

function attachSubagentInfo(
  call: TranscriptToolCall,
  started: ReadonlyArray<Record<string, unknown>>,
  subagentCalls: Map<string, TranscriptToolCall>,
): void {
  const first = started[0];
  call.subagent = {
    type: text(first?.type_name) || call.subagent?.type || "subagent",
    description: firstLine(text(first?.initial_prompt)) || call.subagent?.description || "",
  };
  if (Object.keys(call.input).length === 0 && call.subagent.description) {
    call.input = { description: call.subagent.description };
  }
  for (const startedSubagent of started) {
    if (stringOrNull(startedSubagent.conversation_id)) {
      subagentCalls.set(startedSubagent.conversation_id as string, call);
    }
  }
}

/** The adapter of each Harness: a new one is a type error until it has an adapter here. */
const ADAPTERS: Record<Harness, (lines: Array<ParsedLine>) => Adapted> = { claude: readClaude, agy: readAgy };

/**
 * The events of a stored transcript. The step's Harness picks the adapter; a step with none
 * stored, or with a value this version does not know, is a Claude step. A line that is not a JSON
 * object still counts as a line.
 */
export function readTranscript(provider: Harness, stored: string): Transcript {
  const raw = stored.split("\n");
  if (raw.at(-1) === "") raw.pop();
  const lines: Array<ParsedLine> = [];
  raw.forEach((line, index) => {
    try {
      const value: unknown = JSON.parse(line);
      if (isObject(value)) lines.push({ index, value });
    } catch {
      // Not a JSON line, or a tail that starts mid-line.
    }
  });
  const adapted = (Object.hasOwn(ADAPTERS, provider) ? ADAPTERS[provider] : ADAPTERS.claude)(lines);
  return { ...adapted, lineCount: raw.length, models: [...new Set(adapted.models)].sort(codepointCompare) };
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
