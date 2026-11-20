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
 *   anything else       a short reply
 * After an action tool's result it reports the result's `message`.
 */
import { AbstractAgent, EventType, type BaseEvent, type Message, type RunAgentInput } from "@ag-ui/client";
import { randomUUID } from "node:crypto";
import { Observable } from "rxjs";

import type { RunViews } from "../../src/run-views.js";

/** How the real read tools are named in a tool call (chat.ts READ_TOOLS). */
const READ = (tool: string) => `mcp__factory__${tool}`;
/** What the operator does for a run in each waiting state (chat.ts NEEDS). */
const NEEDS: Record<string, string> = { NEEDS_INFO: "answer", AWAIT_PLAN_APPROVAL: "approve", ESCALATED: "retry" };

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

const text = (m: Message | undefined) => (typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.map((c) => ("text" in c ? c.text : "")).join("") : "");

/** Text in chunks of a few words, as a model streams it. */
const chunks = (s: string) => s.match(/\S+\s*|\s+/g) ?? [];

/** The running reply of each thread, so a Stop (on another clone of the agent) can end it. */
const running = new Map<string, AbortController>();

export function fakeChatAgent(views: RunViews, agentId: string): AbstractAgent {
  class FakeChatAgent extends AbstractAgent {
    override abortRun(): void {
      running.get(this.threadId)?.abort();
    }

    override run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable<BaseEvent>((out) => {
        const stop = new AbortController();
        running.set(input.threadId, stop);
        const emit = (event: Record<string, unknown>) => {
          if (!stop.signal.aborted) out.next(event as unknown as BaseEvent);
        };
        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const messageId = randomUUID();
        let textOpen = false;
        /** Action tool calls the run ends waiting on: the browser answers them (chat.ts, frontend tools). */
        const pending: string[] = [];

        const say = async (s: string, ms = 25) => {
          if (!textOpen) emit({ type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" });
          textOpen = true;
          for (const c of chunks(s)) {
            if (stop.signal.aborted) return;
            emit({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: c });
            await sleep(ms);
          }
        };
        const endText = () => {
          if (textOpen) emit({ type: EventType.TEXT_MESSAGE_END, messageId });
          textOpen = false;
        };
        const call = async (name: string, args: Record<string, unknown>, result?: unknown) => {
          endText();
          const toolCallId = `toolu_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
          emit({ type: EventType.TOOL_CALL_START, toolCallId, toolCallName: name, parentMessageId: messageId });
          emit({ type: EventType.TOOL_CALL_ARGS, toolCallId, delta: JSON.stringify(args) });
          emit({ type: EventType.TOOL_CALL_END, toolCallId });
          if (result === undefined) {
            pending.push(toolCallId);
            return;
          }
          await sleep(400);
          emit({ type: EventType.TOOL_CALL_RESULT, messageId: `${toolCallId}-result`, toolCallId, content: typeof result === "string" ? result : JSON.stringify(result), role: "tool" });
        };
        const newest = async (states: string[]) => (await views.runs()).find((r) => states.includes(r.state));
        const page = (id: string) => `/runs/${id}`;

        const script = async () => {
          const last = input.messages.at(-1);
          if (last?.role === "tool") {
            let outcome: { status?: string; message?: string } = {};
            try {
              outcome = JSON.parse(text(last));
            } catch {
              // a result that is not ours: report it as it is
            }
            await say(outcome.status === "declined" ? "Understood: I left the run as it is." : (outcome.message ?? text(last)));
            return;
          }
          const asked = text([...input.messages].reverse().find((m) => m.role === "user"));
          const ask = asked.toLowerCase();
          if (ask.includes("markdown")) return say(MARKDOWN, 15);
          if (ask.includes("long") || ask.includes("stop")) {
            for (let i = 1; i <= 200 && !stop.signal.aborted; i++) await say(`Line ${i} of a long answer about the factory's runs, streamed slowly.\n\n`, 40);
            return;
          }
          if (ask.includes("needs me")) {
            const runs = (await views.runs()).filter((r) => NEEDS[r.state]).map((r) => ({ ...r, page: page(r.id), needs: NEEDS[r.state] }));
            await call(READ("list_runs"), { needs_me: true }, { runs });
            if (runs.length === 0) return say("Nothing waits for you right now.");
            await say(`${runs.length === 1 ? "One run needs" : `${runs.length} runs need`} you:\n\n`);
            for (const r of runs) await say(`- [#${r.issue.number} ${r.issue.title}](${r.page}) waits in ${r.state}: ${r.needs} it.\n`);
            return;
          }
          if (ask.includes("why")) {
            const run = await newest(["ESCALATED"]);
            if (!run) return say("No run is escalated.");
            const detail = await views.run(run.id);
            await call(READ("why_escalated"), { issue: run.issue.number }, { run: { ...run, page: page(run.id) }, end: detail?.end ?? null, history: [], problems: [{ state: "VERIFY", result: "rejected" }] });
            return say(
              `[#${run.issue.number} ${run.issue.title}](${page(run.id)}) escalated in **VERIFY**: the reviewer rejected the change twice.\n\n` +
                `- ${detail?.end?.reason ?? "The fix attempts ran out."}\n- The last verdict said the new test does not cover the empty input.\n\nRetry it with a note for the agents if the fix is clear.`,
            );
          }
          const act = async (tool: string, states: string[], args: (id: string) => Record<string, unknown>) => {
            const run = await newest(states);
            if (!run) return say(`No run is in ${states.join(" or ")}.`);
            await say(`I'll ask you first.`);
            await call(READ("get_run"), { issue: run.issue.number }, { ...run, page: page(run.id) });
            await call(tool, { run_id: run.id, ...args(run.id) });
          };
          if (ask.includes("approve")) return act("approve_run", ["AWAIT_PLAN_APPROVAL"], () => ({}));
          if (ask.includes("answer")) {
            const answer = asked.split(/answer:/i)[1]?.trim() || "Use the v2 endpoint; the v1 one is deprecated.";
            return act("answer_run", ["NEEDS_INFO"], () => ({ answer }));
          }
          if (ask.includes("retry")) return act("retry_run", ["ESCALATED", "REJECTED"], () => ({ note: "The reviewer wants a test for the empty input." }));
          return say("I am the E2E suite's stand-in for the chat model. Ask me what needs you, or to approve, answer or retry a run.");
        };

        emit({ type: EventType.RUN_STARTED, threadId: input.threadId, runId: input.runId });
        script()
          .then(() => {
            endText();
            // As the real adapter ends a run paused on a frontend tool: a success that names the calls it waits on.
            emit({ type: EventType.RUN_FINISHED, threadId: input.threadId, runId: input.runId, ...(pending.length ? { outcome: { type: "success", pendingToolCallIds: pending } } : {}) });
            out.complete();
          })
          .catch((e: unknown) => {
            emit({ type: EventType.RUN_ERROR, message: e instanceof Error ? e.message : String(e) });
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
