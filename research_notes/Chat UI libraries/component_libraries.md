# Chat UI component libraries for the factory dashboard

Research date: 2026-11-19
Issue: prumod/factory#48, New Chat screen in `apps/browser`. The chatbot answers questions about factory runs and calls tools. Each action tool needs an inline user confirmation before it runs.

Extends and corrects:
- `research_notes/Agentic frontend UI libraries/chat_component_libraries.md` (2026-11-17)
- `research_notes/Factory dashboard OSS options/chat_uis.md` (2026-11-17)

## Takeaway

Use **CopilotKit**; it passed a learning test on our stack (see the addendum at the end). **assistant-ui** is the fallback. The dashboard uses ui-sdk with Tailwind, not shadcn. Build the inline confirmation card with the dashboard's own components.

Do not adopt:
- **tambo**: Tambo Cloud stops responding after 2026-10-31.
- **nlux**: its licence restricts AI training and code translation; its React peer is `^18` only.
- **chatscope**: last push 2025-05-15.
- **LlamaIndex chat-ui**: archived.
- **Vercel AI Elements**: deprecated at the end of November 2026.
- **OpenAI ChatKit**: needs an OpenAI sessions endpoint.

## Labels

- Unmarked facts come from a primary source read on 2026-11-19. Primary sources here are repo READMEs, `gh api` (GitHub metadata), `npm view` (registry metadata), and fetched doc pages.
- **(unverified)**: no primary source read this session. The claim comes from an earlier note or from inference.
- **(search)**: the claim comes only from web search snippets.

## Dashboard inputs

- Stack: React 19.3.1, Vite 8.3.8, TanStack Router 1.170.46, Tailwind 4.3.5, `streamdown` 2.7.1 already a devDependency. Source: `apps/browser/package.json`.
- Theme: dark only, shadcn-style variable names (`--background`, `--card`, `--primary`, `--border`, `--ring`, `--radius`). Source: `apps/browser/src/styles.css`. Shadcn-variable kits can inherit this theme.
- Backend: Hono on Node 22. Claude access needs an Anthropic API key (earlier note, `chat_uis.md`).

## 1. Comparison matrix: chat kits

Stars, last push, archived status and licence come from `gh api repos/<owner>/<repo>` on 2026-11-19. Peer ranges and sizes come from `npm view <pkg> peerDependencies dist.unpackedSize`. Unpacked size is the uncompressed npm tarball content: it is not minified and not gzipped. The registry does not publish a bundle size.

