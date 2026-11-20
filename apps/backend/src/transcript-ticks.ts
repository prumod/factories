/**
 * The tool calls of a stored Claude Code `stream-json` transcript, for the run timeline's ticks and
 * subagent lanes: small enough to ship with every run detail, so the dashboard never fetches a whole
 * transcript to draw them. The browser's normaliser (apps/browser/src/lib/transcript.ts) reads the
 * same lines for the Transcript tab: a call's id, `parent_tool_use_id` for a subagent's calls, and
 * the tool result's `tool_use_id` and `is_error`.
 */
import type { SubagentRun, ToolTick, TryToolCalls } from "@factory/api";

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v : "");

/** Tools that start a subagent. */
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
/** Where the agent's repository sits in its sandbox (claude.ts): paths are shown relative to it. */
const REPO = "/workspace/repo/";

/** "Bash: npm test", "Edit: src/upload.ts": the tool and what it did, in one line. */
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
  return `${name}: ${what.split("\n", 1)[0]}`;
}

interface Call {
  id: string;
  name: string;
  input: Json;
  line: number;
  parent: string | null;
  resultLine: number | null;
  failed: boolean;
  durationMs: number | null;
}

export function toolCalls(transcript: string): TryToolCalls {
  const lines = transcript.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const calls = new Map<string, Call>();
  lines.forEach((raw, i) => {
    let line: unknown;
    try {
      line = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isObject(line) || !isObject(line.message) || !Array.isArray(line.message.content)) return;
    const parent = text(line.parent_tool_use_id) || null;
    for (const block of line.message.content.filter(isObject)) {
      if (line.type === "assistant" && block.type === "tool_use" && text(block.id)) {
        const input = isObject(block.input) ? block.input : {};
        calls.set(text(block.id), { id: text(block.id), name: text(block.name) || "tool", input, line: i, parent, resultLine: null, failed: false, durationMs: null });
      } else if (line.type === "user" && block.type === "tool_result") {
        const call = calls.get(text(block.tool_use_id));
        if (!call) continue;
        const output = isObject(line.tool_use_result) ? line.tool_use_result : {};
        call.resultLine = i;
        call.failed = block.is_error === true;
        const ms = output.durationMs ?? output.totalDurationMs;
        call.durationMs = typeof ms === "number" && Number.isFinite(ms) ? ms : null;
      }
    }
  });
  const tick = (c: Call): ToolTick => ({ label: label(c.name, c.input), line: c.line, failed: c.failed });
  const all = [...calls.values()];
  const top = all.filter((c) => c.parent === null || !calls.has(c.parent));
  const subagents: SubagentRun[] = top
    .filter((c) => SUBAGENT_TOOLS.has(c.name) || all.some((d) => d.parent === c.id))
    .map((c) => ({
      id: c.id,
      type: text(c.input.subagent_type) || "subagent",
      description: text(c.input.description),
      line: c.line,
      endLine: c.resultLine,
      durationMs: c.durationMs,
      failed: c.failed,
      calls: all.filter((d) => d.parent === c.id).map(tick),
    }));
  return { lines: lines.length, calls: top.map(tick), subagents };
}

/** What the agent said last: the `result` line's text, which Claude Code writes when a run ends; null without one. */
export function finalMessage(transcript: string): string | null {
  let last: string | null = null;
  for (const raw of transcript.split("\n")) {
    let line: unknown;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    if (isObject(line) && line.type === "result" && typeof line.result === "string") last = line.result;
  }
  return last;
}
