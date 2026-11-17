# Agentic chat UI component libraries

Research date: 2026-11-17. Scope: React component libraries for (a) live agent chat with tool calls and human approval, and (b) read-only rendering of stored Claude Code / Claude Agent SDK transcripts.

Method: GitHub API records, raw READMEs and LICENSE files, and official docs were opened directly. Items marked "search snippet" come from a web search summary, not the source page. Items marked "not fetched" were not opened. Items marked "unverified" conflict across sources or failed to load.

## Key Question 1: Which candidates are maintained, licensed, and packaged how?

### Takeaway
Do not start new work on three candidates. Vercel AI Elements is deprecated at the end of November 2026. LangChain's agent-chat-ui and Chainlit are archived on GitHub. Viable options are assistant-ui, Vercel AI SDK UI (`useChat`), prompt-kit, and Streamdown (Markdown only). CopilotKit and tambo are large and active but couple you to their runtime. Check nlux's licence before use. GitHub reports no SPDX licence for it.

### Candidate matrix

| Library | Licence | Stars, last push (as fetched 2026-11-17) | Packaging | Notes |
|---|---|---|---|---|
| assistant-ui | MIT ([API](https://api.github.com/repos/assistant-ui/assistant-ui)) | 13,288; pushed 2026-11-17 | npm packages plus CLI copy-in of a shadcn-style starter | Primitives plus many runtime adapters |
| CopilotKit | MIT per repo sidebar ([repo](https://github.com/CopilotKit/CopilotKit)) | about 38.8k (page); push date not shown | npm packages | Prebuilt chat with slots, hooks, generative UI |
| tambo | MIT ([API](https://api.github.com/repos/tambo-ai/tambo)) | 11,221; pushed 2026-11-16 | not verified | Described as "Generative UI SDK for React" |
| Vercel AI SDK UI (`useChat`) | not fetched | not fetched | npm `ai` and `@ai-sdk/react` (not verified) | Typed tool parts and approval states; see Key Question 3 |
| Vercel AI Elements | LICENSE file exists; name not extracted ([repo](https://github.com/vercel/ai-elements)) | about 2.5k (page); 519 commits; no releases listed | shadcn registry copy-in | Deprecated end of November 2026 |
| prompt-kit | MIT ([API](https://api.github.com/repos/ibelick/prompt-kit)) | 3,159; pushed 2026-09-28 (50 days before fetch) | shadcn CLI copy-in (search snippet) | Built on shadcn/ui (search snippet); chat input, message, container |
| Streamdown | Apache-2.0 per [LICENSE](https://raw.githubusercontent.com/vercel/streamdown/main/LICENSE); GitHub API reports NOASSERTION ([API](https://api.github.com/repos/vercel/streamdown)) | 5,771; pushed 2026-11-17 | npm package; drop-in for react-markdown | Markdown only |
| shadcn-chatbot-kit (Blazity) | MIT ([API](https://api.github.com/repos/blazity/shadcn-chatbot-kit)) | 807; pushed 2026-02-26 (264 days before fetch) | shadcn copy-in (per repo description) | Stale |
| LangChain agent-chat-ui | MIT ([API](https://api.github.com/repos/langchain-ai/agent-chat-ui)) | 3,253; ARCHIVED; pushed 2026-11-03 | Web app to fork | Exclude: template and archived |
| Chainlit | Apache-2.0 ([API](https://api.github.com/repos/Chainlit/chainlit)) | 12,504; ARCHIVED; pushed 2026-09-18 | Python-served app with its own UI | Exclude: archived, not a component kit |
| nlux | GitHub API reports NOASSERTION ([API](https://api.github.com/repos/nlkitai/nlux)) | 1,387; pushed 2026-10-14 | npm; React, Next.js, vanilla JS | Licence unverified |
| Kibo UI | MIT per page ([repo](https://github.com/haydenbleasel/kibo)) | about 4.0k (page); no push date | shadcn-style registry | Page listed no AI components; unverified |

### Cited Findings
- AI Elements is deprecating: "This project will be deprecated at the end of November 2026 and replaced by AI Elements from shadcn/ui." and "New projects should use the shadcn/ui version once it's available." — [AI Elements README](https://raw.githubusercontent.com/vercel/ai-elements/main/README.md)
- A shadcn changelog snippet says the replacement "supersedes AI SDK Elements" and that components already installed "were copied into your project, so they keep working" — [shadcn changelog 2026-10](https://ui.shadcn.com/docs/changelog/2026-10-ai-elements) (search snippet; not fetched).
- agent-chat-ui is described as "Web app for interacting with any LangGraph agent (PY & TS) via a chat interface" and its API record shows `archived: true` — [API](https://api.github.com/repos/langchain-ai/agent-chat-ui).
- Chainlit's API record shows `archived: true` with last push 2026-09-18 — [API](https://api.github.com/repos/Chainlit/chainlit).
- Streamdown's LICENSE file reads "Apache License, Version 2.0" with "Copyright 2023 Vercel, Inc." — [LICENSE](https://raw.githubusercontent.com/vercel/streamdown/main/LICENSE). Its API record reports NOASSERTION. A search snippet also says Apache 2.0.
- CopilotKit's README support table lists "React / Next.js | GA" — [repo](https://github.com/CopilotKit/CopilotKit).

### Inferences
- Parts you can adopt without taking on a full runtime: Streamdown (Markdown), prompt-kit (shells), and the AI SDK types if you adopt its stream protocol.
- assistant-ui is the most active MIT component library sourced here. Its 13k stars and same-day push are the strongest maturity signal in this set.

### Gaps
- Not checked: Deep Chat, LlamaIndex chat-ui, Vercel AI SDK repo metadata (not fetched), the replacement shadcn AI Elements registry and its component list (changelog not fetched), tambo packaging, prompt-kit's own docs (prompt-kit.com not fetched).
- Star counts for CopilotKit, AI Elements, and Kibo come from rendered pages, not the API.
- nlux licence text not checked.
- Kibo's AI components not verified; the fetched page showed only the general registry description.

## Key Question 2: Best primitives for read-only Claude Code transcripts

### Takeaway
No candidate was verified to accept Claude Agent SDK messages natively. Write a normaliser that turns SDK messages into your own transcript model, then render it. Use Streamdown for text and thinking. Use owned or copy-in parts for tool cards. The AI SDK's typed tool-part model is the closest published shape to copy (inference, not verified against a runtime).

### Cited Findings
- The Agent SDK yields "a complete AssistantMessage for each non-empty content block, such as a text block or a tool call" — [Stream responses](https://code.claude.com/docs/en/agent-sdk/streaming-output.md)
- "a response with a text block and a tool call yields two AssistantMessage objects. Each one carries only its own content block, and both share the same message ID" — same page.
- Without partial streaming, message types are SystemMessage (session init), AssistantMessage, and ResultMessage. Compaction is a SystemMessage with subtype `compact_boundary` in Python, or `SDKCompactBoundaryMessage` in TypeScript — same page.
- Complete messages carry `parent_tool_use_id` for subagent attribution. Stream events cover the main session only; their `parent_tool_use_id` is always null — same page.
- A cut-off stream can lack `content_block_stop`. If `message_stop` arrives while a tool-call block is open, treat its input as incomplete. Claude Code before v2.1.290 could leave a reply shown as in progress; update the SDK — same page.
- Tool linkage (ToolUseBlock `id`, ToolResultBlock `tool_use_id`, tool results in user-role messages, thinking blocks only when extended thinking is on) comes from a search snippet of [Python SDK content blocks](https://www.mintlify.com/anthropics/claude-agent-sdk-python/api/types/content-blocks) and [messages](https://www.mintlify.com/anthropics/claude-agent-sdk-python/core-concepts/messages). Not fetched; not on the official page above.
- AI SDK tool parts are typed `tool-<name>` or `dynamic-tool` parts with states `input-streaming`, `input-available`, `approval-requested`, `approval-responded`, `output-available`, `output-error`, `output-denied`. Errors appear in `errorText` — [AI SDK chatbot tool usage](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage) (summary of the page; the page cites AI SDK 5.0, current version not confirmed).
- AI Elements README names `Conversation`, `ConversationContent`, `Message`, `MessageContent`, `MessageResponse`, and a `code-block` install. It says the library includes "reasoning displays, and more". Tool and Sources components are not confirmed on the README — [AI Elements README](https://raw.githubusercontent.com/vercel/ai-elements/main/README.md)
- Streamdown is "A drop-in replacement for react-markdown, designed for AI-powered streaming" — [API](https://api.github.com/repos/vercel/streamdown). A search snippet adds incomplete-Markdown repair (remend) and optional Shiki, KaTeX and Mermaid plugins — [streamdown.ai usage](https://streamdown.ai/docs/usage) (search snippet; not fetched).
- assistant-ui README: tool calls and JSON can be rendered "as React components" and can "collect inline human approvals" — [README](https://raw.githubusercontent.com/assistant-ui/assistant-ui/main/README.md). The README does not mention Claude or the Claude Agent SDK. Anthropic appears only as a model provider in a list.
- CopilotKit README: "Prebuilt chat that you can customize with slots or replace with a fully headless UI"; generative UI through A2UI specs and MCP Apps — [repo](https://github.com/CopilotKit/CopilotKit).

### Inferences
- Normaliser rules, derived from the verified SDK behavior:
  1. Group AssistantMessages that share a message ID into one assistant turn.
  2. Attach each tool result to its tool-use card by ID.
  3. Nest subagent messages under `parent_tool_use_id`.
  4. Show ResultMessage as a run footer and compaction as a divider.
  5. Store raw SDK messages and render from the normalised view, so runs stay replayable.
- Text and thinking: Streamdown for Markdown and code blocks. Streaming repair is not needed for stored transcripts, but its plugins help.
- Tool cards, reasoning disclosure, and approval cards: build them, or copy in from prompt-kit. Avoid new AI Elements dependencies given the deprecation.
- No verified candidate provides a diff viewer. Diffs need a separate component.

### Gaps
- Static rendering without a runtime is not verified for any candidate. assistant-ui's README says you "compose primitives" but does not address runtime-free rendering. AI SDK message arrays are plain data, so rendering them without `useChat` is likely possible. Not verified.
- Exact SDK type names (ToolResultBlock, ThinkingBlock) were not checked on the official types page.
- Diff rendering not researched.

## Key Question 3: Best fit for live chat with tool approvals and least lock-in

### Takeaway
Least lock-in: your own event schema plus copy-in components you own. Use the AI SDK's approval states as the design vocabulary, not as a dependency. Best library option: assistant-ui (MIT, active, approval support claimed in its README, copy-in starter, several adapters). AI SDK UI has the best-documented approval states, but adopting it ties your stream protocol to the SDK. CopilotKit and tambo tie you to their runtimes and were not evaluated in depth.

### Cited Findings
- AI SDK approval flow, per the [chatbot tool usage summary](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage):
  - A tool part enters `approval-requested`.
  - Manual approvals call `addToolApprovalResponse({ id, approved })`.
  - Automatic decisions set `approval.isAutomatic` and do not need a response call.
  - Resume with `sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses`.
  - Client-side results use `addToolOutput`.
  - Denied tools end in `output-denied`.
- Unverified and conflicting: the same summary says approvals are enabled through a `toolApproval` option on `streamText`, and that `needsApproval` is deprecated. The reference page for `addToolApprovalResponse` returned HTTP 404 — [reference](https://ai-sdk.dev/docs/reference/ai-sdk-ui/add-tool-approval-response). Verify names on the live docs before use.
- assistant-ui README: integrations are AI SDK (`useChatRuntime`), LangGraph (`useLangGraphRuntime`), AG-UI, A2A, Google ADK, OpenCode, and a custom data stream (`useDataStreamRuntime`). The demo caption refers to "an approval card that the user allows", and the anatomy image references `makeAssistantToolUI` — [README](https://raw.githubusercontent.com/assistant-ui/assistant-ui/main/README.md). The docs introduction page returned 404, so the approval API is verified only through the README.
- CopilotKit README: `useAgent` gives "programmatic control of the agent connection", and "every component is built on hooks you can use directly" — [repo](https://github.com/CopilotKit/CopilotKit).
- Conflict: a CopilotKit product sheet search snippet says headless UI is a paid "Premium Feature". The README says "go fully Headless UI". Not resolved; check before relying on either — [product sheet](https://www.copilotkit.ai/docs/copilotkit-products.pdf) (search snippet).
- tambo is described as "Generative UI SDK for React" — [API](https://api.github.com/repos/tambo-ai/tambo). Approval features not verified.
- Claude Agent SDK permissions are linked from the streaming page ([permissions](https://code.claude.com/docs/en/agent-sdk/permissions.md)). Not fetched, so the mapping to approval UI is not researched.

### Inferences
- Our backend already emits step and run events. Mapping them to a small part model (text, reasoning, tool-call, approval-requested, approval-responded, output, denied) is cheap and adds no library lock-in.
- AI SDK `useChat`: lock-in moves from UI to the stream protocol. Lowest effort if the backend can emit the AI SDK UI message stream.
- assistant-ui: lock-in moves to its runtime. The copy-in starter and a custom runtime reduce that. It is the strongest library option here.
- CopilotKit: highest lock-in of the large options (its runtime and agent protocol). Avoid unless you want that runtime.

### Gaps
- Not verified: assistant-ui approval API names (docs 404), CopilotKit human-in-the-loop docs, tambo approval features, the AI SDK `toolApproval` option, and whether AI SDK approvals work with a non-AI-SDK backend.
- Claude Agent SDK permission callback mapping to approval cards not researched.

## Key Question 4: Which are copy-in and which are package imports?

### Takeaway
Copy-in (you own the code after install): AI Elements (until replaced), prompt-kit, shadcn-chatbot-kit, Kibo UI, and assistant-ui's starter theme. Package imports: assistant-ui runtime, AI SDK, CopilotKit, Streamdown, nlux, tambo. Fork-only templates, excluded: agent-chat-ui. Chainlit is a Python-served app, not a component kit.

### Cited Findings
- AI Elements installs with `npx ai-elements@latest` or `npx shadcn@latest add https://elements.ai-sdk.dev/api/registry/all.json` — [AI Elements README](https://raw.githubusercontent.com/vercel/ai-elements/main/README.md). Components land in `@/components/ai-elements/` (search snippet).
- assistant-ui's CLI "adds the styled components to an existing project" and copies a shadcn/ui theme. The starter comes in Base UI (default) or Radix UI variants — [README](https://raw.githubusercontent.com/assistant-ui/assistant-ui/main/README.md).
- prompt-kit installs with `npx shadcn@latest add prompt-kit/[component]` (search snippet; not verified on prompt-kit.com).
- shadcn-chatbot-kit: "Beautifully designed chatbot components based on shadcn/ui" — [API](https://api.github.com/repos/blazity/shadcn-chatbot-kit). Install mode not verified.
- Kibo: "A custom registry of composable, accessible and extensible components designed for use with shadcn/ui" — [repo](https://github.com/haydenbleasel/kibo).
- Streamdown plugins are separate npm packages: `@streamdown/code`, `@streamdown/math`, `@streamdown/mermaid` (search snippet; streamdown.ai not fetched).
- agent-chat-ui: described as a web app; archived — [API](https://api.github.com/repos/langchain-ai/agent-chat-ui).

### Inferences
- Mix the two modes. Use copy-in for presentation (message shell, tool card, approval card, reasoning block) so styling is yours. Use npm packages for parsing and protocol pieces (Streamdown, AI SDK types if adopted).
- Keep any runtime package behind one adapter file so it can be replaced.
- Copy-in code gets no upstream updates. Review changes yourself.

### Gaps
- Licence headers inside copy-in files were not checked.
- The replacement shadcn AI Elements registry was not checked.