| Option (package) | Licence | Stars | Last push | Archived | React 19 peer | App shape | Styling | Approval gate | Backend coupling | npm unpacked |
|---|---|---|---|---|---|---|---|---|---|---|
| **assistant-ui** (`@assistant-ui/react` 0.15.37) | MIT | 13,339 | 2026-11-19 | no | `^18 \|\| ^19` | React; `with-tanstack` example uses TanStack Start, Vite 8 | Own primitives; shadcn theme copied in by CLI | Yes (inline approvals; server-side gate) | Runtime adapter; Claude wiring (unverified) | 3.06 MB |
| **shadcn AI Elements** (copy-in, no package) | not stated on page | n/a | n/a | n/a | not stated | React + Tailwind | shadcn | `Confirmation` pattern listed | none stated | none |
| **prompt-kit** (copy-in via shadcn CLI) | MIT | 3,162 | 2026-09-28 | no | (unverified) | React + shadcn | shadcn | (unverified) | none stated | none (not on npm) |
| **CopilotKit** (`@copilotkit/react-core` 1.89.0) | MIT | 38,821 | 2026-11-19 | no | `^18 \|\| ^19 \|\| ^19.0.0-rc` | React / Next.js GA; Vite not listed | (unverified) | Yes (HITL); headless hook needs a public licence key | Optional CopilotKit Intelligence/Cloud; the headless hook is not in Cloud | 11.24 MB (peer `maplibre-gl ^5`) |
| **OpenUI** (`@openuidev/react-ui` 0.18.9) | MIT | 15,352 | 2026-11-19 | no | `^18.3.1 \|\| ^19.0.0` | React | (unverified) | (unverified): not found in README | Model emits OpenUI Lang; Gateway optional | 16.80 MB |
| **Vercel AI Elements** | NOASSERTION (GitHub) | 2,531 | 2026-10-14 | no | not stated | React + AI SDK `useChat` | CSS variables mode only | (unverified) | AI SDK `useChat` | copy-in |
| **tambo** (`@tambo-ai/react` 1.4.0) | MIT | 11,223 | 2026-11-18 | no | `^18 \|\| ^19` | React | (unverified) | not in README | Tambo Cloud ends 2026-10-31; self-host possible | 7.36 MB |
| **nlux** (`@nlux/react` 2.17.1) | MPL-2.0 plus training and code-translation restrictions | 1,388 | 2026-10-14 | no | `^18` only | React | Own theme (Luna) | (unverified) | Adapters for OpenAI, LangChain, HF | 0.35 MB |
| **chatscope** (`@chatscope/chat-ui-kit-react` 2.1.1) | MIT | 1,789 | 2025-05-15 (stale) | no | `^16.12 … ^19` | React | Own CSS | none | none | 0.72 MB |
| shadcn-chatbot-kit (Blazity) | MIT | 807 | 2026-02-26 | no | (unverified) | React + shadcn | shadcn | (unverified) | (unverified) | copy-in |
| shadcn-chat (jakobhoeg) | MIT | 1,623 | 2025-08-12 | no | (unverified) | React + shadcn | shadcn | (unverified) | (unverified) | copy-in |
| Kibo UI (`shadcnblocks/kibo`) | MIT | 3,985 | 2026-05-04 | no | (unverified) | React + shadcn | shadcn CSS variables | (unverified) | none | copy-in |
| LlamaIndex chat-ui (`run-llama/chat-ui`) | MIT | 596 | 2025-12-16 | **yes** | n/a | React | n/a | n/a | LlamaIndex | n/a |
| Streamdown (markdown, not a kit) | Apache-2.0 (npm); NOASSERTION (GitHub) | 5,778 | 2026-11-18 | no | `^18 \|\| ^19` | React | Tailwind `@source` lines and shadcn variables (saved README) | n/a | none | 0.14 MB |
| ui-sdk (`@ui-sdk/react`, headless, not chat) | Apache-2.0 | 6,103 | 2026-11-19 | no | `≥19` (beta.6 package.json, earlier read) | React | Unstyled | n/a | none | n/a |

## 2. Components offered

Thread, composer, markdown, code blocks, streaming, tool-call rendering and human approval.

| Option | Thread | Composer | Markdown | Code blocks | Streaming | Tool-call rendering | Human approval |
|---|---|---|---|---|---|---|---|
| assistant-ui | `Thread` | `Composer` | yes | yes (code highlighting) | yes (auto-scroll, retries) | yes (tool UI) | yes (inline approvals; server-side gate) |
| shadcn AI Elements | `Chat` | `Prompt Input` | via Streamdown | `Code Block` | via Streamdown | `Tool`, `Task`, `Terminal` | `Confirmation` |
| prompt-kit | (unverified) | (unverified) | (unverified) | (unverified) | (unverified) | (unverified) | (unverified) |
| CopilotKit | chat (README) | (unverified) | (unverified) | (unverified) | (unverified) | generative UI (README) | HITL, "pause for … confirmation" (README) |
| OpenUI | prebuilt chat layouts (README) | (unverified) | (unverified) | (unverified) | streamed OpenUI Lang | Tool UI renderers via `@openuidev/assistant-ui` | not found in README (unverified) |
| tambo | none listed | `useTamboThreadInput` (value, submit) | (unverified) | (unverified) | yes | generative components | not in README |
| nlux | `<AiChat />` | inside `AiChat` | `@nlux/markdown` | `@nlux/highlighter` | markdown stream parser | RSC generative UI | not in README |
| Streamdown | n/a | n/a | yes | (unverified) `@streamdown/code` plugin (earlier note) | yes (unterminated blocks) | n/a | n/a |
| chatscope | (unverified) | (unverified) | (unverified) | (unverified) | (unverified) | (unverified) | (unverified) |

