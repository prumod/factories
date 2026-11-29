/**
 * A scripted AG-UI agent in place of the chat's Claude agent (src/chat.ts), for the E2E backend
 * (server.ts): no model, the same events the real adapter streams. It reads the suite's runs
 * through the same run views the real read tools use, so its tool rows, links and approval cards
 * point at seeded runs.
 *
 * What it does depends on the operator's last message (lowercase):
 *   "markdown"          a reply with a heading, a list, a table and a code block
 *   "long" or "stop"    a long reply, streamed slowly, until Stop
 *   "needs me"          list_runs (needs_me), then the runs as links
 *   "why"               why_escalated for the newest ESCALATED run, then an explanation
 *   "approve"           approve_run for the newest AWAIT_PLAN_APPROVAL run
 *   "answer"            answer_run for the newest NEEDS_INFO run, with the text after "answer:"
 *   "retry"             retry_run for the newest ESCALATED or REJECTED run, with a note
 *                       (several of these: one call each, in this order, in one reply;
 *                       a "#N" in the message picks that issue's run over the newest)
 *   "resume fails"      with an action word: the reply that resumes once its calls are decided
 *                       fails, as when the stored Claude session cannot be resumed
 *   anything else       a short reply
 * After action tools' results it reports each one. An action tool the browser did not offer
 * (input.tools) fails the reply.
 */
import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { randomUUID } from "node:crypto";
import type { RunSummary } from "@factory/api";
import { ACTION_TOOLS, READ_TOOL_PREFIX } from "@factory/api/chat";
import type { ActionToolArgs, ActionToolName, ActionToolResult, ReadToolName } from "@factory/api/chat";
import { Observable } from "rxjs";

import { listRuns } from "../../src/chat.js";
import type { RunThreadScopes } from "../../src/run-threads.js";
import type { RunViews } from "../../src/run-views.js";

/** What the fake says of a done action, by tool. */
const DONE: Record<ActionToolName, (issue: number) => string> = {
  answer_run: (n) => `Answered the questions of #${n}.`,
  approve_run: (n) => `Approved the plan of #${n}.`,
  decline_run: (n) => `Declined the approval request of #${n}.`,
  request_changes_run: (n) => `Asked for changes to the plan of #${n}.`,
  retry_run: (n) => `Retried #${n}.`,
};

/** The model's report of one action result. */
function report(tool: ActionToolName, content: string): string {
  let result: ActionToolResult;
  try {
    result = JSON.parse(content) as ActionToolResult;
  } catch {
    return content;
  }
  if (result.status === "declined") return "Understood: I left the run as it is.";
  if (result.status === "refused") return `The factory refused: ${result.error}.`;
  return `${DONE[tool](result.run.issue)} It is now in ${result.run.state}.`;
}

const MARKDOWN = `## Runs this week

The factory finished **3 runs** and one is waiting on you:

- \`#41\` added retries to the webhook client
- \`#42\` fixed the flaky date test
- \`#43\` waits in AWAIT_PLAN_APPROVAL

| Run | State | Fix attempts |
| --- | --- | --- |
| #41 | OPEN_PR | 0 |
| #42 | OPEN_PR | 2 |

The retry it added:

\`\`\`ts
export async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((r) => setTimeout(r, 2 ** i * 100));
    }
  }
}
\`\`\`
`;

/** The error a resume fails with ("resume fails"): what the real adapter reports when Claude Code cannot resume the session. */
export const RESUME_FAILS = "Claude Code process exited with code 1: the stored session could not be resumed";

const text = (m: Message | undefined) =>
  typeof m?.content === "string"
    ? m.content
    : Array.isArray(m?.content)
      ? m.content.map((c) => ("text" in c ? c.text : "")).join("")
      : "";

/** Text in chunks of a few words, as a model streams it. */
const chunks = (s: string) => s.match(/\S+\s*|\s+/g) ?? [];

/** The running reply of each thread, so a Stop (on another clone of the agent) can end it. */
const running = new Map<string, AbortController>();

