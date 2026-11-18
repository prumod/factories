/**
 * The transcript normaliser: Claude Code `stream-json` lines (as a try stored them) to the ordered
 * events the Transcript tab, the timeline's tool ticks and the subagent lanes read.
 *
 * - An assistant turn arrives as one line per content block; blocks of one turn share `message.id`.
 * - A tool's result arrives in a user line, paired with its call by `tool_use_id`.
 * - What a subagent did carries `parent_tool_use_id`: the call (Task, Agent) that started it.
 * - A `result` line closes the run.
 * Lines that are not JSON, or of a kind not listed here, are skipped; the Raw tab still shows them.
 */
type Json = Record<string, unknown>;

export interface Message {
  kind: "message";
  id: string;
  /** Markdown. */
  text: string;
  /** Index of the line it starts on. */
  line: number;
}

export interface ToolResult {
  /** What the tool told the model. */
  text: string;
  isError: boolean;
  /** Claude Code's structured output (`tool_use_result`), shaped per tool; absent from older transcripts. */
  output: Json | null;
  line: number;
}

export interface ToolCall {
  kind: "tool";
  id: string;
  name: string;
  input: Json;
  /** Null when the transcript ends before the tool answered. */
  result: ToolResult | null;
  /** How long the call took, when the transcript records it. */
  durationMs: number | null;
  line: number;
  /** What a subagent started by this call did, in order. Empty for every other tool. */
  activity: TranscriptEvent[];
}

/** The closing `result` line. */
export interface Finish {
  kind: "finish";
  /** success, error_max_turns, error_during_execution... */
  subtype: string;
  isError: boolean;
  turns: number | null;
  durationMs: number | null;
  costUsd: number | null;
  line: number;
}

export type TranscriptEvent = Message | ToolCall | Finish;

export interface Normalised {
  events: TranscriptEvent[];
  /** Every stored line, parsed or not: positions on the timeline are fractions of it. */
  lineCount: number;
}

export const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : null);
/** A string field of a tool's input or output, or "". */
export const text = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function storedLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(isObject)
    .map((b) => (b.type === "text" ? (str(b.text) ?? "") : `[${String(b.type)}]`))
    .join("\n");
}

export function normalise(stored: string): Normalised {
  const lines = storedLines(stored);
  const top: TranscriptEvent[] = [];
  const calls = new Map<string, ToolCall>();
  const messages = new Map<string, Message>();
  /** Where a line's events go: under the subagent call it names, else the top level. */
  const container = (line: Json) => {
    const parent = str(line.parent_tool_use_id);
    return (parent && calls.get(parent)?.activity) || top;
  };
  /** When each line happened, for lines that record it. */
  const times = new Map<number, number>();

  lines.forEach((raw, i) => {
    let line: unknown;
    try {
      line = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isObject(line)) return;
    const at = str(line.timestamp);
    if (at && !Number.isNaN(Date.parse(at))) times.set(i, Date.parse(at));
    const message = isObject(line.message) ? line.message : null;
    if (line.type === "assistant" && message && Array.isArray(message.content)) {
      const id = str(message.id) ?? `line-${i}`;
      for (const block of message.content.filter(isObject)) {
        if (block.type === "text" && str(block.text)) {
          const known = messages.get(id);
          if (known) known.text += `\n\n${block.text as string}`;
          else {
            const m: Message = { kind: "message", id, text: block.text as string, line: i };
            messages.set(id, m);
            container(line).push(m);
          }
        } else if (block.type === "tool_use" && str(block.id)) {
          const call: ToolCall = { kind: "tool", id: block.id as string, name: str(block.name) ?? "tool", input: isObject(block.input) ? block.input : {}, result: null, durationMs: null, line: i, activity: [] };
          calls.set(call.id, call);
          container(line).push(call);
        }
      }
    } else if (line.type === "user" && message && Array.isArray(message.content)) {
      for (const block of message.content.filter(isObject)) {
        const call = block.type === "tool_result" ? calls.get(str(block.tool_use_id) ?? "") : undefined;
        if (!call) continue;
        const output = isObject(line.tool_use_result) ? line.tool_use_result : null;
        call.result = { text: resultText(block.content), isError: block.is_error === true, output, line: i };
        const started = times.get(call.line);
        call.durationMs = num(output?.durationMs) ?? num(output?.totalDurationMs) ?? (started !== undefined && times.has(i) ? times.get(i)! - started : null);
      }
    } else if (line.type === "result") {
      top.push({
        kind: "finish",
        subtype: str(line.subtype) ?? "unknown",
        isError: line.is_error === true,
        turns: num(line.num_turns),
        durationMs: num(line.duration_ms),
        costUsd: num(line.total_cost_usd),
        line: i,
      });
    }
  });
  return { events: top, lineCount: lines.length };
}

/** Where the agent's repository sits in its sandbox (claude.ts runs Claude Code there): paths are shown relative to it. */
const REPO = "/workspace/repo/";
export const repoPath = (p: string) => (p.startsWith(REPO) ? p.slice(REPO.length) : p);
const firstLine = (s: string) => s.split("\n", 1)[0]!;

/** What a call did, in one line: its command, file, pattern or description. */
export function toolSummary(call: Pick<ToolCall, "input">): string {
  const { input } = call;
  const path = text(input.file_path) || text(input.notebook_path) || text(input.path);
  const summary = text(input.command) || (path && repoPath(path)) || text(input.pattern) || text(input.description) || text(input.url) || text(input.query);
  return firstLine(summary || text(Object.values(input).find((v) => typeof v === "string")));
}

/**
 * Where line `line` stands in the transcript, from 0 (first line) to 1 (last). Assistant lines carry
 * no time, so the timeline places a call by its line.
 */
export const position = (n: Normalised, line: number) => line / Math.max(n.lineCount - 1, 1);

/** Tools that start a subagent. */
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);

/** A call that started a subagent: what the subagent did is its `activity`. */
export const startsSubagent = (call: ToolCall) => SUBAGENT_TOOLS.has(call.name) || call.activity.length > 0;

/** The subagent's kind, as the call named it (Explore, general-purpose...). */
export const subagentType = (call: ToolCall) => text(call.input.subagent_type) || "subagent";

/** "Explore subagent: Find upload callers" */
export function subagentName(call: ToolCall): string {
  const description = text(call.input.description);
  return `${subagentType(call)} subagent${description ? `: ${description}` : ""}`;
}
