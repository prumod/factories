# Chat UIs for the factory dashboard

Research date: 2026-11-17. Repo stars and last push come from the GitHub REST API on that date. Each fact links to its source. Tags:

- **(unverified)**: no primary source read this session. Treat as a guess.
- **(search)**: from a search-result summary; the page itself was not read.

Category meanings used in the matrix:

- **NATIVE**: the product ships the screen or feature. You configure it in its UI or config.
- **PLUGGABLE**: reached through a protocol, config file or component API, without forking.
- **BUILDABLE-ONLY**: not provided. You write it.
- **N/A**: outside what the product is for. No candidate needed this category.

## Which chat UI gives a "New Chat" that talks to a Claude agent with factory tools (MCP)?

### Takeaway

Two routes are cheap. Route 1 runs LibreChat or Open WebUI as a separate app and adds the factory as an MCP server. Route 2 embeds assistant-ui in the dashboard and adds one server route that calls Claude and the factory MCP server. Route 1 is the least code to a first working chat. Route 2 is the better choice for one factory, because it keeps one login, one UI and no second database.

### Cited Findings

- LibreChat MCP connections are per user. Admins define servers in `librechat.yaml` (restart required). Users with the right role can add remote servers from the UI. MCP tools can be added to Agents in the Agent Builder. — [LibreChat MCP docs](https://www.librechat.ai/docs/features/mcp)
- LibreChat UI adds remote servers as "Streamable HTTPS" or "SSE". Local stdio servers must be defined in YAML. — [LibreChat MCP docs](https://www.librechat.ai/docs/features/mcp)
- Open WebUI native MCP is Streamable HTTP only and needs v0.6.31 or later. Admins add servers under Admin Settings → External Tools, and can scope a server to users or groups with Access Control. Stdio or SSE-only servers need the mcpo bridge. — [Open WebUI MCP docs](https://docs.openwebui.com/features/mcp) (search)
- Anthropic's compliance page says developers building products, including with the Agent SDK, "should use API key authentication through Claude Console or a supported cloud provider." — [Anthropic legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
- assistant-ui renders tool calls as React components and supports inline human approvals. It has no MCP mention on its README. Its backends are the Vercel AI SDK (default), LangGraph, AG-UI, A2A and a custom data-stream backend. — [assistant-ui README](https://github.com/assistant-ui/assistant-ui)
- Onyx exposes its own MCP server, so Claude Code and other clients can query Onyx. Its README does not document attaching outside MCP servers to Onyx agents. — [Onyx README](https://github.com/onyx-dot-app/onyx)

### Inferences

- Any route needs a small factory MCP server. It would expose run status, run logs, starting work from an issue, and config proposals as PRs. This is the main new code in every route.
- Route 1 (LibreChat or Open WebUI) calls Claude directly through the API. It does not run the factory's Claude Code sandboxes. It can reach the factory only through the tools you expose. That is enough for "ask about runs" and "start work". Full agent runs stay in the pipeline.
- Route 2 keeps one login, one visual system and one place for tool approvals. A separate app adds a second login unless you wire SSO, and a second database.
- Recommendation (reversible): embed assistant-ui for New Chat. If you want LibreChat's Agent Builder and per-user MCP right away, run LibreChat as a separate container instead.

### Gaps

- Footprint of LibreChat and Open WebUI (compose files and services) was not read.
- AI SDK and assistant-ui support for Anthropic models was not checked on a primary page.

## Is embedding a chat component simpler than running a separate chat app?

### Takeaway

Embedding is simpler once the dashboard already has login and screens. A separate app is simpler only for the first chat. Among embeddable options, assistant-ui is the best-documented MIT choice in this set. CopilotKit is the other MIT option, but its README was not read.

### Cited Findings

- assistant-ui is an MIT React library. Core primitives include `Thread`, `Composer`, `ThreadList` and `makeAssistantToolUI`. The CLI copies the `Thread` component into your project. An optional managed Assistant Cloud stores thread history. — [assistant-ui README](https://github.com/assistant-ui/assistant-ui)
- CopilotKit is MIT, about 38,760 stars, and describes itself as "The Frontend Stack for Agents & Generative UI" and the maker of AG-UI. — [GitHub API](https://api.github.com/repos/CopilotKit/CopilotKit) (README not read)
- The Vercel AI chatbot is an Apache-2.0 Next.js template you fork, not a component. Its LICENSE has no branding clause. — [LICENSE](https://raw.githubusercontent.com/vercel/chatbot/main/LICENSE); [GitHub API](https://api.github.com/repos/vercel/chatbot)
- LibreChat, Open WebUI, LobeHub, Onyx and claudecodeui run as self-hosted apps. AnythingLLM has an embeddable chat widget, but only in its Docker version. — [AnythingLLM README](https://github.com/Mintplex-Labs/anything-llm)
- Chainlit is archived on GitHub. Last push 2026-09-18. Do not build on it. — [GitHub API](https://api.github.com/repos/Chainlit/chainlit)

### Inferences

- Embedding puts New Chat, the MCP screen, Agents and Settings in one app with one login and one look.
- Use assistant-ui for the chat pane. Build the other screens as plain pages. This matches the BUILDABLE-ONLY rows in the matrix below.

### Gaps

- CopilotKit MCP support and React fit were not checked.
- The Vercel template's auth and settings were not checked.

## Which candidates provide an MCP management screen to reuse?

### Takeaway

Only LibreChat and Open WebUI have a verified MCP management screen. Both are whole apps, so neither screen can be lifted out as a component. Plan to build a small MCP screen yourself: list servers, show status, add a URL and auth, and set who can use it. Use the official MCP client SDK for the protocol part.

### Cited Findings

- LibreChat: "MCP Settings" panel lists servers with status. An "Add MCP" button appears for roles that allow it. Admins can hide servers and set who can use, create or share them. — [LibreChat MCP docs](https://www.librechat.ai/docs/features/mcp)
- Open WebUI: admin screen "External Tools" with a + button to add an MCP (Streamable HTTP) server. Admin-only. — [Open WebUI MCP docs](https://docs.openwebui.com/features/mcp) (search)
- claudecodeui (CloudCLI): MCP configuration is synced with `~/.claude`. Servers added in its UI appear in Claude Code right away. No add, edit or remove workflow is described. — [claudecodeui README](https://github.com/siteboon/claudecodeui)
- LobeHub: MCP servers are listed on a marketplace at lobehub.com/mcp. The README does not describe a client config screen. — [LobeHub README](https://github.com/lobehub/lobehub)
- AnythingLLM: lists "MCP-compatibility" as a feature. No transports or UI are described. — [AnythingLLM README](https://github.com/Mintplex-Labs/anything-llm)

### Inferences

- The LibreChat screen is the best model to copy: per-user state, status, role-based visibility, and an admin allow-list.
- The reusable part is the MCP client library, not a UI.

### Gaps

- The LibreChat MCP admin screen was read from the docs page only, not from a running instance.

## Screen-by-screen fit (matrix)

Eight candidates are compared. CopilotKit, Agno Agent UI, OpenCode and opcode are not in the table; see the candidate notes below.

| Screen | LibreChat | Open WebUI | LobeHub | AnythingLLM | Onyx | claudecodeui | assistant-ui | Vercel chatbot |
|---|---|---|---|---|---|---|---|---|
| New Chat | NATIVE | NATIVE | NATIVE | NATIVE | NATIVE | NATIVE (Claude Code sessions) | PLUGGABLE (component) | NATIVE (template you fork) |
| Inbox | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY (a) | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY |
| Runs | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY (a) | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY (b) | BUILDABLE-ONLY | BUILDABLE-ONLY |
| MCPs and apps | NATIVE | NATIVE (admin only) | PLUGGABLE? | PLUGGABLE? | PLUGGABLE | NATIVE (synced to `~/.claude`) | BUILDABLE-ONLY | BUILDABLE-ONLY |
| Secrets | BUILDABLE-ONLY (c) | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY |
| Agents | NATIVE | NATIVE? | NATIVE | NATIVE | NATIVE | PLUGGABLE? | BUILDABLE-ONLY | BUILDABLE-ONLY |
| Automations | BUILDABLE-ONLY? | BUILDABLE-ONLY? | NATIVE (Tasks) | NATIVE (cron tasks) | BUILDABLE-ONLY? | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY |
| Scorers | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY |
| Self-improvement | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY |
| Benchmarks | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY |
| Factory definition | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY | BUILDABLE-ONLY |
| Settings | NATIVE | NATIVE | NATIVE | NATIVE | NATIVE | NATIVE (Tools Settings) | BUILDABLE-ONLY | BUILDABLE-ONLY? |
| Current user | NATIVE | NATIVE? (SSO, search) | NATIVE | NATIVE (multi-user, Docker only) | NATIVE? (SSO, edition unconfirmed) | UNVERIFIED | BUILDABLE-ONLY | BUILDABLE-ONLY? |

Notes to the matrix:

- `?` means the category is a best guess. The primary page did not confirm it.
- (a) LobeHub "Tasks" tracks its own agent work and scheduled runs. It does not track factory runs. — [LobeHub README](https://github.com/lobehub/lobehub)
- (b) claudecodeui shows Claude Code session history on the host. It is not factory runs. — [claudecodeui README](https://github.com/siteboon/claudecodeui)
- (c) LibreChat stores per-user credentials for MCP servers. That is not a factory secrets screen. — [LibreChat MCP docs](https://www.librechat.ai/docs/features/mcp)

### Takeaway

Seven screens are BUILDABLE-ONLY in every candidate: Inbox, Runs, Secrets, Scorers, Self-improvement, Benchmarks and Factory definition. Footnotes (a) to (c) do not change those categories. No cell uses N/A. Automations is native only in LobeHub and AnythingLLM. Plan to build the factory screens yourself whichever chat UI you choose. Chat UIs cover New Chat, MCPs, Agents, Settings and user identity.

## Candidate facts: licence, footprint, MCP, agents, backend, approvals, auth, activity

Stars and last push are from the GitHub API on 2026-11-17.

### LibreChat

- Licence: MIT. 47,214 stars. Last push 2026-11-17. — [GitHub API](https://api.github.com/repos/danny-avila/LibreChat)
- Self-host footprint: not verified.
- MCP: yes, per user, Streamable HTTP and SSE from the UI, stdio via YAML. — [LibreChat MCP docs](https://www.librechat.ai/docs/features/mcp)
- Custom agents: yes, Agent Builder with an MCP tool library. — [LibreChat MCP docs](https://www.librechat.ai/docs/features/mcp)
- Custom backend: custom AI endpoints are configured in `librechat.yaml`. — [LibreChat YAML config](https://www.librechat.ai/docs/configuration/librechat_yaml) (search)
- Approval UI: unverified. The MCP docs describe status and OAuth sign-in, not per-call approval.
- Free SSO: OpenID Connect is a social login under `registration.socialLogins`. No paid tier was found in the pages seen. — [LibreChat OIDC docs](https://librechat.ai/docs/configuration/authentication/OAuth2-OIDC) (search)

### Open WebUI

- Licence: custom "Open WebUI License". Not the usual BSD-3 text. Clause 4 forbids removing or altering the "Open WebUI" branding, but this does not apply to deployments with at most 50 end users in any rolling 30-day period, or with written permission or an enterprise licence. Removing branding is a material breach otherwise. — [LICENSE](https://raw.githubusercontent.com/open-webui/open-webui/main/LICENSE)
- Inference: this is probably not an OSI-approved open-source licence. A single owner with a few users is outside clause 4's branding rule.
- Stars 158,903. Last push 2026-11-17. GitHub reports the licence as NOASSERTION. — [GitHub API](https://api.github.com/repos/open-webui/open-webui)
- Self-host footprint: not verified.
- MCP: Streamable HTTP only, admin-added, scoped by user or group. — [Open WebUI MCP docs](https://docs.openwebui.com/features/mcp) (search)
- Custom agents: unverified. The README did not cover custom models or assistants.
- Custom backend: OpenAI-compatible APIs are supported. Pipelines and Functions were not verified. — [Open WebUI README](https://github.com/open-webui/open-webui)
- Approval UI: unverified.
- Free SSO: the Open WebUI comparison page lists OIDC/OAuth SSO and SCIM 2.0 in the community edition, with RBAC and audit logging. — [Open WebUI vs LobeHub page](https://docs.openwebui.com/alternatives/lobehub) (search). Its Enterprise page says Terminals need an enterprise licence. — [Open WebUI enterprise](https://docs.openwebui.com/enterprise.md) (search)

### LobeHub (LobeChat)

- Licence: LobeHub Community License. Based on Apache 2.0 with added conditions. Commercial use is permitted. Building and distributing a derivative work requires a separate commercial licence. — [LICENSE](https://raw.githubusercontent.com/lobehub/lobehub/main/LICENSE)
- Inference: this is not an OSI-approved licence. Internal modified use is probably fine. Distributing a modified build needs a deal.
- Stars 85,691. Last push 2026-11-17. — [GitHub API](https://api.github.com/repos/lobehub/lobehub)
- Self-host footprint: heavy. Docker Compose runs PostgreSQL, Redis, RustFS (file storage), SearXNG and an agent gateway. — [LobeHub README](https://github.com/lobehub/lobehub)
- MCP: marketplace at lobehub.com/mcp. Client configuration not described. — [LobeHub README](https://github.com/lobehub/lobehub)
- Custom agents: yes. Agent Team and "Connect External Agents" (Claude Code and Codex named). — [LobeHub README](https://github.com/lobehub/lobehub)
- Custom backend: external agent connection is named but not described in the README.
- Approval UI: unverified.
- Auth: Better Auth with SSO providers such as Auth0. The README lists no enterprise-only features. — [LobeHub README](https://github.com/lobehub/lobehub)

### AnythingLLM

- Licence: MIT. Stars 68,358. Last push 2026-11-17. — [GitHub API](https://api.github.com/repos/Mintplex-Labs/anything-llm)
- Self-host footprint: Docker recommended. A bare-metal guide exists. — [AnythingLLM README](https://github.com/Mintplex-Labs/anything-llm)
- MCP: "MCP-compatibility" listed. Transports and UI not described. — [AnythingLLM README](https://github.com/Mintplex-Labs/anything-llm)
- Custom agents: no-code agent builder and custom AI agents. Scheduled tasks run on cron. — [AnythingLLM README](https://github.com/Mintplex-Labs/anything-llm)
- Custom backend: unverified.
- Approval UI: unverified.
- Auth: multi-user is Docker-only. SSO, OIDC and SAML are not mentioned. — [AnythingLLM README](https://github.com/Mintplex-Labs/anything-llm)

### Onyx

- Licence: split. Code outside `ee` directories is MIT. Code in `ee` directories is under the Onyx Enterprise License. — [LICENSE](https://raw.githubusercontent.com/onyx-dot-app/onyx/main/LICENSE)
- Stars 33,433. Last push 2026-11-17. GitHub reports NOASSERTION. — [GitHub API](https://api.github.com/repos/onyx-dot-app/onyx)
- Self-host footprint: standard edition runs an index, background workers, model inference servers, Redis and MinIO. "Onyx Lite" runs under 1 GB but cannot index documents. — [Onyx README](https://github.com/onyx-dot-app/onyx)
- MCP: Onyx is an MCP server for Claude Code and other clients. Attaching outside MCP servers is not documented. — [Onyx README](https://github.com/onyx-dot-app/onyx)
- Custom agents: yes, with knowledge, instructions and actions. RBAC is in the enterprise section. — [Onyx README](https://github.com/onyx-dot-app/onyx)
- Approval UI: unverified.
- Auth: SSO (Google OAuth, OIDC, SAML) is listed under the enterprise heading. Edition not confirmed. — [Onyx README](https://github.com/onyx-dot-app/onyx)

### claudecodeui (CloudCLI)

- Licence: AGPL-3.0. Stars 14,660. Last push 2026-11-16. — [GitHub API](https://api.github.com/repos/siteboon/claudecodeui)
- What it is: a web UI for Claude Code sessions on the host (also Cursor CLI, Codex and OpenCode). Chat, sessions and a shell terminal. — [claudecodeui README](https://github.com/siteboon/claudecodeui)
- Self-host footprint: light. `npx` or global install. Node 22 or newer. Port 3001. — [claudecodeui README](https://github.com/siteboon/claudecodeui)
- MCP: synced with `~/.claude`. — [claudecodeui README](https://github.com/siteboon/claudecodeui)
- Tool permissions: all tools disabled by default. Enable them in Tools Settings. No per-action approval prompt is described. — [claudecodeui README](https://github.com/siteboon/claudecodeui)
- Custom agents: not mentioned.
- Auth: not documented. No multi-user mode described. — [claudecodeui README](https://github.com/siteboon/claudecodeui)
- Claude use: runs the Claude Code binary. Anthropic's text permits an end user to sign in to the unmodified binary with their own subscription. — [Anthropic legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
- Inference: AGPL network copyleft is probably low risk for internal single-owner use. Check it if you ever offer a modified copy to other users. Not legal advice.

### assistant-ui

- Licence: MIT. Stars 13,287. Last push 2026-11-17. — [GitHub API](https://api.github.com/repos/assistant-ui/assistant-ui)
- Type: React component library. Self-host footprint: npm packages in your app. Assistant Cloud is optional.
- MCP: not mentioned.
- Backends: Vercel AI SDK (`useChatRuntime`), LangGraph, AG-UI, A2A, Google ADK, OpenCode, custom data-stream. No dedicated Anthropic backend package. — [assistant-ui README](https://github.com/assistant-ui/assistant-ui)
- Approval UI: inline human approvals and tool UI via `makeAssistantToolUI`. — [assistant-ui README](https://github.com/assistant-ui/assistant-ui)
- Auth: none. You bring your own.

### CopilotKit

- Licence: MIT. Stars 38,760. Last push 2026-11-17. — [GitHub API](https://api.github.com/repos/CopilotKit/CopilotKit)
- README not read. MCP, approvals and backend features unverified.

### Vercel AI chatbot template

- Licence: Apache-2.0. No branding clause. — [LICENSE](https://raw.githubusercontent.com/vercel/chatbot/main/LICENSE)
- Stars 21,059. Last push 2026-11-03. — [GitHub API](https://api.github.com/repos/vercel/chatbot)
- Type: Next.js template to fork. Feature list, MCP and auth not read.

### OpenCode (sst/opencode)

- Licence: MIT. Stars 227,457. Last push 2026-11-17. — [GitHub API](https://api.github.com/repos/sst/opencode)
- Description: "The open source coding agent." Web UI, agent definitions and MCP not verified this session.
- Claude login: secondary sources say OpenCode removed its built-in Claude Pro/Max login in March 2026 after a legal request from Anthropic. Dates differ across sources. — [Secondary report](https://timetobuildbob.github.io/blog/why-anthropic-sent-a-cease-and-desist-to-opencode-and-what-it-means-for-agents) (not primary). Use an API key with OpenCode.

### opcode

- Licence: AGPL-3.0. Stars 22,450. Last push 2026-11-06. — [GitHub API](https://api.github.com/repos/winfunc/opcode)
- Description: "A powerful GUI app and Toolkit for Claude Code." Desktop-style GUI, not a self-hosted web dashboard. Not read further.

### Agno Agent UI

- Licence: MIT. Next.js and Tailwind. Connects to an AgentOS backend (default `localhost:7777`). Tool calls are rendered. MCP and approvals not mentioned. Fits only if the backend is Agno. — [agno-agi/agent-ui README](https://github.com/agno-agi/agent-ui)

### Chainlit

- Licence: Apache-2.0. Archived. Last push 2026-09-18. Stars 12,504. — [GitHub API](https://api.github.com/repos/Chainlit/chainlit)
- Do not use an archived repo for a new build. Reason for archiving not checked.

## Claude subscription constraint

### Takeaway

Any chat UI that calls Claude for users must use an Anthropic API key, not a Claude Free, Pro or Max login. Anthropic says developers building products, including with the Agent SDK, should use API keys. The same text lets an end user sign in to the unmodified Claude Code binary with their own subscription. Check the factory's own Agent SDK use before relying on subscription auth.

### Cited Findings

- "Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider." — [Anthropic legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
- "Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users." — [Anthropic legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
- An end user may still sign in "to the unmodified Claude Code binary with their own Claude subscription." — [Anthropic legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
- Press coverage on 2026-02-20 reports Anthropic telling users they may not use third-party harnesses with Claude subscriptions. Article not read. — [The Register](https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access) (search)
- Secondary sources report a later partial change in May 2026, with an "Agent SDK credit" metered at API prices. One blog only. — unverified

### Inferences

- Route 1 and Route 2 must both use API keys for Claude. Cost scales with usage. Not estimated here.
- The factory's own pipeline should be checked against the "products ... Agent SDK" sentence.

### Gaps

- Whether the factory counts as a "product" under that text needs Anthropic's answer. Not legal advice.
- The May 2026 Agent SDK credit change rests on one secondary source.

## Gaps across the whole note

- Approval UI is verified only for assistant-ui (inline approvals) and claudecodeui (tool settings, no approvals). The other candidates are unverified.
- Self-host footprint is verified only for LobeHub, Onyx, AnythingLLM and claudecodeui.
- Open WebUI OIDC and SCIM are from a search summary. The OIDC docs page returned 404 when fetched.
- LibreChat OIDC is from search snippets. Its docs page returned 404 when fetched.
- Not researched: Dify, NextChat, Jan, Cherry Studio, Hugging Face chat-ui, Letta, Goose, Happy. Add them if the shortlist needs more options.
- Research used more tool calls than the usual budget, because the candidate list and screen matrix were broad.