## 3. Other candidates

| Option | Licence | Stars | Last push | Archived | Verdict | Reason |
|---|---|---|---|---|---|---|
| Stream chat (`stream-chat-react`) | NOASSERTION; Stream licence | 845 | 2026-11-19 | no | Exclude | Proprietary licence; Stream backend (earlier read of LICENSE) |
| Ant Design X (`@ant-design/x` 2.10.0) | MIT (npm); no licence on GitHub API | 4,851 | 2026-10-29 | no | Exclude | Peer `antd ^6.1.1`; 19.86 MB unpacked |
| OpenAI ChatKit (`@openai/chatkit-react`) | Apache-2.0 | 1,971 | 2026-07-31 | no | Exclude | Needs a server call to `openai.chatkit.sessions.create` (README) |
| Cloudscape (`@cloudscape-design/components`) | Apache-2.0 | 2,687 | 2026-11-19 | no | Not a chat kit | README names no chat component (unverified beyond README) |
| deep-chat (`deep-chat` 2.5.1) | MIT | 3,751 | 2026-10-24 | no | Not evaluated | React fit (unverified) |
| react-chatbotify | MIT | 454 | 2026-04-08 | no | Not evaluated | (unverified) |
| hashbrown (`liveloveapp/hashbrown`) | NOASSERTION | 735 | 2026-11-13 | no | Not evaluated | Licence unclear |
| agent-chat-ui, Chainlit | (earlier note) | n/a | n/a | archived | Exclude | Earlier note; not re-checked this session (unverified) |

## Sources

- assistant-ui: repo <https://github.com/assistant-ui/assistant-ui> (README: primitives, streaming, inline approvals, tool UI); npm <https://www.npmjs.com/package/@assistant-ui/react>; approval gate docs <https://github.com/assistant-ui/assistant-ui/blob/main/apps/docs/content/docs/tools/tool-ui.mdx> (`respondToApproval({ approved, reason? })`); TanStack example <https://github.com/assistant-ui/assistant-ui/tree/main/examples/with-tanstack>.
- shadcn AI Elements: <https://ui.shadcn.com/docs/ai-elements> (fetched 2026-11-19; 21 patterns; "There is no package to install. The code is yours."; "You do not need to migrate.").
- Vercel AI Elements: <https://github.com/vercel/ai-elements> (deprecation notice; CSS variables only; `useChat`); <https://elements.ai-sdk.dev>.
- prompt-kit: <https://github.com/ibelick/prompt-kit> (install via `npx shadcn@latest add prompt-kit/[component]`). npm names `prompt-kit` and `@prompt-kit/core` returned 404 from the registry on 2026-11-19.
- CopilotKit: <https://github.com/CopilotKit/CopilotKit> (README: HITL, provider table); headless gate <https://docs.copilotkit.ai/premium/headless-ui> (fetched 2026-11-19); HITL <https://docs.copilotkit.ai/human-in-the-loop>; npm <https://www.npmjs.com/package/@copilotkit/react-core>.
- OpenUI: <https://github.com/thesysdev/openui> (README: package table; formerly Crayon); npm <https://www.npmjs.com/package/@openuidev/react-ui>.
- tambo: <https://github.com/tambo-ai/tambo> (README shutdown notice; `SELF-HOSTING.md`); announcement linked from the README <https://tambo.co/blog/posts/tambo-is-shutting-down> (not fetched); npm <https://www.npmjs.com/package/@tambo-ai/react>.
- nlux: <https://github.com/nlkitai/nlux> (README License section); npm <https://www.npmjs.com/package/@nlux/react>.
- chatscope: <https://github.com/chatscope/chat-ui-kit-react>; npm <https://www.npmjs.com/package/@chatscope/chat-ui-kit-react>.
- Streamdown: <https://github.com/vercel/streamdown>; npm <https://www.npmjs.com/package/streamdown>.
- Others: shadcn-chatbot-kit <https://github.com/blazity/shadcn-chatbot-kit>; shadcn-chat <https://github.com/jakobhoeg/shadcn-chat>; Kibo <https://github.com/shadcnblocks/kibo>; LlamaIndex chat-ui <https://github.com/run-llama/chat-ui>; Stream <https://github.com/GetStream/stream-chat-react>; Ant Design X <https://github.com/ant-design/x>; ChatKit <https://github.com/openai/chatkit-js>; Cloudscape <https://github.com/cloudscape-design/components>; deep-chat <https://github.com/OvidijusParsiunas/deep-chat>; react-chatbotify <https://github.com/tjtanjin/react-chatbotify>; hashbrown <https://github.com/liveloveapp/hashbrown>; ui-sdk <https://github.com/vercel-labs/ui>.

