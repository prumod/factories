# Agent-to-UI protocols and generative-UI frameworks for agentic frontends

Status date: 2026-11-17. Scope: the candidates named in the assignment, plus MCP Apps, A2UI, A2A, OpenAI Apps SDK, OpenAI ChatKit, Vercel AI SDK, json-render, OpenUI/Thesys, LangGraph and the Claude Agent SDK.

Method and limits:
- Primary pages were fetched for AG-UI, its repo, A2UI, MCP Apps (ext-apps), OpenAI ChatKit, json-render, OpenUI, the Claude Agent SDK streaming and permissions docs.
- WebFetch returns a model-written summary of each page. Figures marked "page" come from those summaries. Check them on the page before a decision.
- Star counts are rounded GitHub numbers read on 2026-11-17.
- Facts marked "search snippet" come from search results and were not fetched.
- Tool-call budget was exceeded (about 21 calls) to cover the candidate list.

## Key question 1: Is a standard event protocol worth using between the factory backend and the dashboard, or is plain SSE of our own run events enough?

### Takeaway
Use plain SSE with our own typed event schema. Store run events as an append-only table in Postgres. Borrow AG-UI event names where they help. No standard covers the factory's domain events (stage changes, human gates, verdicts, PR opened). A standard adds a client library and vocabulary, not a better transport.

