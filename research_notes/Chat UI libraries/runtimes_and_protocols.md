# Chat runtimes and protocols for the factory New Chat

Research date: 2026-11-19

**Scope.** A New Chat screen in the factory dashboard (prumod/factory#48). The chat is backed by Claude, answers questions about factory runs, and calls tools. Each action tool (answer, approve, retry) needs inline user confirmation. This note covers client state, streaming, server side, Postgres persistence, licence, and what Claude credentials a chat route may use.

**Method.** Primary sources only: official docs, repo files, npm registry metadata, and GitHub API metadata, all read on 2026-11-19. Where a page URL is inferred from the path of a fetched file, the text says so.

**Tags.**
- **(unverified)**: no primary source read for this claim, or only a sketch or a grep hit.
- **(search)**: carried over from an earlier note. Not re-checked here.

---

## Takeaway

1. **Two libraries give native tool approval that works with a stateless server.** Vercel AI SDK v7 uses `ToolLoopAgent.toolApproval` and `useChat.addToolApprovalResponse`. TanStack AI uses `needsApproval`, `interrupts`, and `resolveInterrupt`. Both are read from primary docs.
2. **Neither stores anything for us.** Both need a Postgres store that we write. TanStack ships a persistence middleware but no Postgres adapter.
3. **Auth matters more than the library.** Any route that calls the Messages API needs an API key or an OAuth token. Anthropic's legal page names API keys as the developer path. The repo rule (`CODING_STANDARDS.md`, line 13) allows only `CLAUDE_CODE_OAUTH_TOKEN`. That conflict is the owner's decision.
4. **Under the current repo rule, only one route fits: the Claude Agent SDK.** It runs the Claude Code binary with the OAuth token. Its approval resume across HTTP requests is unverified and needs a spike.
5. **Two earlier notes need fixes.** AI SDK v7 does have tool approval, so the older "v6, search snippet" claim is out of date. The `authToken` setting does not enable OAuth beta headers.

**Ranking in one line:** if the owner keeps the OAuth-only rule, use the Claude Agent SDK behind a Hono route with our own SSE events and Postgres tables. If the owner allows a Console API key for the chat, use Vercel AI SDK v7 with `useChat`, and optionally assistant-ui for the UI. The full ranking is at the end.

---

## Comparison matrix

Versions and licences come from the npm registry (`https://registry.npmjs.org/<package>/latest`). Stars, last push, and GitHub licence come from the GitHub API. All were read 2026-11-19.

| Option | Package (version, licence) | Repo (stars, last push, GitHub licence) | Hono route fit | Transport | Tool approval | Postgres persistence | Lock-in | Claude auth path |
|---|---|---|---|---|---|---|---|---|
| Claude Agent SDK, direct | `@anthropic-ai/claude-agent-sdk` 0.3.328 (npm: "SEE LICENSE IN README.md") | anthropics/claude-agent-sdk-typescript, 1,892 stars, pushed 2026-11-19, GitHub licence null | Yes: `query()` inside a route | We write it (SSE) | Partial: `canUseTool` (can stay pending) and `PreToolUse` `defer` hook; resume across requests unverified | We implement `SessionStore` (`append`, `load`) | High (runs Claude Code binary) | `CLAUDE_CODE_OAUTH_TOKEN` (repo rule) |
| Vercel AI SDK v7 | `ai` 7.0.177, `@ai-sdk/react` 4.0.181, `@ai-sdk/anthropic` 4.0.106 (npm: Apache-2.0) | vercel/ai, 28,090 stars, pushed 2026-11-19, GitHub licence NOASSERTION (**unverified** why; LICENSE file not read) | Yes: `createUIMessageStreamResponse` | SSE, header `x-vercel-ai-ui-message-stream: v1` | Yes: `toolApproval`, `approval-requested`, optional HMAC `experimental_toolApprovalSecret` | None built in; we store `UIMessage[]` | Medium (UI message stream, `useChat`) | `apiKey` (`x-api-key`) or `authToken` (Bearer) |
| TanStack AI | `@tanstack/ai` 1.7.0, `@tanstack/ai-react` 1.1.0, `@tanstack/ai-anthropic` 1.2.1, `@tanstack/ai-persistence` 1.1.0 (MIT) | TanStack/ai, 3,371 stars, pushed 2026-11-19, MIT | Yes: `chat()` + `toServerSentEventsResponse` | SSE (`fetchServerSentEvents`) | Yes: `needsApproval`, `interrupts`, `resolveInterrupt` | `withPersistence` middleware; no Postgres adapter shipped (docs: build one) | Medium | `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN`, or `ANTHROPIC_API_KEY` |
| AG-UI | `@ag-ui/client` 1.0.5 (MIT) | ag-ui-protocol/ag-ui, 20,604 stars, pushed 2026-11-19, MIT | Yes, but TS server not read (quickstart is Python) | SSE event stream | Protocol level: `RunFinished` with `outcome: interrupt`, then `resume` on the next run | No | Low (open protocol) | Not part of the protocol |
| assistant-ui | `@assistant-ui/react` 0.15.37, `@assistant-ui/react-ai-sdk` 1.4.24 (MIT) | assistant-ui/assistant-ui, 13,339 stars, pushed 2026-11-19, MIT | No server of its own; rides an adapter | Via adapter (AI SDK, data stream, or custom) | Runtime hook `onRespondToToolApproval` | Thread history adapter (`append`, `update`) | Low to medium (UI layer) | Via adapter |
| Anthropic TS SDK + own SSE | `@anthropic-ai/sdk` 1.11.0 (Apache-2.0, README) | anthropics/anthropic-sdk-typescript, 2,182 stars, pushed 2026-11-19, Apache-2.0 | Yes | We write it | We write it | We write it | Low | `apiKey` (`ANTHROPIC_API_KEY` by default) |
| Mastra | `@mastra/core` 1.85.0 (Apache-2.0 outside `ee/`) | mastra-ai/mastra, 29,658 stars, pushed 2026-11-19, GitHub NOASSERTION (explained by the `ee/` carve-out) | Yes: `@mastra/hono` | SSE via `chatRoute()` | Yes: `requireToolApproval`, `approveToolCall`, `declineToolCall` | Yes: `PostgresStore` (`@mastra/pg`) | High (framework) | Model provider config |
| LangGraph JS | `@langchain/react` 1.3.0, `@langchain/langgraph-sdk` 1.17.0, `@langchain/langgraph-api` 1.8.0 (MIT) | langchain-ai/langgraphjs, 3,421 stars, pushed 2026-11-19, MIT | No: separate LangGraph server | LangGraph server protocol | Yes: `stream.interrupt`, `stream.respond` | Postgres checkpointer (**unverified**: named in docs, not fetched) | High | Model provider config |
| Hono (for reference) | `hono` 4.13.19, `@hono/node-server` 2.1.9 (MIT) | honojs/hono, 32,996 stars, pushed 2026-11-19, MIT | This is the server | `streamSSE`, `stream` | n/a | n/a | Low | n/a |

Sources for the table: [npm registry](https://registry.npmjs.org/), [GitHub API](https://api.github.com/repos/vercel/ai) (replace the repo name for each row). The per-option sections below cite each claim.

---

## Options

### 1. Claude Agent SDK, direct

**What it is.** The SDK runs the Claude Code binary and exposes its loop, tools, hooks, sessions, and streaming as a TypeScript API. The binary must not be modified ([legal and compliance, line 26](https://code.claude.com/docs/en/legal-and-compliance)).

**Approval.**
- `canUseTool(toolName, input, { signal, suggestions })` returns `{ behavior: "allow" | "deny", updatedInput?, message? }`. It can stay pending indefinitely. `dontAsk` mode skips it. Source: [permissions](https://code.claude.com/docs/en/agent-sdk/permissions), read by grep.
- A `PreToolUse` hook can return `permissionDecision: "defer"`. The turn then ends with `stop_reason: "tool_deferred"` and a `deferred_tool_use` payload. The hook docs say defer requires `-p` (print mode) and allows one tool call per turn. Source: [hooks](https://code.claude.com/docs/en/hooks), read by grep.
- The TypeScript reference contains `tool_deferred` and `deferred_tool_use` types. Source: [TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript), read by grep.
- **(unverified)** Whether `defer` works the same way through the SDK, and whether a deferred call can be resumed after a server restart. This is the main risk. Answer it with a spike before committing.

**Streaming.** `includePartialMessages` yields `StreamEvent` messages with `text_delta` events. Source: [streaming output](https://code.claude.com/docs/en/agent-sdk/streaming-output), read.

**Sessions and Postgres.** Transcripts go to `~/.claude/projects/<encoded-cwd>/*.jsonl` by default. A `SessionStore` adapter mirrors them to our backend. It needs `append` and `load`, and has four optional methods. Source: [session storage](https://code.claude.com/docs/en/agent-sdk/session-storage), read. The same page links a Postgres example under [`examples/session-stores`](https://github.com/anthropics/claude-agent-sdk-typescript/tree/main/examples/session-stores) (link seen in the page; example not read).

**Licence.** npm says "SEE LICENSE IN README.md." The README says the SDK is governed by Anthropic's Commercial Terms, including for products offered to customers and end users. Source: [README](https://github.com/anthropics/claude-agent-sdk-typescript#readme), read. GitHub licence is null.

**Server sketch** (Hono; option names from the docs, not run):

```ts
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { query } from '@anthropic-ai/claude-agent-sdk'

const app = new Hono()
app.post('/api/chat', async (c) => {
  const { prompt, sessionId } = await c.req.json()
  const run = query({
    prompt,
    options: {
      resume: sessionId,
      includePartialMessages: true,
      // Waits for the user. The pending promise is lost on restart.
      // The defer hook would end the turn instead (unverified in SDK mode).
      canUseTool: waitForUserDecision,
      // SessionStore option name: unverified.
    },
  })
  return streamSSE(c, async (stream) => {
    for await (const msg of run) await stream.writeSSE({ data: JSON.stringify(msg) })
  })
})
```

**Lock-in.** High. This is Anthropic's runtime, and it runs a Node child process per turn.

---

### 2. Vercel AI SDK v7

**Approval.** `ToolLoopAgent` takes `toolApproval` per tool. A tool set to `'user-approval'` returns a `tool-approval-request` instead of running. The client answers with `addToolApprovalResponse`. Source: [tool approvals](https://ai-sdk.dev/docs/agents/tool-approvals), read in full.
- Policies: `'not-applicable'`, `'approved'`, `'denied'`, `'user-approval'`, or a function of the parsed input.
- `experimental_toolApprovalSecret` cryptographically binds an approval to the tool call. Source: same page. **(unverified)** that it fails closed.

**Client.** `useChat` with `sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses`. Approval requests appear as tool parts with `state: 'approval-requested'`. Source: [tool approvals, "Use with useChat"](https://ai-sdk.dev/docs/agents/tool-approvals), read.

**Stream protocol.** SSE with header `x-vercel-ai-ui-message-stream: v1`. Part types include `tool-approval-request`, `tool-approval-response`, `tool-output-denied`, and `[DONE]`. Source: [stream protocol](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol), read.

**Trust model.** The docs say the server does not persist conversation state between requests. The browser sends full history each time, so we store `UIMessage[]` in Postgres ourselves. Source: [tool approvals](https://ai-sdk.dev/docs/agents/tool-approvals), read.

**Anthropic provider.** `apiKey` is sent as `x-api-key` and defaults to `ANTHROPIC_API_KEY`. `authToken` is sent as `Authorization: Bearer`. A function can supply a token for each request. The docs say this setting "does not enable OAuth beta headers; configure any required headers explicitly." Source: [Anthropic provider](https://ai-sdk.dev/providers/ai-sdk-providers/anthropic), read (lines 98–140).

**Server sketch** (Hono; shape from the [chatbot](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot) docs; approval wiring on `ToolLoopAgent` not run):

```ts
import { Hono } from 'hono'
import { streamText, convertToModelMessages, createUIMessageStreamResponse, toUIMessageStream } from 'ai'
import { anthropic } from '@ai-sdk/anthropic'

const app = new Hono()
app.post('/api/chat', async (c) => {
  const { messages } = await c.req.json() // full history from the browser
  const result = streamText({
    model: anthropic('claude-sonnet-5-5'),
    instructions: 'You answer questions about factory runs.',
    messages: await convertToModelMessages(messages),
    // Action tools need toolApproval on ToolLoopAgent. Wiring to streamText is unverified.
  })
  return createUIMessageStreamResponse({ stream: toUIMessageStream({ stream: result.stream }) })
})
```

**Licence and maintenance.** npm `ai`: Apache-2.0. GitHub reports NOASSERTION; the LICENSE file was not read. Repo pushed 2026-11-19, 28,090 stars.

**Lock-in.** Medium. The UI message stream and `useChat` are AI SDK-specific. The model provider can be swapped.

---

### 3. TanStack AI

**Approval.** `toolDefinition({ needsApproval: true, ... })`. The run pauses before the tool executes. The browser sends the full history and the decision back, and `chat()` rebuilds the paused call. No database is needed for approvals. Sources: [interrupts/tool-approval](https://github.com/TanStack/ai/blob/main/docs/interrupts/tool-approval.md) and [tools/tool-approval](https://github.com/TanStack/ai/blob/main/docs/tools/tool-approval.md), both read; branch `main` per the fetched listing.
- Client: `useChat({ connection: fetchServerSentEvents('/api/chat'), threadId, tools })` returns `interrupts` and `resuming`. Each interrupt has `canResolve` and `resolveInterrupt(true | false)`.
- `resolveInterrupt(false)` is a rejection: the model sees it. `interrupt.cancel()` drops the pause with no answer.
- An optional `approvalSchema` adds data to the decision.

**Persistence.** `withPersistence(persistence)` middleware writes `messages`, `runs`, and `interrupts`, at run start, at interrupt, and at finish. `memoryPersistence()` is in-memory. The docs say "Replace it with your database adapter," and point to a "Build your own adapter" page that shows SQLite (that page not read). Source: [chat persistence](https://github.com/TanStack/ai/blob/main/docs/persistence/chat-persistence.md), read. **(unverified)** that no Postgres adapter exists; the page names none.

**Anthropic adapter.** Credential precedence: `ANTHROPIC_AUTH_TOKEN` (an `sk-ant-oat` token turns on OAuth mode), then `ANTHROPIC_OAUTH_TOKEN`, then `ANTHROPIC_API_KEY`. The `create*` factories never read env. Source: [Anthropic adapter](https://github.com/TanStack/ai/blob/main/docs/adapters/anthropic.md), read. This makes an OAuth token easy to route into the Messages API by accident. See the auth section.

**Server sketch** (Hono; shape from the TanStack docs; not run):

```ts
import { Hono } from 'hono'
import { chat, chatParamsFromRequest, toServerSentEventsResponse } from '@tanstack/ai'
import { anthropicText } from '@tanstack/ai-anthropic'
import { withPersistence } from '@tanstack/ai-persistence'

const app = new Hono()
app.post('/api/chat', async (c) => {
  const params = await chatParamsFromRequest(c.req.raw)
  const stream = chat({
    adapter: anthropicText('claude-sonnet-5-5'),
    messages: params.messages,
    threadId: params.threadId,
    runId: params.runId,
    parentRunId: params.parentRunId,
    ...(params.resume ? { resume: params.resume } : {}),
    tools: factoryTools,
    middleware: [withPersistence(postgresPersistence)], // we write this adapter
  })
  return toServerSentEventsResponse(stream)
})
```

**Licence and maintenance.** MIT. Repo pushed 2026-11-19, 3,371 stars. The package depends on `@ag-ui/core`, so AG-UI event types may come along **(unverified)**.

**Lock-in.** Medium. Fits our TanStack Router and Query dashboard. Younger than the AI SDK.

---

### 4. AG-UI

**Interrupts.** The run ends with `RunFinished` carrying `outcome: { type: "interrupt", interrupts: [...] }`. The client starts a new run with `RunAgentInput.resume: [{ interruptId, status, payload? }]`. Source: [interrupts](https://docs.ag-ui.com/concepts/interrupts) (route inferred from the fetched file `ag_concepts_interrupts.md`; body read).

**Server.** The quickstart server is Python (FastAPI with `EventEncoder` from `ag_ui.encoder`). I did not read a TypeScript server. Source: [quickstart](https://docs.ag-ui.com/quickstart/server) (route inferred). **(unverified)** for a TypeScript server.

**Role.** A protocol, not a runtime. It has no Claude runtime in what I read. Its interrupt-and-resume shape is a good model for our own `gates` table.

**Licence and maintenance.** MIT. 20,604 stars, pushed 2026-11-19.

**Lock-in.** Low.

**Shape only** (not code):

```text
RunFinished { outcome: { type: "interrupt", interrupts: [...] } }   // run ends, waits
RunAgentInput { threadId, resume: [{ interruptId, status, payload? }] }  // user answers, new run
```

---

### 5. assistant-ui

**Runtimes.** `useLocalRuntime`, `useExternalStoreRuntime`, `useChatRuntime` (with `AssistantChatTransport`, from `@assistant-ui/react-ai-sdk`), and `useAssistantTransportRuntime`. Source: [assistant-ui full docs](https://www.assistant-ui.com/llms-full.txt), read by grep (page routes inside not read).

**Approval.** The runtime takes `onRespondToToolApproval`. Without it, responding to an approval throws a capability error. The thread history adapter has an optional `update` method "that lets a runtime persist a run paused for tool approval." Same source.

**Persistence.** Through the thread history adapter (`append`, `update`), which we would implement on Postgres.

**Role.** A UI layer. It adds no server of its own. It can sit on the AI SDK route (option 2) or on our own SSE events through a custom adapter. The mapping to our own events is **(unverified)**.

**Licence and maintenance.** MIT. 13,339 stars, pushed 2026-11-19.

**Lock-in.** Low to medium. The component layer is the lock-in, not the protocol.

**Client shape** (not run; `transport` options per docs):

```tsx
const runtime = useChatRuntime({
  transport: new AssistantChatTransport({ /* endpoint and options per assistant-ui docs */ }),
})
```

---

### 6. Anthropic TypeScript SDK with our own SSE

**What it is.** A typed client for the Messages API. Node 20+, Bun, Deno, and Cloudflare Workers are supported. Browser use is disabled by default to avoid exposing keys (`dangerouslyAllowBrowser`). Source: [README](https://github.com/anthropics/anthropic-sdk-typescript#readme), read. Licence: Apache-2.0 (versions before the change were MIT).

**Approval, history, and events.** All ours. The earlier research plan uses a `run_events` table and a `gates` table, with the Agent SDK translated into our events. Source: [`../Agentic frontend UI libraries/protocols_and_generative_ui.md`](../Agentic%20frontend%20UI%20libraries/protocols_and_generative_ui.md), local, not re-checked here **(search)**.

**Server sketch** (shape from the README; not run):

```ts
import Anthropic from '@anthropic-ai/sdk'
import { Hono } from 'hono'

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
const app = new Hono()
app.post('/api/chat', async (c) => {
  const { messages } = await c.req.json()
  const msg = await client.messages.create({
    model: 'claude-sonnet-5-5',
    max_tokens: 1024,
    messages,
    // tools: factory tools; action tools pause for a gates row before running
  })
  return c.json(msg) // real version streams events and writes run_events
})
```

**Lock-in.** Low. Anthropic only, and nothing else to learn.

---

### 7. Mastra

**Route.** `chatRoute()` inside `new Mastra({ server: { apiRoutes: [...] } })`. Source: [chat route reference](https://mastra.ai/reference/ai-sdk/chat-route.md), read. It keeps the AI SDK v5 default; pass `version: 'v6'` for v6. v7 support is **(unverified)**.

**Approval.** `requireToolApproval: true` (or a function, on `stream()` and `generate()` only; durable and stored agents accept only a boolean). The stream emits a `tool-call-approval` chunk. `approveToolCall({ runId })` and `declineToolCall({ runId, reason? })` continue the run. Snapshots need a storage provider and are deleted when the run ends. Source: [human-in-the-loop](https://mastra.ai/docs/agents/human-in-the-loop.md), read.

**Postgres.** `PostgresStore` from `@mastra/pg`, used with durable agents. Source: [durable agents](https://mastra.ai/docs/harness/durable-agents.md), read.

**Licence.** `@mastra/core` 1.85.0 is Apache-2.0 on npm. The repo LICENSE says content outside directories named `ee/` is Apache-2.0. The `ee/` directories, including `@mastra/core/auth/ee`, `@mastra/core/agent-builder/ee`, and `@mastra/editor/ee`, are under `ee/LICENSE`. Sources: [LICENSE.md](https://raw.githubusercontent.com/mastra-ai/mastra/main/LICENSE.md) (read) and npm. The GitHub NOASSERTION comes from this split. Avoid the `ee/` imports.

**Server sketch** (not run):

```ts
import { Mastra } from '@mastra/core'
import { chatRoute } from '@mastra/ai-sdk'

export const mastra = new Mastra({
  server: { apiRoutes: [chatRoute({ path: '/chat', agent: 'factoryAgent' })] },
})
// Mount in Hono with @mastra/hono (guide not read).
```

**Lock-in.** High. A second agent framework next to Claude Code.

---

### 8. LangGraph JS

**Client.** `useStream` from `@langchain/react` returns `stream.interrupt`. The pending interrupt value is read there, and the answer goes back with `stream.respond(payload, { interruptId })`. Source: [frontend human-in-the-loop](https://docs.langchain.com/oss/javascript/langchain/frontend/human-in-the-loop) (read in the LangChain docs bundle, `lg_index_full.txt`, around line 64017).

**Server.** The doc examples connect to a LangGraph deployment with `apiUrl` and `assistantId`. The server is LangGraph's own agent server, not a Hono route. **(unverified)** whether the chat can run inside our Hono process.

**Postgres.** The docs name `@langchain/langgraph-checkpoint-postgres` as the durable checkpointer (docs bundle, around line 34160). **(unverified)**: the package was not fetched.

**Licence.** MIT for `@langchain/react` 1.3.0, `@langchain/langgraph-sdk` 1.17.0, and `@langchain/langgraph-api` 1.8.0 (npm).

**Client sketch** (from the docs):

```tsx
const stream = useStream({ apiUrl: "https://your-deployment.example", assistantId: "agent" })
const payload = stream.interrupt?.value
// on answer:
await stream.respond({ /* decision */ }, { interruptId: stream.interrupt?.id })
```

**Lock-in.** High. Adopts a second runtime and a separate server.

---

## Auth: what a chat route may use

**Question.** What exactly is allowed for a chat route in a self-hosted, single-operator dashboard?

**Short answer.** Two paths are allowed by the text. The owner's Console API key is clearly allowed. The owner signing into the unmodified Claude Code binary with their own subscription is allowed for that person. Sending a subscription OAuth token straight to the Messages API is not allowed as I read it. Anyone other than the owner using the owner's subscription through the dashboard is not allowed.

**Sources quoted.** Read in full on 2026-11-19.

- [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance):
  - Line 26: "The Claude Code binary must not be modified. Claude Code must be installed and run as published by Anthropic, and customers may not remove, disable, or restrict any authentication method built into it..."
  - Line 27: "Customers may not pay for, resell, or intermediate Claude usage on their end users' behalf."
  - Line 54: "OAuth authentication is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications."
  - Line 55: "Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider. Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow."
  - Line 57: "This does not restrict how customers provision and manage their own API keys ... provided the resulting usage is billed to the key owner ... Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code as described under ..."
- [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview), line 45: "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK. Use the API key authentication methods described in the Quickstart instead."
- [Agent SDK README](https://github.com/anthropics/claude-agent-sdk-typescript#readme): use is governed by Anthropic's Commercial Terms, "including when you use it to power products and services that you make available to your own customers and end users."
- [Authentication](https://code.claude.com/docs/en/authentication), read by grep: `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) is for CI and scripts and "can only make model requests."
- Repo rule: [`CODING_STANDARDS.md`, line 13](../../CODING_STANDARDS.md): "Claude runs only on `CLAUDE_CODE_OAUTH_TOKEN`. Never set `ANTHROPIC_API_KEY`; never use `--bare`." Tests enforce it: `apps/backend/test/cli.test.ts:197`, and `apps/backend/test/claude-runner.test.ts`.

**Answer by path.**

| Path | Allowed by the text? | Basis |
|---|---|---|
| Owner's Console API key, billed to the owner, used by the owner's dashboard | **Yes** | Developers "should use API key authentication through Claude Console"; customers may manage their own keys for their own users, billed to the key owner. Conflicts with the repo rule. |
| Owner signs into the unmodified Claude Code binary with their own subscription; the Agent SDK runs that binary | **Yes for the end user signing in; probably yes for a single owner (my reading, unverified)** | Line 57 permits an end user to sign into the unmodified binary. The Agent SDK overview restricts third-party products; a single-operator internal tool is not one, in my reading. The factory's current runs use this path. |
| Subscription OAuth token sent straight to the Messages API (TanStack `ANTHROPIC_AUTH_TOKEN=sk-ant-oat…`, AI SDK `authToken` with an OAuth token) | **No, as I read it** | OAuth is "designed to support ordinary use of Claude Code and other native Anthropic applications." A dashboard calling the API directly is neither. Do not build on this without Anthropic's confirmation. |
| Anyone other than the owner (teammates, viewers) using the owner's subscription through the dashboard | **No** | Line 55: no routing of plan credentials on behalf of users. Line 27: no reselling or intermediating. |
| A dashboard with its own "Sign in with Claude," or storing claude.ai session tokens | **No** | Line 55: sign-in "must complete through Anthropic's own flow." |
| A patched Claude Code binary, or disabled auth methods | **No** | Line 26. |

**Consequence for the repo.**
- With the OAuth-only rule kept, the only fitting route is the Agent SDK (option 1).
- The AI SDK (section 2), TanStack AI (section 3), and Anthropic TypeScript SDK (section 6) routes need an API key for the chat route. That changes the repo rule, which the owner must decide.
- The factory's existing runs use the same posture as option 1. Nothing in the text separates a single-operator chat from those runs, in my reading.

---

## Corrections to earlier notes

- **[`../Agentic frontend UI libraries/protocols_and_generative_ui.md`](../Agentic%20frontend%20UI%20libraries/protocols_and_generative_ui.md)**
  - Says AI SDK tool approval parts arrived in v6, from a search snippet. Primary docs show v7's `ToolLoopAgent.toolApproval` ([tool approvals](https://ai-sdk.dev/docs/agents/tool-approvals)). Update the claim.
  - Lists Agent SDK `canUseTool` persistence across restarts as unverified. It is still unverified. The `defer` hook and `SessionStore` are the candidate path.
- **[`../Factory dashboard OSS options/chat_uis.md`](../Factory%20dashboard%20OSS%20options/chat_uis.md)**
  - Quotes the compliance text that an end user may sign in. The quote is accurate, but the same page says developers should use API keys and that third parties may not route plan credentials. Read the auth table above, not that quote alone.
- **This note's first pass**
  - I wrote that `authToken` enables an OAuth beta header (`oauth-2025-04-20`). The current docs say it does not: "configure any required headers explicitly." Corrected above.

---

## Unverified items and checks still needed

1. **Agent SDK defer across requests and restarts.** The main risk for option 1. Spike: one action tool, a `defer` hook, a Postgres `SessionStore`, restart the server between the request and the answer, then resume. Confirm the SDK path accepts `defer` (the hook docs say it needs `-p`).
2. **Owner's reading of line 57 for a single-operator web chat.** My reading is "probably yes." Confirm with Anthropic if the owner relies on it.
3. **AI SDK approval with `streamText`, and `experimental_toolApprovalSecret` failing closed.** Not run; read the approval API only.
4. **TanStack Postgres adapter.** The docs point to a build-your-own page that was not read.
5. **assistant-ui and Mastra on AI SDK v7.** Mastra defaults to v5 and its v6 flag is documented; v7 is not.
6. **LangGraph `useStream` server requirement and the Postgres checkpointer.** Only the docs examples were read.
7. **AG-UI TypeScript server.** Only the Python quickstart was read.
8. **AI SDK GitHub licence NOASSERTION.** npm says Apache-2.0; the repo LICENSE file was not read.

---

## Ranked recommendation for this stack

The stack: Vite SPA with TanStack Router and Query, Hono route, Postgres, Claude, action tools with inline confirmation, one operator. The ranking depends on the auth decision, so it is stated for each case.

1. **Claude Agent SDK, direct, behind a Hono route.** Only option that fits the current repo rule and the binary path the text permits. Build: our own typed SSE events, `run_events` and `gates` tables in Postgres, a `SessionStore` on Postgres, and a translation module. Use assistant-ui as the UI layer through a custom adapter (**unverified** mapping). Risk: defer resume across requests (see item 1 above). Spike it first.
2. **Vercel AI SDK v7 with `useChat`, optionally with assistant-ui.** Most mature approval protocol of the set, and the docs cover it end to end. Requires the owner to allow a Console API key for the chat route. We write the Postgres store for `UIMessage[]`.
3. **TanStack AI.** Same auth requirement as option 2. Best fit for the TanStack Router and Query stack, and the interrupt model is explicit. We write the Postgres adapter. Check the OAuth env precedence before use.
4. **Anthropic TypeScript SDK with our own SSE.** Same auth requirement. Lowest lock-in, and the same event design as option 1, but no approval framework. Choose it if the owner wants no framework at all.
5. **Mastra.** Has approvals and a `PostgresStore`, but adds a second agent framework. Its AI SDK route defaults to v5. Not recommended for a single operator.
6. **LangGraph JS.** Needs a separate LangGraph server. Not recommended here.
7. **AG-UI.** A protocol, not a runtime. Copy its interrupt-and-resume shape into our `gates` design. Adopt it only if it arrives through TanStack AI.

**Decision for the owner (not made here):** keep the OAuth-only rule, which means option 1 and a spike, or allow a Console API key for the chat route, which opens options 2 to 4. I changed no code and no repo rule.
