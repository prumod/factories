# Generative UI frameworks for the factory dashboard

Snapshot date: 2026-11-17. Star counts and last-push dates come from GitHub API responses fetched in this pass. Licences come from the API, the README or the LICENSE file, as noted. Items marked "unverified" were not checked against a primary source. Items marked "search snippet" come from search results I did not open. This pass used about 35 tool calls, above the 15-call guideline, because the candidate list is wide. Gaps under each question list what remains open.

Correction to the earlier pass: it treated generative UI as "generate screens at runtime." The useful case is narrower. The model picks among components we already own, inside a fixed screen. Two places fit: the New Chat answer, and an agent-built ad hoc report.

## Q1. Which frameworks let the LLM render our own components with typed props, without lock-in?

### Takeaway
Five options let the model pick our own React components with typed props and avoid hosted lock-in: json-render (Apache-2.0), OpenUI react-lang (MIT), A2UI (Apache-2.0, a protocol), assistant-ui tool UIs (MIT), and plain AI SDK tool parts (no extra framework). CopilotKit's `useComponent` works the same way, but it brings its own runtime. Tambo has the same shape, but its hosted backend has shut down, so using it now means running a second backend. If we ever need LLM-composed layouts, json-render is the best off-the-shelf fit. Single-card answers need no framework.

### Cited Findings

