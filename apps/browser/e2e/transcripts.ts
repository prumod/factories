/**
 * Fixture transcripts: Claude Code `claude -p --output-format stream-json --verbose` lines, as a step
 * stores them (steps.ts AgentSandbox.claude). The shape follows the Agent SDK message types that
 * Claude Code 2.1.x declares: one assistant line per content block, blocks of one turn sharing
 * `message.id`; tool results in user lines, paired with their call by `tool_use_id`;
 * `parent_tool_use_id` set on what a subagent did; a `result` line at the end.
 */
const SESSION = "e2e-session";

type Block = Record<string, unknown>;

export class Transcript {
  private readonly lines: Array<Record<string, unknown>> = [];
  private turn = 0;
  private time: string | null = null;

  constructor(model = "e2e-model-small") {
    this.lines.push({
      type: "system",
      subtype: "init",
      cwd: "/workspace/repo",
      session_id: SESSION,
      model,
      tools: ["Bash", "Edit", "Read", "Write", "Task"],
    });
  }

  /**
   * Stamp the next line written with `time` (ISO), as Claude Code does on every assistant and user line.
   * Lines written without `at` carry no `timestamp`.
   */
  at(time: string): this {
    this.time = time;
    return this;
  }

  /** The `timestamp` field of the line being written, taking the pending `at` once. */
  private stamp(): { timestamp?: string } {
    const time = this.time;
    this.time = null;
    return time === null ? {} : { timestamp: time };
  }

  /** One assistant turn: each block on its own line, all with the turn's message id. */
  assistant(blocks: Array<Block>, parent: string | null = null): this {
    const id = `msg_e2e_${++this.turn}`;
    const stamp = this.stamp();
    for (const block of blocks) {
      this.lines.push({
        type: "assistant",
        ...stamp,
        message: {
          id,
          type: "message",
          role: "assistant",
          model: "e2e-model-small",
          content: [block],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 5 },
        },
        parent_tool_use_id: parent,
        session_id: SESSION,
        uuid: `uuid-${this.lines.length}`,
      });
    }
    return this;
  }

  say(text: string, parent: string | null = null): this {
    return this.assistant([{ type: "text", text }], parent);
  }

  call(id: string, name: string, input: Record<string, unknown>, parent: string | null = null): this {
    return this.assistant([{ type: "tool_use", id, name, input }], parent);
  }

  /** The result of call `id`: its text for the model, and Claude Code's structured output. */
  result(
    id: string,
    content: string,
    { isError = false, parent = null, output }: { isError?: boolean; parent?: string | null; output?: unknown } = {},
  ): this {
    this.lines.push({
      type: "user",
      ...this.stamp(),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
      parent_tool_use_id: parent,
      session_id: SESSION,
      uuid: `uuid-${this.lines.length}`,
      ...(output === undefined ? {} : { tool_use_result: output }),
    });
    return this;
  }

  done(result: string, numTurns = this.turn): this {
    this.lines.push({
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 95_000,
      num_turns: numTurns,
      result,
      total_cost_usd: 0.12,
      session_id: SESSION,
    });
    return this;
  }

  /** The stored file's lines. */
  get jsonl(): Array<string> {
    return this.lines.map((l) => JSON.stringify(l));
  }

  toString(): string {
    return this.jsonl.join("\n") + "\n";
  }
}