## Conflicts resolved

- **CopilotKit headless gate**: a search snippet said "Premium-only". The primary page says the hook needs a *free* public licence key, from a free account. The primary page wins.
- **AI Elements replacement**: Vercel's README says the project "will be deprecated at the end of November 2026 and replaced by AI Elements from shadcn/ui". The shadcn page never says it supersedes Vercel's version. It says "You do not need to migrate", and it has a "What replaces each element" mapping. Treat the replacement as Vercel's claim.

## Corrections to earlier notes

- tambo: the earlier note listed it as active. The README says Tambo Cloud stops after 2026-10-31.
- nlux: the licence is MPL-2.0 with two added restrictions (README). Its npm peer is React 18 only.
- hashbrown: the correct repo is `liveloveapp/hashbrown`. The guessed `hashbrown-ai/hashbrown` is a 404.
- llm-ui: not on npm, and the repo was not found. Dropped.
- Streamdown: npm latest is 2.8.0. The dashboard pins 2.7.1.
- Crayon was renamed OpenUI (`thesysdev/openui`, MIT).

## 4. Ranked recommendation for this dashboard

Assumptions: Vite SPA with TanStack Router, React 19, shadcn-style tokens, Hono backend calling Claude with an API key. Each action tool must wait for the user's confirmation before it runs.

1. **assistant-ui: adopt as the chat base.**
   - Why: MIT, pushed today, React 18 and 19 peers, shadcn theme copied in by CLI, documented inline approvals and a server-side approval gate, and a TanStack Start + Vite 8 example.
   - Risks: version 0.15.x (pre-1.0; expect API churn). The Claude wiring is unverified. Unpacked size 3.06 MB.
   - Check first: a spike with a Hono endpoint that streams Claude output and holds a tool call until the user approves. The tool must not run until approval is recorded on the server.

2. **shadcn AI Elements patterns (copy-in): fallback if we want no chat runtime.**
   - Use `Confirmation`, `Tool`, `Message`, `Prompt Input` on our own streaming hook.
   - Risks: the page names no Radix or Base UI dependency (unverified). Vercel's version is deprecated, and the shadcn page does not say it supersedes it.

3. **prompt-kit (copy-in): pick if we want only thin pieces such as composer and markdown.**
   - Active (last push 2026-09-28, MIT). Approval support not verified.

4. **CopilotKit: defer.**
   - Largest community (38.8k stars, MIT). But its headless chat hook needs a public licence key, its model is agent-first, its peers pull `maplibre-gl`, and its README lists Next.js but not Vite.

5. **OpenUI: watch.**
   - Very active (15.3k stars, pushed today, MIT). It also has an assistant-ui bridge (`@openuidev/assistant-ui`).
   - Not for v1: the model must emit OpenUI Lang, the unpacked size is 16.8 MB, and no approval primitive appears in its README.

