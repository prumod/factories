type Json = Record<string, unknown>;

export interface Message {
  kind: "message";
  id: string;
  text: string;
  line: number;
}

export interface ToolResult {
  text: string;
  isError: boolean;
  output: Json | null;
  line: number;
}

export interface ToolCall {
  kind: "tool";
  id: string;
  name: string;
  input: Json;
  result: ToolResult | null;
  durationMs: number | null;
  line: number;
  activity: TranscriptEvent[];
}

export interface Finish {
  kind: "finish";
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
  lineCount: number;
}

export const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : null);
export const text = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function storedLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** The stored lines with their line numbers in the file: lines can repeat, their numbers cannot. */
export function numberedLines(text: string): { number: number; text: string }[] {
  return storedLines(text).map((line, i) => ({ number: i + 1, text: line }));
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
  // The turn each message belongs to: a turn's next text block joins its message only while nothing came between them.
  const turnOf = new WeakMap<Message, string>();
  const container = (line: Json) => {
    const parent = str(line.parent_tool_use_id);
    return (parent && calls.get(parent)?.activity) || top;
  };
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
          const events = container(line);
          const last = events.at(-1);
          if (last?.kind === "message" && turnOf.get(last) === id) last.text += `\n\n${block.text as string}`;
          else {
            const m: Message = { kind: "message", id: `${id}@${i}`, text: block.text as string, line: i };
            turnOf.set(m, id);
            events.push(m);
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

// Where claude.ts runs Claude Code: paths are shown relative to the repository there.
const REPO = "/workspace/repo/";
export const repoPath = (p: string) => (p.startsWith(REPO) ? p.slice(REPO.length) : p);
const firstLine = (s: string) => s.split("\n", 1)[0]!;

export function toolSummary(call: Pick<ToolCall, "input">): string {
  const { input } = call;
  const path = text(input.file_path) || text(input.notebook_path) || text(input.path);
  const summary = text(input.command) || (path && repoPath(path)) || text(input.pattern) || text(input.description) || text(input.url) || text(input.query);
  return firstLine(summary || text(Object.values(input).find((v) => typeof v === "string")));
}

const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);

export const startsSubagent = (call: ToolCall) => SUBAGENT_TOOLS.has(call.name) || call.activity.length > 0;

export const subagentType = (call: ToolCall) => text(call.input.subagent_type) || "subagent";

export function subagentName(call: ToolCall): string {
  const description = text(call.input.description);
  return `${subagentType(call)} subagent${description ? `: ${description}` : ""}`;
}