export function fakeChatAgent(allViews: RunViews, agentId: string, scopes: RunThreadScopes): AbstractAgent {
  class FakeChatAgent extends AbstractAgent {
    override abortRun(): void {
      running.get(this.threadId)?.abort();
    }

    override run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable<BaseEvent>((out) => {
        const stop = new AbortController();
        running.set(input.threadId, stop);
        /** What this turn may read: in a Run Thread, only its run, as the real agent. */
        let views = allViews;
        const emit = (event: Record<string, unknown>) => {
          if (!stop.signal.aborted) out.next(event as unknown as BaseEvent);
        };
        const sleep = (ms: number) =>
          new Promise((r) => {
            setTimeout(r, ms);
          });
        // As the real adapter: each model turn is its own message, and a read tool's result ends the turn.
        const turnId = () => `msg_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
        let messageId = turnId();
        let textOpen = false;
        /** Action tool calls the run ends waiting on: the browser answers them (chat.ts, frontend tools). */
        const pending: Array<string> = [];
        /** This run's messages, for the snapshot the real adapter ends a run with. */
        const runMessages: Array<Message> = [];
        const turn = (): Extract<Message, { role: "assistant" }> => {
          const found = runMessages.find((m) => m.id === messageId);
          if (found) return found as Extract<Message, { role: "assistant" }>;
          const added: Extract<Message, { role: "assistant" }> = { id: messageId, role: "assistant" };
          runMessages.push(added);
          return added;
        };

        const say = async (s: string, ms = 25) => {
          if (!textOpen) emit({ type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" });
          textOpen = true;
          for (const c of chunks(s)) {
            if (stop.signal.aborted) return;
            emit({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: c });
            const current = turn();
            current.content = `${current.content ?? ""}${c}`;
            await sleep(ms);
          }
        };
        const endText = () => {
          if (textOpen) emit({ type: EventType.TEXT_MESSAGE_END, messageId });
          textOpen = false;
        };
        const call = async (name: string, args: Record<string, unknown>, result?: unknown) => {
          // An action tool runs in the browser: the browser must have offered it, as the real agent needs it.
          if (result === undefined && !input.tools.some((t) => t.name === name))
            throw new Error(`the browser did not offer the tool ${name}`);
          endText();
          const toolCallId = `toolu_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
          emit({ type: EventType.TOOL_CALL_START, toolCallId, toolCallName: name, parentMessageId: messageId });
          emit({ type: EventType.TOOL_CALL_ARGS, toolCallId, delta: JSON.stringify(args) });
          emit({ type: EventType.TOOL_CALL_END, toolCallId });
          const current = turn();
          current.toolCalls = [
            ...(current.toolCalls ?? []),
            { id: toolCallId, type: "function", function: { name, arguments: JSON.stringify(args) } },
          ];
          if (result === undefined) {
            pending.push(toolCallId);
            return;
          }
          await sleep(400);
          const content = typeof result === "string" ? result : JSON.stringify(result);
          emit({
            type: EventType.TOOL_CALL_RESULT,
            messageId: `${toolCallId}-result`,
            toolCallId,
            content,
            role: "tool",
          });
          runMessages.push({ id: `${toolCallId}-result`, role: "tool", toolCallId, content });
          messageId = turnId();
        };
        const read = (tool: ReadToolName, args: Record<string, unknown>, result: unknown) =>
          call(`${READ_TOOL_PREFIX}${tool}`, args, result);
        const act = (tool: ActionToolName, args: ActionToolArgs) => call(tool, { ...args });
        /** The run in `states` the operator named ("#12"), else the newest one. */
        const newest = async (states: Array<string>) => {
          const runs = (await views.runs()).filter((r) => states.includes(r.state));
          const named = /#(\d+)/.exec(text(input.messages.findLast((m) => m.role === "user")))?.[1];
          return runs.find((r) => String(r.issue.number) === named) ?? runs[0];
        };
        const page = (id: string) => `/runs/${id}`;
        /** The run an action is for, read first as the real model does; null when no run is in `states`. */
        const target = async (states: Array<string>): Promise<RunSummary | null> => {
          const run = await newest(states);
          if (!run) return null;
          await read("get_run", { issue: run.issue.number }, { ...run, page: page(run.id) });
          return run;
        };

        const script = async () => {
          views = (await scopes(input.threadId))?.views ?? allViews;
          // A run that resumes ends on a tool result. The reply's turns may alternate calls and results
          // (the browser sends a joined reply back turn by turn): report every action call's since the operator's message.
          const lastAsked = input.messages.findLastIndex((m) => m.role === "user");
          const results =
            input.messages.at(-1)?.role === "tool"
              ? input.messages.slice(lastAsked + 1).filter((m) => m.role === "tool")
              : [];
          if (results.length > 0) {
            if (
              text([...input.messages].reverse().find((m) => m.role === "user"))
                .toLowerCase()
                .includes("resume fails")
            )
              throw new Error(RESUME_FAILS);
            const calls = input.messages.flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []) : []));
            for (const r of results) {
              const tool = calls.find((c) => c.id === r.toolCallId)?.function.name;
              // The read tools' results came with the reply; only the action calls' are new.
              if (tool && Object.hasOwn(ACTION_TOOLS, tool))
                await say(`${report(tool as ActionToolName, text(r))}\n\n`);
            }
            return;
          }
          const asked = text([...input.messages].reverse().find((m) => m.role === "user"));
          const ask = asked.toLowerCase();
          if (ask.includes("markdown")) return say(MARKDOWN, 15);
          if (ask.includes("long") || ask.includes("stop")) {
            for (let i = 1; i <= 200 && !stop.signal.aborted; i++)
              await say(`Line ${i} of a long answer about the factory's runs, streamed slowly.\n\n`, 40);
            return;
          }
          if (ask.includes("needs me")) {
            const runs = listRuns(await views.runs(), true);
            await read("list_runs", { needs_me: true }, { runs });
            if (runs.length === 0) return say("Nothing waits for you right now.");
            await say(`${runs.length === 1 ? "One run needs" : `${runs.length} runs need`} you:\n\n`);
            for (const r of runs)
              await say(
                `- [#${r.issue.number} ${r.issue.title}](${r.page}) waits in ${r.state}: ${(r.needs ?? []).join(" or ")} it.\n`,
              );
            return;
          }
          if (ask.includes("why")) {
            const run = await newest(["ESCALATED"]);
            if (!run) return say("No run is escalated.");
            const detail = await views.run(run.id);
            await read(
              "why_escalated",
              { issue: run.issue.number },
              {
                run: { ...run, page: page(run.id) },
                end: detail?.end ?? null,
                history: [],
                problems: [{ state: "VERIFY", result: "rejected" }],
              },
            );
            return say(
              `[#${run.issue.number} ${run.issue.title}](${page(run.id)}) escalated in **VERIFY**: the reviewer rejected the change twice.\n\n` +
                `- ${detail?.end?.reason ?? "The fix attempts ran out."}\n- The last verdict said the new test does not cover the empty input.\n\nRetry it with a note for the agents if the fix is clear.`,
            );
          }
          const note = "The reviewer wants a test for the empty input.";
          const wanted: Array<[ActionToolName, Array<string>, Omit<ActionToolArgs, "run_id">]> = [];
          if (ask.includes("approve")) wanted.push(["approve_run", ["AWAIT_PLAN_APPROVAL"], {}]);
          if (ask.includes("answer"))
            wanted.push([
              "answer_run",
              ["NEEDS_INFO"],
              { answer: asked.split(/answer:/i)[1]?.trim() || "Use the v2 endpoint; the v1 one is deprecated." },
            ]);
          if (ask.includes("retry")) wanted.push(["retry_run", ["ESCALATED", "REJECTED"], { note }]);
          if (wanted.length > 0) {
            await say(`I'll ask you first.`);
            for (const [tool, states, args] of wanted) {
              const run = await target(states);
              if (!run) await say(`No run is in ${states.join(" or ")}.`);
              else await act(tool, { run_id: run.id, ...args });
            }
            return;
          }
          return say(
            "I am the E2E suite's stand-in for the chat model. Ask me what needs you, or to approve, answer or retry a run.",
          );
        };

        emit({ type: EventType.RUN_STARTED, threadId: input.threadId, runId: input.runId });
        script()
          .then(() => {
            endText();
            // As the real adapter ends a run: a snapshot of the thread, under each turn's own message id.
            if (runMessages.length > 0)
              emit({ type: EventType.MESSAGES_SNAPSHOT, messages: [...input.messages, ...runMessages] });
            // As the real adapter ends a run paused on a frontend tool: a success that names the calls it waits on.
            emit({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
              ...(pending.length ? { outcome: { type: "success", pendingToolCallIds: pending } } : {}),
            });
            out.complete();
          })
          .catch((error: unknown) => {
            emit({ type: EventType.RUN_ERROR, message: error instanceof Error ? error.message : String(error) });
            out.complete();
          })
          .finally(() => {
            if (running.get(input.threadId) === stop) running.delete(input.threadId);
          });
        return () => stop.abort();
      });
    }
  }
  return new FakeChatAgent({ agentId, description: "The E2E suite's scripted chat agent." });
}