Use **Streamdown** for markdown in any option. It is Apache-2.0 on npm and React 18/19 compatible. The dashboard already depends on it.

Not recommended: tambo, nlux, chatscope, LlamaIndex chat-ui, Vercel AI Elements, ChatKit, Ant Design X, Stream chat.

The inline confirmation card should use the dashboard's own components. ui-sdk's `alert-dialog` or `popover` are headless options (earlier note, unverified for this use).

## Unresolved (unverified)

- assistant-ui: which runtime to use for a Hono backend that calls Claude, and how it maps to AI SDK v5 (tambo's README claims AI SDK v5 is required; that claim is third-party, not verified).
- OpenUI: approval support and Tailwind or shadcn styling.
- CopilotKit: Vite support and styling approach.
- prompt-kit: component list, React 19 peer, approval support.
- shadcn-chatbot-kit, shadcn-chat, Kibo: chat components, peers, approval support. The Kibo registry path I guessed returned 404.
- chatscope: markdown, code, approval support.
- Cloudscape: whether it has a chat component (its README names none).
- AI SDK `toolApproval` option and `approval-requested` state names (earlier note; not re-verified this session).
- Bundle size: npm publishes unpacked size only. Gzipped bundle size is not published.

## Addendum (2026-11-19): CopilotKit re-check

Corrects §1 ("Vite not listed") and §4 item 4 ("defer").

- **Frameworks:** CopilotKit's docs say its React components work with Next.js, React Router, Remix, TanStack Start, Vite and other React apps. Its walkthrough uses Next.js only because Next.js can host the frontend and the runtime in one project. (Quoted by the operator from the CopilotKit docs.)
- **Hono:** the runtime ships a Hono handler. `createCopilotHonoHandler` from `@copilotkit/runtime/v2/hono` mounts `CopilotRuntime` as a Hono route. Sources: [examples/v2/runtime/hono/src/index.ts](https://github.com/CopilotKit/CopilotKit/blob/main/examples/v2/runtime/hono/src/index.ts) and [packages/runtime/src/v2/runtime/endpoints/hono.ts](https://github.com/CopilotKit/CopilotKit/blob/main/packages/runtime/src/v2/runtime/endpoints/hono.ts).
- **Claude Agent SDK:** CopilotKit has a TypeScript integration. `ClaudeAgentAdapter` from `@ag-ui/claude-agent-sdk` (MIT, version 0.0.9) wraps `@anthropic-ai/claude-agent-sdk`, pinned exactly to `0.3.306`. Custom tools go in through `createSdkMcpServer`, and the built-in Claude Code tools are turned off with `tools: []`. Sources: [examples/integrations/claude-sdk-typescript/agent/src/agent.ts](https://github.com/CopilotKit/CopilotKit/blob/main/examples/integrations/claude-sdk-typescript/agent/src/agent.ts) and `npm view @ag-ui/claude-agent-sdk`.
- **Auth:** the starter's README asks for `ANTHROPIC_API_KEY` ([README](https://github.com/CopilotKit/CopilotKit/blob/main/examples/integrations/claude-sdk-typescript/README.md)). The adapter code reads no API key itself; the Agent SDK handles authentication. The learning test below ran it on `CLAUDE_CODE_OAUTH_TOKEN` with `ANTHROPIC_API_KEY` unset. Whether that is allowed for a dashboard chat is a policy question; see `runtimes_and_protocols.md`.
- **Starter layout:** the starter runs the agent as a separate server on `AGENT_URL` (default port 8000). It does not have to: `ClaudeAgentAdapter` extends `AbstractAgent`, and the learning test passed it straight to `CopilotRuntime({ agents })` in the same process.
- **Paid parts:** the threads drawer (thread history) needs a CopilotKit Intelligence licence (`CPK_INTELLIGENCE_API_KEY`). Chat, shared state and human-in-the-loop are shown without one.

### Learning test (2026-11-19)

Script: a scratch project, not in the repo. It used `@copilotkit/runtime` 1.89.0, `@ag-ui/claude-agent-sdk` 0.0.9, `@anthropic-ai/claude-agent-sdk` 0.3.306, `hono` 4.13.19, Node 24 and model `claude-haiku-5-5`. The script mounted `createCopilotHonoHandler` on Hono, with `ClaudeAgentAdapter` in-process, and drove `POST /api/copilotkit/agent/factory/run` over HTTP the way the browser does. The request declared a frontend tool, `retry_run`.

Results, all passed:
1. With only `CLAUDE_CODE_OAUTH_TOKEN` and no `ANTHROPIC_API_KEY`, the model streamed and called tools.
2. Request 1: the model called `retry_run`, and the run ended with `RUN_FINISHED`, paused with the tool call open. Nothing ran on the server.
3. Request 2: the client sent the tool result ("APPROVED…") as a `tool` message on the same `threadId`. The adapter resumed the same Claude session, and the model answered using the result.

Requirements this surfaced:
- **A writable, persistent `CLAUDE_CONFIG_DIR`.** Resuming reads the session transcript from `CLAUDE_CONFIG_DIR/projects`. With an unwritable config dir, request 2 fails with "Original SDK session is unavailable. Restore its transcript/store and original working directory." In Docker this means a volume.
- **Sessions are in memory by default.** The thread-to-session binding, including the pending tool call, lives in the adapter. To survive a restart, pass `sessionRecovery: { store, resolveProfile, profile }`, which is a `SessionBindingStore` we would back with Postgres. Not tested.
- **Telemetry is on by default.** Set `COPILOTKIT_TELEMETRY_DISABLED=true`.
- **Thread listing returns 403 until `identifyUser` is passed** to `CopilotRuntime`. Use the dashboard's GitHub sign-in.
- The AG-UI validator logs warnings about the adapter's extra `threadId` and `runId` fields on events. They are harmless.

### Learning test 2 (2026-11-19): React components in the dashboard

Setup: a scratch copy of `apps/browser`, with its exact versions (React 19.3.1, Vite 8.3.8, TanStack Start 1.169.5 in SPA mode, Tailwind 4.3.5, ui-sdk beta.6), plus `@copilotkit/react-core` 1.89.0. The test added one route, `/chat-spike`, containing `CopilotKitProvider runtimeUrl="/api/copilotkit"`, `<CopilotChat agentId="factory" />`, and `useHumanInTheLoop({ name: "retry_run", parameters: z.object({ runId }), render })`. The approval card used ui-sdk's `Button`. Vite proxied `/api/copilotkit` to the Hono runtime from test 1. Headless Chromium (Playwright 1.65.1) drove the page.

Results, all passed:
1. The chat rendered inside the dashboard's TanStack Start route.
2. Typing "Please retry run run-123." made the model call `retry_run`, and the approval card rendered with the model's arguments (`run-123`).
3. Clicking **Approve** sent the result. The agent resumed and replied: "Run run-123 was approved by the operator and restarted as run-124."
4. With `enableInspector={false}`, the page logged no errors.
5. `vite build` succeeded, and the SPA shell (`dist/client/_shell.html`) was prerendered.

Findings:
- **The Inspector is on by default.** It adds a floating CopilotKit button and a per-message "View in Inspector" menu, it loads Lit in dev mode, and it fetches `https://cdn.copilotkit.ai/notifications/v1.json`. Set `enableInspector={false}` on `CopilotKitProvider`; with that set, the test saw no outside requests.
- **Bundle size:** the chat route's chunk is 597 KB gzipped, plus shared chunks of 239 KB and 19 KB gzipped. TanStack Router code-splits it, so only the chat route loads it.
- **Default look:** CopilotKit's own stylesheet (`@copilotkit/react-core/v2/styles.css`) gives a dark chat that roughly matches the dashboard. Custom tool cards can use ui-sdk components.

Not tested: restart recovery (`sessionRecovery`), and running alongside the factory's own Agent SDK version.

Revised ranking: **CopilotKit first** for agentic work (shared state, generative UI, human-in-the-loop). The learning test showed its Claude adapter running on the factory's credential, behind Hono, with approval resuming across requests. assistant-ui is the fallback.

### Decision (2026-11-19)

The operator compared screenshots of both default UIs running in the dashboard and chose **assistant-ui**. Its UI code is copied into the repo the shadcn way, so the chat can be fully redesigned. A third learning test ran assistant-ui's registry `Thread` with `@assistant-ui/react-ag-ui` against the same CopilotKit runtime and `ClaudeAgentAdapter` backend. It passed the same approve-and-resume flow, with no server changes. CopilotKit's runtime stays on the server; CopilotKit's React UI is not used. Recorded in prumod/factory#48.

### Learning tests 4–8 (2026-11-19): the "Verify first" items in #48

Setup: the assistant-ui scratch copy of `apps/browser` from test 3, with `@assistant-ui/react-streamdown` 0.3.23 and `@streamdown/code` 2.0.1 added. The server was the same CopilotKit runtime and `ClaudeAgentAdapter` on `CLAUDE_CODE_OAUTH_TOKEN`. JSON files stood in for Postgres tables. Headless Chromium drove the page. Scripts: `ui-test2.mjs` (browser) and `restart-test.mjs` (HTTP), both in the scratch projects.

| # | Item | Result | What it took |
|---|---|---|---|
| 4 | Markdown and code via `@assistant-ui/react-streamdown` | Pass | Replace the registry's `markdown-text.tsx` with `StreamdownTextPrimitive` and `plugins={{ code }}`. Add `@source` lines for `streamdown` and `@streamdown/code`; without them, lists lose their bullets and the code toolbar is unstyled. Shiki colours code through CSS variables (`--shiki-dark`), not inline `color`. The rendered reply had a heading, three list items, and a highlighted code block, with no raw fences. |
| 5 | Auto-scroll while streaming (`ThreadPrimitive.Viewport`) | Pass | Built in, no changes. 12 of 13 samples during a 150-line answer were within 60 px of the bottom. After the user scrolled up, it stayed up: the gap 1.5 s later was 400–540 px. |
| 6 | Stop | Pass, **only with two fixes** | Out of the box, Stop only aborts the browser's request. The server runs the answer to completion, and the next message fails with "Thread already running". Fix 1 (client): subclass `HttpAgent` so that `abortRun()` also `POST`s the runtime's `/agent/:agentId/stop/:threadId`. Fix 2 (server): the runtime's stop calls `agent.abortRun()`, which `ClaudeAgentAdapter` 0.0.9 does not implement, so give it one that calls `this.activeQueries.get(this.threadId).interrupt()`. With both fixes the server interrupted the run, the text stopped, and the next message worked. Worth reporting upstream. |
| 7 | History after a page reload (`ThreadHistoryAdapter`) | Pass | Pass `{ load, append }` as `adapters.history` to `useAgUiRuntime`. `load()` returns `{ messages: [{ parentId, message }] }`; revive `message.createdAt` as a `Date`. After a reload, all five user messages came back, and the agent still recalled a code word given before the reload (the server session lives on, keyed by `threadId`). |
| 8 | A paused approval survives a backend restart (`sessionRecovery`) | Pass 4 of 5; baseline fails | Pass `sessionRecovery: { profile, resolveProfile, store: { load, save } }`. The pending deferral (`pending.id` = the client's `toolCallId`) is saved from a `PreToolUse` hook before the run finishes. Without the store, resuming after a SIGKILL restart fails with "No saved SDK deferral matches this frontend result." With the store, 4 of 5 runs resumed and used the approval. One early run failed with the same error; I found no cause. Design for it: when resuming fails, tell the user and let the model ask again. |

Not tested: Postgres itself (JSON files stood in), several browser tabs on one thread, and the adapter's pinned Agent SDK version next to the factory's own.