### Cited Findings
- AG-UI's events page lists about 31 current event types, plus one draft type (`MetaEvent`), in these groups: lifecycle, text message, tool call, state, activity, reasoning, subagent, special (`Raw`, `Custom`). Names are PascalCase, for example `RunStarted`, `TextMessageContent`, `ToolCallStart`, `StateDelta` (JSON Patch). — [AG-UI events (page)](https://docs.ag-ui.com/concepts/events)
- The older "17 core event types" count and SCREAMING_SNAKE names (`TEXT_MESSAGE_START`) still appear in search results. Treat them as older material. — [CopilotKit blog (search snippet)](https://www.copilotkit.ai/blog/master-the-17-ag-ui-event-types-for-building-agents-the-right-way)
- AG-UI interrupts: a run ends with `RunFinished` and outcome `interrupt`. The client resumes by starting a new run whose `RunAgentInput` carries a `resume` array. A subagent can end as `suspended` with `interruptIds`. — [AG-UI events (page)](https://docs.ag-ui.com/concepts/events)
- The AG-UI events page states no spec version or transport. It says deprecated thinking events will be removed in 1.0.0. — [AG-UI events (page)](https://docs.ag-ui.com/concepts/events)
- AG-UI and the Vercel UI message stream both run over SSE. The AG-UI events page names no transport. The SSE claim for AG-UI comes from a search snippet of CopilotKit's docs. — [CopilotKit AG-UI events docs (search snippet)](https://docs.copilotkit.ai/ag-ui/concepts/events); [Vercel stream protocol (search snippet)](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol)
- Claude Agent SDK: with `includePartialMessages` set to `true` (TypeScript) or `include_partial_messages` (Python), the SDK yields `stream_event` messages that wrap raw Claude API events. It yields one `AssistantMessage` per completed content block. Both messages in a turn share a message ID. A `ResultMessage` ends the turn. — [Stream responses (page)](https://code.claude.com/docs/en/agent-sdk/streaming-output)
- Claude Agent SDK: stream events are emitted for the main session only. Token-level deltas from subagents are not forwarded. Complete messages carry `parent_tool_use_id` for subagent attribution. — [Stream responses (page)](https://code.claude.com/docs/en/agent-sdk/streaming-output)
- Claude Agent SDK: a stream can be cut mid-message. `content_block_stop` or `message_delta` can be missing. The docs name a minimum Claude Code version (v2.1.290) that fixed a stuck-in-progress case. The SDK message shapes change with versions. — [Stream responses (page)](https://code.claude.com/docs/en/agent-sdk/streaming-output)
- LangGraph: an interrupt persists the pending pause in a checkpointer. The caller resumes with `Command(resume=...)`. The docs say the in-memory checkpointer is for testing only. — [LangGraph interrupts (search snippet)](https://docs.langchain.com/oss/javascript/langgraph/interrupts); [LangChain HITL frontend (search snippet)](https://docs.langchain.com/oss/javascript/langchain/frontend/human-in-the-loop)

### Inferences
- The factory's run events are mostly domain events: stage transitions (TRIAGE, PLAN, IMPLEMENT, VERIFY, PR), gate opened and resolved, verifier verdicts, sandbox logs, PR opened. AG-UI has no types for these. They would go into `Custom` events, so the standard covers only the generic part (run, text, tool, state).
- Gates outlive any connection. A needs-info gate can wait for days. AG-UI models an interrupt as a run outcome that a later request resumes. The server still has to persist the pending interrupt. The factory needs its own `gates` table either way, so the standard saves little here.
- The Agent SDK's `canUseTool` callback runs inside the process that started the query. The docs read here do not say whether a pending approval survives a process restart. Design gates as persisted rows, not as open callbacks.
- Plain SSE with one schema and replay from Postgres gives live and past runs one code path. This is the simplest design that fits the factory.
- Do not stream raw Claude Agent SDK messages to the browser. Put a translation module in the backend, so SDK message changes stop at that module. This is a new module, not a compatibility layer.

### Gaps
- Did not fetch the AG-UI Interrupts page or the `@ag-ui/client` package docs. Resume details come from the events page only.
- Did not confirm whether the AG-UI Claude Agent SDK integration is maintained by CopilotKit or the community, or which SDK versions it supports.
- Did not fetch the Agent SDK user-input page, so the exact `canUseTool` signature is not verified here. Its link is in the [permissions page](https://code.claude.com/docs/en/agent-sdk/permissions).
- Did not establish whether an approval can survive a process restart in the Agent SDK.

## Key question 2: Which candidates add real value for one owner and one factory, and which overengineer?

### Takeaway
Adopt no external wire protocol now. Build a small typed event schema on SSE. Consider a chat library only for the New Chat pane, if building chat state by hand costs too much. Skip the generative-UI renderers (A2UI, json-render, OpenUI/C1) because the factory's screens are fixed. Skip OpenAI ChatKit because it is tied to OpenAI-hosted sessions. MCP Apps is the one standard with real multi-host adoption. Revisit it only if the owner wants gates approved inside Claude or ChatGPT.

### Summary

| Candidate | Licence | Stars (page, 2026-11-17) | Status (as found) | Claude / Agent SDK | Human gates | Fit for run pipeline | Verdict |
|---|---|---|---|---|---|---|---|
| AG-UI | MIT | ~19.8k | "AG-UI 1.0 is here"; no release tag shown | Claude Agent SDK and Claude Managed Agents listed | Yes (interrupt outcome, resume) | Partial | Optional for New Chat only |
| MCP Apps | Apache-2.0 | ~3.1k | Spec 2026-01-26 marked stable | Claude is a host | Inside the tool's UI | No (tool-scoped UI) | Later, for approvals inside other hosts |
| A2UI | Apache-2.0 | ~17.5k | v1.0 status unclear | No Claude adapter listed | None in spec | No | Skip |
| A2A | Not checked | Not checked | v1.0.0 (March 2026); 1.0.1 patch (third-party) | n/a | n/a | n/a (agent-to-agent) | Skip for UI |
| OpenAI Apps SDK | MIT examples (directory listing) | n/a | Preview (third-party) | n/a (ChatGPT) | n/a | n/a | Skip |
| OpenAI ChatKit (chatkit-js) | Apache-2.0 | ~2.0k | No release tag shown | Not supported in sources | Not confirmed | Chat only | Reject (OpenAI-hosted sessions) |
| Vercel AI SDK (UI message stream) | Not checked | Not checked | Docs for v5, v6, v7 | Needs translation layer | Tool approval parts in v6 (search snippet) | Chat-oriented | Optional for New Chat pane |
| json-render | Apache-2.0 | ~19.7k | No maturity label | No adapter (any model emits JSON) | Not in spec | No | Skip now |
| OpenUI (Thesys) / C1 | MIT (OpenUI); C1 is hosted | ~15.3k | No release tag shown | Not confirmed | Not confirmed | No | Skip |
| LangGraph | Not checked | Not checked | Current docs (search snippet) | Not needed | Yes (checkpointed interrupts) | Yes, as a runtime | Do not adopt; copy the gate pattern |
| Claude Agent SDK | Not checked | n/a | Current docs | Native | `canUseTool`, permission modes | Source of run events | Use, behind a translation layer |

### Cited Findings

#### AG-UI (CopilotKit)
- Problem solved: one event stream between an agent backend and any frontend. Covers run lifecycle, messages, tool calls, JSON Patch state, activity, subagents. — [AG-UI events (page)](https://docs.ag-ui.com/concepts/events)
- Licence MIT. About 19.8k stars. The repo says "AG-UI 1.0 is here" and shows no release tag or date. — [AG-UI repo (page)](https://github.com/ag-ui-protocol/ag-ui)
- Integrations listed on the repo: Claude Agent SDK and Claude Managed Agents under "More frameworks"; Microsoft Agent Framework, Google ADK, Mastra, Pydantic AI, AWS Strands and others under "Built in"; LangChain as a partner. — [AG-UI repo (page)](https://github.com/ag-ui-protocol/ag-ui)
- The repo says AG-UI was created by CopilotKit and is developed in the open. It names no governance body. — [AG-UI repo (page)](https://github.com/ag-ui-protocol/ag-ui)
- Effort: small for the event types. Medium if you also adopt CopilotKit's React components. Lock-in: low for the protocol; moderate if you depend on CopilotKit's hooks.

#### MCP Apps (SEP-1865, `ui://` resources)
- Problem solved: a tool returns an interactive UI resource. The host renders it in a sandboxed iframe. The iframe talks to the host with MCP JSON-RPC. — [ext-apps repo (page)](https://github.com/modelcontextprotocol/ext-apps); [SEP-1865 (search snippet)](https://modelcontextprotocol.io/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp)
- Spec 2026-01-26 is marked stable. A draft spec is in development. Apps are an optional extension, negotiated by capability. — [ext-apps repo (page)](https://github.com/modelcontextprotocol/ext-apps); the extension ID `io.modelcontextprotocol/ui` and the MIME type `text/html;profile=mcp-app` come from [SEP-1865 (search snippet)](https://modelcontextprotocol.io/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp), not from the spec page.
- Hosts listed: ChatGPT, Claude, VS Code, Goose, Postman, MCPJam, mcp-use Inspector, Alpic Playground. — [ext-apps repo (page)](https://github.com/modelcontextprotocol/ext-apps)
- Licence Apache 2.0. About 3.1k stars. Wire protocol unchanged between 1.x and 2.x SDK releases. — [ext-apps repo (page)](https://github.com/modelcontextprotocol/ext-apps)
- Claude adoption: Anthropic shipped MCP Apps in Claude in January 2026. — [The Register (search snippet)](https://www.theregister.com/2026/01/26/claude_mcp_apps_arrives); [The New Stack (search snippet)](https://thenewstack.io/anthropic-extends-mcp-with-an-app-framework/)
- Fit: MCP Apps is for UI inside someone else's host. It does not stream a run to your own dashboard. Possible future use: a factory MCP server whose tool returns a gate card the owner approves inside Claude.
- Effort: medium to build a server with one UI resource. Lock-in: low (open extension, several hosts).

#### Google A2UI
- Problem solved: an agent emits a declarative JSON component tree. The client maps it to native components from a catalog it trusts. No code is sent. — [A2UI repo (page)](https://github.com/google/A2UI)
- Licence Apache-2.0. About 17.5k stars. The page shows no release tag. The page gives the repo name as `a2ui-project/a2ui`, so confirm the canonical location. — [A2UI repo (page)](https://github.com/google/A2UI)
- Renderer packages listed: React, Angular, Lit, Flutter, SwiftUI. Agent integrations listed: Google ADK, A2A, MCP catalog. No LangChain or Claude adapter listed. — [A2UI repo (page)](https://github.com/google/A2UI)
- Status: the repo links a v1.0 spec path and lists v1.1 requirements as in collection. A search snippet calls v1.0 a release candidate and v0.8 legacy. The sources conflict, so treat v1.0 as not yet confirmed stable. — [A2UI repo (page)](https://github.com/google/A2UI); [A2UI overview (search snippet)](https://scour.ing/p/https://github.com/google/A2UI)
- No human approval or interrupt step in the spec or roadmap. — [A2UI repo (page)](https://github.com/google/A2UI)
- Fit: for agent-composed forms (for example, booking forms). Factory screens are fixed. Verdict: overengineering.

#### A2A (Agent2Agent)
- Problem solved: agent-to-agent task exchange. Not a UI protocol. — [Linux Foundation press release (search snippet)](https://www.linuxfoundation.org/press/a2a-protocol-surpasses-150-organizations-lands-in-major-cloud-platforms-and-sees-enterprise-production-use-in-first-year)
- Governance: Linux Foundation. The LF says A2A has more than 150 organizations and treats 1.0 as its first stable specification. — [Linux Foundation press release (search snippet)](https://www.linuxfoundation.org/press/a2a-protocol-surpasses-150-organizations-lands-in-major-cloud-platforms-and-sees-enterprise-production-use-in-first-year)
- Versions: 1.0.0 on 2026-03-12; a 1.0.1 patch in May 2026 (third-party table). Sources disagree on which foundation hosts it. — [ppc.land (search snippet)](https://ppc.land/agent2agent-protocol-a2a/)
- Verdict: skip for the dashboard. Relevant only if the factory exposes its agents to remote agent peers.

#### OpenAI Apps SDK
- OpenAI's help article says the Apps SDK runs on MCP and is open source. — [OpenAI help (search snippet)](https://help-lb.openai.com/en/articles/12515353-build-with-the-apps-sdk)
- Examples repo licence: MIT, per a directory listing. Not checked on GitHub. — [openai-apps-sdk-examples](https://github.com/openai/openai-apps-sdk-examples)
- Conflict: one source says it rides on MCP Apps. Another calls it a thin wrapper that adds `_meta` fields outside the standard. — [mcp.directory (search snippet)](https://mcp.directory/blog/mcp-apps-standard-vs-openai-apps-sdk-2026); [Composio (search snippet)](https://composio.dev/blog/openai-apps-sdk)
- Verdict: a distribution channel for ChatGPT. Not a fit for this dashboard.

#### OpenAI ChatKit (chatkit-js)
- Licence Apache-2.0. About 2.0k stars. No release tag shown. — [chatkit-js repo (page)](https://github.com/openai/chatkit-js)
- The quickstart installs `@openai/chatkit-react`, loads `chatkit.js` from a CDN, and creates sessions server-side with `openai.chatkit.sessions.create` using an OpenAI API key. This ties the flow to OpenAI-hosted sessions. — [chatkit-js repo (page)](https://github.com/openai/chatkit-js)
- Not confirmed: whether widget components work with a custom backend, and whether the widget docs live in this repo. — [ChatKit guide (search snippet)](https://developers.openai.com/api/docs/guides/chatkit)
- Verdict: reject for a Claude-based factory. Lock-in to OpenAI is high.

#### Vercel AI SDK (UI message stream)
- Purpose: typed streaming from a server to React hooks such as `useChat` and `useCompletion`. Docs exist for v5, v6 and v7, and the format has changed across versions. — [Stream protocol (search snippet)](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol)
- Custom (non-SDK) backends must send header `x-vercel-ai-ui-message-stream: v1`. — [Stream protocol (search snippet)](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol)
- Tool approval streaming is enabled by setting the protocol version to 6. — [Pydantic AI Vercel AI adapter (search snippet)](https://pydantic.dev/docs/ai/integrations/ui/vercel-ai/)
- Not checked: licence, stars, and the exact stream part list (search snippets only).
- Fit: chat-oriented. The Runs and Inbox screens would need custom data parts.
- Verdict: optional for the New Chat pane, if prebuilt chat state saves real work. Lock-in: moderate (message format and version churn).

#### json-render (Vercel Labs)
- Problem solved: a model outputs a JSON spec limited to a component catalog. A renderer turns it into UI. Partial specs can stream. — [json-render repo (page)](https://github.com/vercel-labs/json-render)
- Licence Apache-2.0. About 19.7k stars. Labelled "Vercel Labs Product". No maturity label and no release tag on the page. — [json-render repo (page)](https://github.com/vercel-labs/json-render)
- Renderers: react, vue, svelte, solid, shadcn (36 components), react-native, ink, next, tanstack-start, react-three-fiber, remotion, react-pdf, react-email, chat, image. — [json-render repo (page)](https://github.com/vercel-labs/json-render)
- Fit: useful if the New Chat should compose layouts from a catalog. Factory screens are fixed, so typed React components do the same job. Verdict: skip now; the most credible option if composition is needed later.

#### OpenUI (Thesys) / Crayon / C1
- OpenUI is MIT. About 15.3k stars. `@openuidev/react-lang` renders streamed OpenUI Lang. `@openuidev/react-ui` provides prebuilt layouts. Runtimes exist for React, Vue, Svelte and Angular. — [OpenUI repo (page)](https://github.com/thesysdev/openui)
- The repo page does not say whether a Thesys or C1 API is required. Its only Thesys-linked package is hosted observability. — [OpenUI repo (page)](https://github.com/thesysdev/openui)
- Crayon: Thesys docs describe it as MIT-licensed (search snippet). Fetching `thesysdev/crayon` returned the OpenUI page, which suggests Crayon has moved into OpenUI. This is an inference. — [Crayon repo URL](https://github.com/thesysdev/crayon); [search snippet](https://www.thesys.dev/llms.txt)
- C1 is a hosted, commercial API. A third-party blog says so; the Thesys docs were not fetched. — [third-party blog (search snippet)](https://1-1uh.pages.dev/blog/thesys-ai/)
- Fit: built for chat-style responses, not for run pipelines. Output language (OpenUI Lang) is Thesys's format. Verdict: overengineering. Lock-in: high for C1; moderate for OpenUI's output language.

#### LangGraph (LangChain)
- Problem solved: a stateful graph runtime with checkpoints and interrupts. Not a UI protocol. — [LangGraph interrupts (search snippet)](https://docs.langchain.com/oss/javascript/langgraph/interrupts)
- Frontend: a `useStream` hook exposes the pending interrupt at `stream.interrupt` and clears it as the run resumes. — [LangChain HITL frontend (search snippet)](https://docs.langchain.com/oss/javascript/langchain/frontend/human-in-the-loop)
- Licence and stars not checked.
- Verdict: do not adopt. The factory runs the Claude Agent SDK, not LangGraph. Copy the pattern: persist the pending interrupt with its payload, then resume by ID.

#### Claude Agent SDK (the source of run events)
- Streaming: see Key question 1.
- Approval flow, in order: hooks, deny rules, ask rules, permission mode, allow rules, then `canUseTool`. Auto-approved calls never reach `canUseTool`. — [Permissions (page)](https://code.claude.com/docs/en/agent-sdk/permissions)
- `AskUserQuestion` and some MCP tools always reach `canUseTool`, even when an allow rule matches. In `dontAsk` mode, each prompt becomes a denial. — [Permissions (page)](https://code.claude.com/docs/en/agent-sdk/permissions)
- `PreToolUse` hooks run for auto-approved calls too. Use them to audit. — [Permissions (page)](https://code.claude.com/docs/en/agent-sdk/permissions)
- Headless note: in `default` mode the SDK denies calls that need approval unless an allow rule, hook or `canUseTool` decides them. For headless factory steps, use an explicit allow list with `dontAsk`, and put gates in the workflow rather than in `canUseTool`. — [Permissions (page)](https://code.claude.com/docs/en/agent-sdk/permissions)
- Official Anthropic UI components for agent frontends: none found in 2026 searches. The closest official item is MCP Apps in Claude. — [The New Stack (search snippet)](https://thenewstack.io/anthropic-extends-mcp-with-an-app-framework/)
- Verdict: use as the source of run events. Hide it behind a translation module.

### Inferences
Recommended design, for the owner to decide:

1. Transport. One SSE endpoint per run, with `after=<seq>` replay. A `run_events` table in Postgres (`run_id`, `seq`, `type`, `payload` as JSONB, `created_at`) is the source of truth. Live and past runs use the same endpoint.
2. Vocabulary. About 12 types in one TypeScript union, shared by the core and the dashboard: `run.started`, `run.finished`, `run.failed`, `step.started`, `step.finished` (stage names), `agent.text.delta`, `agent.text.done`, `tool.started`, `tool.finished`, `gate.opened`, `gate.resolved`, `state.patch` (JSON Patch, like AG-UI `StateDelta`), `pr.opened`, `verdict.recorded`, `log.line`. Use AG-UI names only where they fit. Do not build an AG-UI adapter.
3. Gates. A `gates` table with kind, payload, status, decision and timestamps. The Inbox reads it. A decision endpoint writes the decision and wakes the waiting step. This survives restarts.
4. New Chat. Same SSE schema, with the team's own React components. Add the Vercel AI SDK hooks or the AG-UI client only if hand-built chat state becomes the cost.
5. Claude Agent SDK. One translation module turns SDK messages into the factory events above. Use `includePartialMessages` for live text. Each `AssistantMessage` carries one content block. Group blocks by message ID when rebuilding a full turn.
6. Skip for now: MCP Apps (revisit for approvals inside Claude), A2UI, A2A, OpenAI ChatKit, json-render, OpenUI/C1.
7. Rough effort (estimate, not measured): the schema, SSE endpoint, Postgres table and gates table are a small build for one developer. Adopting AG-UI or the AI SDK for New Chat adds a medium integration.

Lock-in, by option: own schema, none. AG-UI names, low. AI SDK hooks, moderate. MCP Apps, low. ChatKit, high (OpenAI sessions). OpenUI/C1, high (output language and hosted API).

### Gaps
- Latest release tags and dates are not shown for AG-UI, A2UI, ext-apps, ChatKit, json-render or OpenUI. Their Releases sections were empty on the pages fetched. Versions are unverified.
- Stars not checked for A2A, Vercel AI SDK, LangGraph or the Claude Agent SDK.
- Licences not checked for A2A, Vercel AI SDK, LangGraph or the Claude Agent SDK. The OpenAI Apps SDK examples licence comes from a directory listing only.
- Did not confirm which SDK versions the AG-UI Claude Agent SDK integration supports.
- Did not confirm whether ChatKit widgets work with a custom backend.
- Did not confirm whether a pending Agent SDK approval survives a process restart.
- Conflicts left open: AG-UI naming (PascalCase on the docs versus SCREAMING_SNAKE in search results); AG-UI type count (17 in older material, about 31 now); A2UI spec status and launch date; A2A foundation placement; whether the OpenAI Apps SDK builds on MCP Apps.
- Not verified on the official pages: the Vercel stream header and its part list; MCP Apps MIME type and extension ID (from SEP search snippet).
- No further research done on: Microsoft Agent Framework, Google ADK UI paths, Mastra UI, Pydantic AI UI, CopilotKit React components. These are candidates for a follow-up if New Chat needs a prebuilt chat library.