**json-render (Vercel Labs)**
- Licence: Apache-2.0. 19,748 stars; last push 2026-11-16 ([GitHub API](https://api.github.com/repos/vercel-labs/json-render)).
- Open vs hosted: packages install from npm and demos run locally. The README names no required hosted service ([README](https://github.com/vercel-labs/json-render)).
- Mechanism: `defineCatalog` declares components with Zod `props` and descriptions. The model emits a flat spec (a `root` ID and an `elements` map). `createSpecStreamCompiler` handles partial streamed output ([README](https://github.com/vercel-labs/json-render)).
- Own components: `defineRegistry(catalog, { components })`. Render functions receive `props`, `children` and `emit`. A `shadcn` kit of 36 prebuilt components is optional ([README](https://github.com/vercel-labs/json-render)).
- Claude: the chat example uses `anthropic/claude-haiku-4.5` through AI SDK `streamText`. No other providers are listed ([README](https://github.com/vercel-labs/json-render)).
- Maturity: secondary sources put the launch in January 2026. An [InfoQ news item](https://www.infoq.com/news/2026/03/vercel-json-render) is dated March 2026 (search snippet). The GitHub page showed no release list. A secondary skill site claims about 200 releases at an earlier star count ([search snippet](https://skills.sh/yonatangross/skillforge-claude-plugin/json-render-catalog)). This conflict is unresolved.

**OpenUI (thesysdev), with C1 and Crayon**
- Licence: MIT ([README](https://github.com/thesysdev/openui); [GitHub API](https://api.github.com/repos/thesysdev/openui)). 15,297 stars; last push 2026-11-17.
- Open vs hosted: the repo holds OpenUI Lang and runtimes for React, Vue, Svelte and Angular. C1 is the hosted API. Its pricing: Free at $0 with 3K calls per month and your own LLM key; Build at $49 per month for 25K calls; Grow at $499 per month for 500K calls; Scale is custom and includes self-hosting or VPC deployment ([Thesys pricing](https://www.thesys.dev/pricing)). That page shows no effective date. The OpenUI README does not require C1 ([README](https://github.com/thesysdev/openui)).
- Mechanism: define a component library, generate a system prompt from it, stream OpenUI Lang from the model, and render progressively ([README](https://github.com/thesysdev/openui)). The model must learn a second language, OpenUI Lang.
- Own components: Zod-typed props, and output restricted to registered components ([README](https://github.com/thesysdev/openui)). I did not read the exact component-definition API.
- Claude: the README names no model providers ([README](https://github.com/thesysdev/openui)).
- Maturity: disputed. A DEV.co profile dated July 2026 says no versioned releases exist yet ([DEV.co](https://dev.co/ai/frameworks/openui), secondary). An ibl.ai post says OpenUI Lang 1.0 shipped on 2026-10-12 for the language core and React runtime only ([ibl.ai](https://ibl.ai/blog/openui-lang-1-0-what-shipped-version-coupling.md), secondary, unverified). The README's "up to 67% fewer tokens than JSON" is the vendor's own benchmark ([README](https://github.com/thesysdev/openui)).
- Crayon: the URL [thesysdev/crayon](https://github.com/thesysdev/crayon) returned OpenUI README content with no `@crayonai` packages. Thesys's own [llms.txt](https://www.thesys.dev/llms.txt) describes Crayon as MIT (secondary). Treat Crayon as superseded by the `@openuidev/*` packages until verified.

**Tambo (tambo-ai)**
- Licence: MIT, with the `apps/api` backend under Apache-2.0 ([README](https://github.com/tambo-ai/tambo)). 11,221 stars; last push 2026-11-16 ([GitHub API](https://api.github.com/repos/tambo-ai/tambo)).
- Hosted: Tambo Cloud is shutting down. The guide says "the hosted API stops responding after October 31, 2026," and "user data is deleted November 30, 2026" ([SELF-HOSTING.md](https://github.com/tambo-ai/tambo/blob/main/SELF-HOSTING.md)). I did not call the hosted API. Self-hosting needs Docker Compose with three containers: a Next.js dashboard, a NestJS API and PostgreSQL 17, plus an LLM key ([SELF-HOSTING.md](https://github.com/tambo-ai/tambo/blob/main/SELF-HOSTING.md)).
- Mechanism: `TamboProvider` takes `components` entries with `name`, `description`, `component` and a Zod `propsSchema`. Generative components render once per reply. Interactable components stay on screen and update ([README](https://github.com/tambo-ai/tambo)).
- Own components: yes, as above. Claude: Anthropic is listed among bring-your-own-key providers ([README](https://github.com/tambo-ai/tambo)). MCP is supported ([README](https://github.com/tambo-ai/tambo)).
- Fit: Tambo runs the conversation loop itself. That duplicates the Claude Agent SDK loop in our factory.

**A2UI (Google, now a2ui-project/a2ui)**
- Licence: Apache-2.0 ([repo](https://github.com/a2ui-project/a2ui)). 17,540 stars; last push 2026-11-17. The API call for `google/A2UI` returned the `a2ui-project/a2ui` repo ([GitHub API](https://api.github.com/repos/google/A2UI)).
- Spec: A2UI v1.0, status "Current," last updated 2026-06-08 ([spec](https://a2ui.org/specification/v1.0-a2ui/)). The repo roadmap lists a protocol v1.1 under requirements gathering ([repo](https://github.com/a2ui-project/a2ui)).
- Messages from agent to renderer: `createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`, plus `callRendererFunction` and `agentFunctionResponse` ([spec](https://a2ui.org/specification/v1.0-a2ui/)). The renderer sends `action` messages back when a user acts on a component ([spec](https://a2ui.org/specification/v1.0-a2ui/)).
- Own components: the renderer advertises the catalogs it supports, and agents can place only components in those catalogs. Custom catalogs are supported ([spec](https://a2ui.org/specification/v1.0-a2ui/)).
- Renderers: React (`@a2ui/react`), Angular, Lit, Flutter and SwiftUI ([repo](https://github.com/a2ui-project/a2ui)).
- Claude: the site names no LLM or agent framework ([a2ui.org](https://a2ui.org/)). Claude Agent SDK support is unverified.
- Launch: Google's developer blog introduced A2UI on 2025-12-15 ([Google blog](https://developers.googleblog.com/introducing-a2ui-an-open-project-for-agent-driven-interfaces/), search snippet).
- Fit: a wire protocol between an agent and renderers. It adds a second protocol to our stack.

**CopilotKit and AG-UI**
- CopilotKit: MIT. 38,760 stars; last push 2026-11-17 ([GitHub API](https://api.github.com/repos/CopilotKit/CopilotKit)).
- AG-UI: MIT. 19,767 stars; last push 2026-11-17. Described as "the Agent-User Interaction Protocol" ([GitHub API](https://api.github.com/repos/ag-ui-protocol/ag-ui)).
- Mechanism: `useComponent` registers a React component the agent can call as a tool, for example `render_bar_chart`. `useRenderToolCall` gives finer placement control ([CopilotKit docs](https://docs.copilotkit.ai/google-adk/generative-ui/tool-based), search snippet).
- Coupling: CopilotKit is a runtime between the frontend and the agent. LangChain's docs describe it as a "heavier chat runtime" ([LangChain docs](https://docs.langchain.com/oss/javascript/langchain/frontend/integrations/overview), search snippet).
- Claude: not verified.
- Fit: AG-UI could serve as the event protocol without adopting the full CopilotKit runtime. I did not check whether an AG-UI adapter exists for the Claude Agent SDK.

**assistant-ui and tool-ui**
- Licence: MIT. 13,288 stars; last push 2026-11-17 ([GitHub API](https://api.github.com/repos/assistant-ui/assistant-ui)).
- Mechanism: `makeAssistantToolUI({ toolName, render })`. The render function receives `args`, `result` and `status`. The helper renders nothing itself, and the tool runs where it is defined ([assistant-ui docs](https://www.assistant-ui.com/docs/copilots/make-assistant-tool-ui.mdx), search snippet). The official parameter table did not render in my fetch.
- Companion: tool-ui provides copy-in React components for tool calls, installed through a shadcn registry ([tool-ui](https://github.com/assistant-ui/tool-ui), search snippet).
- Claude: unverified. The library documents runtimes for LangGraph and other backends ([assistant-ui LangGraph docs](https://www.assistant-ui.com/docs/runtimes/langgraph/generative-ui.md), search snippet). I did not check whether a custom runtime for the Claude Agent SDK is supported.
- Fit: the best candidate for the chat shell and the tool-to-card map in one MIT library. It also matches the copy-in model.

**Vercel AI SDK tool parts (no extra framework)**
- Pattern covered in Q2. Licence and Anthropic provider support were not checked in this pass.
- Recommended path for former RSC UI: `streamText` on the server and `useChat` on the client ([AI SDK RSC-to-UI guide](https://ai-sdk.dev/v5/docs/ai-sdk-rsc/migrating-to-ui), search snippet).

**hashbrown**
- Licence: the LICENSE file reads MIT ([LICENSE](https://github.com/liveloveapp/hashbrown/blob/main/LICENSE)). The GitHub API reports `NOASSERTION` ([GitHub API](https://api.github.com/repos/liveloveapp/hashbrown)).
- 733 stars; last push 2026-11-13. The latest blog post in search results is v0.5.0, dated 2026-07-09 ([hashbrown blog](https://hashbrown.dev/blog/2026-07-09-hashbrown-v-0-5-0), search snippet).
- Angular and React, headless. The Skillet schema streams arrays, objects and strings. `exposeComponent` exposes your own components ([hashbrown React components docs](https://hashbrown.dev/docs/react/concept/components), search snippet).
- Mechanism that matters for us: hashbrown includes a JavaScript runtime that runs LLM-generated code in the browser ([hashbrown React intro](https://hashbrown.dev/docs/react/start/intro), search snippet). Its LICENSE page lists QuickJS among bundled third-party components ([LICENSE](https://github.com/liveloveapp/hashbrown/blob/main/LICENSE)).
- Fit: avoid for this dashboard.

**llm-ui (richardgill)**
- Licence: MIT. 1,749 stars; last push 2026-09-29. Description: "The React library for LLMs" ([GitHub API](https://api.github.com/repos/llm-ui-kit/llm-ui), which resolved to richardgill/llm-ui).
- Not evaluated beyond metadata.

**MCP Apps (ext-apps spec and SDK) and mcp-ui**
- ext-apps: Apache-2.0. The README labels spec version 2026-01-26 "Stable" ([repo](https://github.com/modelcontextprotocol/ext-apps)).
- Hosts: the MCP extension page lists Claude, Claude Desktop, VS Code GitHub Copilot, Microsoft 365 Copilot, Goose, Postman, MCPJam and Archestra.AI ([MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)). Anthropic's help article covers interactive connectors in Claude, Cowork, Claude Desktop and the mobile apps ([support article](https://support.claude.com/en/articles/13454812), search snippet).
- Mechanism: a tool's `_meta.ui.resourceUri` points to a `ui://` resource. The host renders that HTML in a sandboxed iframe ([MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)).
- Our components: not used directly. The apps are HTML bundles served by an MCP server. For our dashboard to show them, our dashboard must be the host, using `@mcp-ui/client` React components or the ext-apps App Bridge ([MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)).
- mcp-ui: Apache-2.0. 5,266 stars; last push 2026-09-16 ([GitHub API](https://api.github.com/repos/MCP-UI-Org/mcp-ui)).
- Unverified: a third-party guide says Claude Code does not render MCP Apps ([mcpbundles guide](https://www.mcpbundles.com/guides/mcp-apps-host-compatibility), search snippet).
- Fit: relevant only if the factory should show cards inside Claude's own app. Not needed for our New Chat.

**OpenAI Apps SDK UI (@openai/apps-sdk-ui)**
- Licence: MIT ([GitHub](https://github.com/openai/apps-sdk-ui), search snippet). Requires React 18 or 19 and Tailwind 4. Built on Radix UI (search snippet).
- A design system for apps in ChatGPT, not a generative UI engine. Version reports disagree (0.2.1 and 0.2.2).
- Fit: not a runtime for us. Possibly a design reference.

**LangGraph generative UI**
- A LangGraph node emits UI with `push_ui_message` (Python) or `typedUi().push()` (TypeScript). The prerequisites are LangSmith, Agent Server and `useStream()` ([LangChain docs](https://docs.langchain.com/langsmith/generative-ui-react.md), search snippet).
- Fit: tied to LangGraph and LangSmith. We do not use LangGraph. Licence and self-hosting were not checked.

### Inferences
- The typed contract can be just a schema (Zod or JSON Schema) shared by the agent's tools and our React components. No framework is needed to hold that contract.
- Declarative catalog frameworks (json-render, OpenUI, A2UI) pay off when the model composes layouts from many components. For single-card answers, they add a catalog and spec layer on top of tool calls.
- A framework that owns the conversation loop duplicates ours. Tambo, the CopilotKit runtime and LangGraph do this. json-render, A2UI and assistant-ui define only the UI side, so they fit the Claude Agent SDK better. This is my inference and is not tested.
- Tambo shows the lock-in risk. A hosted backend can close. Any framework we adopt should let us self-host it or remove it without rewriting our components.

### Gaps
- json-render release history conflicts between the GitHub page (no releases shown) and a secondary source (about 200 releases).
- AG-UI, AI SDK and assistant-ui adapters for the Claude Agent SDK were not checked.
- AI SDK licence and Anthropic provider support were not checked.
- OpenUI's React component-definition API was not read. The README summary says only "Zod props."
- llm-ui and LangGraph were not evaluated beyond metadata.

## Q2. Is "tool call result to our component" enough?

### Takeaway
Yes, for the New Chat and single-card answers. Each tool the agent may call returns a typed result. The chat maps the tool name to one of our components. A framework adds value only when the model must place several components in one message, when partial props must stream into a component, or when we need a chat shell. The real work is the adapter from the Claude Agent SDK event stream to the chat UI, not the generative UI layer.

### Cited Findings
- AI SDK v5 pattern: `useChat` exposes message `parts`. A tool part has type `tool-<toolName>`. The client switches on `part.state` (`input-available`, `output-available`, `output-error`) and renders `<Weather {...part.output} />` ([AI SDK docs](https://ai-sdk.dev/docs/ai-sdk-ui/generative-user-interfaces)).
- AI SDK RSC: the RSC package was split out and labelled experimental. The RSC-to-UI guide advises against it for stable production, citing remounting and flicker ([RSC migration guide](https://ai-sdk.dev/v5/docs/ai-sdk-rsc/migrating-to-ui), search snippet). The `streamUI` removal could not be confirmed from the snippets.
- assistant-ui: `makeAssistantToolUI({ toolName, render })` binds a component to a tool name. The render function receives `args`, `result` and `status` ([assistant-ui docs](https://www.assistant-ui.com/docs/copilots/make-assistant-tool-ui.mdx), search snippet).
- CopilotKit `useComponent`: the agent calls a named tool, and the registered React component renders the result ([CopilotKit docs](https://docs.copilotkit.ai/google-adk/generative-ui/tool-based), search snippet).
- Tambo: generative components render once per reply. Interactable components persist and update ([README](https://github.com/tambo-ai/tambo)).

### Inferences
Sketch for the New Chat, version 1. The agent may call only these tools:
- `get_run(id)` returns `{ runId, status, failedStep, error }`, rendered as `RunCard`.
- `get_run_diff(id)` returns `{ files: [...] }`, rendered as `DiffView`.
- `get_scores(runIds)` returns `{ series: [...] }`, rendered as `ScoreChart`.
- `list_runs(filter)` returns rows, rendered as `RunTable` with links to run detail.

Each tool has one Zod schema, shared by server and client. The client maps tool names to components. An unknown tool name renders as plain text. For streaming, show a skeleton in the `input-available` state, the component in `output-available`, and an error in `output-error`. The AI SDK page lists these states.

Adding a framework would not remove the adapter work. The mapping is one file plus one schema file per tool.

### Gaps
- How the Claude Agent SDK streams tool results to a browser was not checked. The adapter estimate is my design inference.
- The AI SDK page does not mention an `input-streaming` state, so partial-input rendering for typed tool parts is unconfirmed.

## Q3. Where does generative UI add value in the dashboard, and where is it overengineering?

### Takeaway
Value is highest in the New Chat, where answers become cards, and in an agent-built ad hoc report on Self-improvement. Keep Factory definition, Settings and Agents as deterministic forms. Generative layout there would make configuration changes harder to audit.

### Cited Findings
- Thesys hosted pricing: the free tier covers 3K calls per month, and higher tiers are paid. Self-hosting appears only on the custom Scale tier ([Thesys pricing](https://www.thesys.dev/pricing)).
- OpenUI is described as targeting "data-heavy dashboards and reports through a declarative DSL" ([LangChain docs](https://docs.langchain.com/oss/python/langchain/frontend/integrations/openui), search snippet). That supports the ad hoc report case.
- json-render: "You set the guardrails, AI generates within them" ([json-render README](https://github.com/vercel-labs/json-render)).

Screen-by-screen assessment (my inference, not sourced):
- **New Chat, high value.** Answers become tool-to-card results, as in Q2.
- **Runs and run detail, medium value.** Keep the screen fixed. Add an "explain this failure" panel that reuses the same tool-to-card map (RunCard, DiffView, log excerpt). No runtime layout is needed.
- **Self-improvement, high value for ad hoc reports.** The model emits a JSON report of typed blocks (chart, table, metric, text, diff). Store the report in Postgres and re-render from the stored JSON. A homegrown block schema of 3 to 5 types is enough to start.
- **Scorers, medium-low value.** Use a fixed ScoreChart and table. "Why did this score drop?" goes through the New Chat tools.
- **Inbox, low value.** A fixed list, with any triage summary as text.
- **Agents, low value.** Fixed status views and forms.
- **Factory definition, overengineering and risky.** Configuration edits should be deterministic forms with schema validation, so each change is explicit and reviewable.
- **Settings, no generative UI.**

### Inferences
- Generative UI pays off when the set of questions is open and the set of components is closed. The New Chat and ad hoc reports fit that. Fixed forms do not.
- For one owner and a small component set, a homegrown registry (a Zod map from tool or block name to component) covers the need. Move to json-render when the registry needs catalog prompts, streaming and validation features that we would otherwise rebuild.
- Recommended order:
  1. Tool-to-card in the New Chat.
  2. Reuse the same map in run detail.
  3. Ad hoc report blocks in Self-improvement, only if the owner asks for them.
- Do not adopt a framework now. If step 3 starts, spike json-render first and OpenUI second, using our own components and a real report.

### Gaps
- The value ranking is inferred from the screen list. It is not measured against the questions the owner actually asks.
- No prototype or test of any option against factory data was run.

## Q4. What are the security risks of LLM-controlled UI and prompt injection?

### Takeaway
Treat model output as data, not as UI code. The model should pick a registered component and pass props, and our code should validate them. Options that let the model write HTML or JavaScript that runs in our origin add risk we should not take. The main risk for this factory is data. Run logs and issue text come from outside, and injected instructions there can steer the model toward a link, a button or a tool call.

### Cited Findings
- OWASP LLM05: "Improper Output Handling refers specifically to insufficient validation, sanitization, and handling of the outputs." Prevention measures include a zero-trust approach to model output, context-aware encoding, and strict Content Security Policies ([OWASP LLM05](https://genai.owasp.org/llmrisk/llm052025-improper-output-handling/)).
- A2UI: the agent streams "declarative JSON data ... never executable code," and agents place only components the host registered ([A2UI site](https://a2ui.org/)). Function calls require user activation, which the renderer enforces at runtime. The data model is sent only to the agent that created the surface ([A2UI spec](https://a2ui.org/specification/v1.0-a2ui/)). The spec has no dedicated security section, so these statements come from its function-call and envelope sections.
- json-render: the AI can use only catalog components and actions. Custom functions and action handlers run with the app's own permissions. The README gives no threat model ([README](https://github.com/vercel-labs/json-render)).
- MCP Apps: apps run in a sandboxed iframe. The host controls which tools an app may call and can disable capabilities such as `sendOpenLink`. Apps can request extra permissions and CSP origins ([MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)).
- hashbrown: runs LLM-generated code in a browser JavaScript runtime ([hashbrown React intro](https://hashbrown.dev/docs/react/start/intro), search snippet).
- CopilotKit: an open-ended pattern has the agent generate HTML or SVG rendered in sandboxed iframes ([CopilotKit README](https://cdn.jsdelivr.net/gh/copilotkit/copilotkit@main/README.md), search snippet).

### Inferences
Rules for our dashboard:
1. The model emits a registry name and a props object only. Validate with Zod on the server and again before rendering. Unknown names render nothing.
2. Never render model text as HTML. Use plain text or Markdown with raw HTML off. Do not render images from model output, since an image URL can leak data through the request it makes. Allow links only to hosts on an allowlist.
3. A model-proposed action (retry, approve, merge) shows as a button. The user confirms it. The server enforces permissions on its own. No action runs from model output alone.
4. The New Chat agent gets read-only tools by default. Write tools sit behind a separate permission.
5. The dashboard CSP forbids inline script and restricts connect and image sources.
6. Logs and issue text are data. Quote them in the prompt. No log text should choose a tool directly.

Rules 2 and 5 apply the OWASP LLM05 guidance to this dashboard. This is my inference from that guidance.

### Gaps
- The OWASP page links an article titled "Markdown images can steal your chat data." I did not read it, so the exfiltration claim is unverified.
- json-render and OpenUI have no published threat model. Their security claims come from README summaries.
- No prompt-injection test was run against any option.
