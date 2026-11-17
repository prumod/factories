# In-app LLM components for the factory dashboard

Research date: 2026-11-17.

How to read this file:
- **Cited Findings** are facts with a source. "fetched" means the page was read this session. "search summary" means the fact came from a search-result summary that I did not open.
- **Inferences** are my recommendations, based on the findings.
- **Gaps** are claims I did not verify or topics I did not search.
- Claude API facts come from the bundled `claude-api` skill, not from live docs. Its model table is dated 2026-11-03.

---

## Key Question 1: Which libraries give in-app LLM components, and what are their licence, packaging, coupling and maturity?

### Takeaway
Two candidates are free, MIT-licensed, and pushed today: CopilotKit and assistant-ui. Both are built around chat and agent-driven UI. Hashbrown, Vercel AI SDK, cmdk and monacopilot each cover one narrow piece. Tiptap AI is paid. BlockNote AI is copyleft, and closed-source use needs a paid licence.

### Cited Findings

#### CopilotKit
- MIT licence. 38,760 GitHub stars. Last push 2026-11-17. Not archived. Describes itself as "The Frontend Stack for Agents & Generative UI" and "Makers of the AG-UI Protocol" (fetched: [GitHub API](https://api.github.com/repos/CopilotKit/CopilotKit)).
- `useCopilotReadable` gives the copilot app state as a `description` and a `value`. A `parentId` nests the context (search summary: [v1 reference](https://docs.copilotkit.ai/reference/v1/hooks/useCopilotReadable)).
- `useFrontendTool` in v1 still works. The docs recommend v2 from `@copilotkit/react-core/v2`, which takes Zod schemas and an optional render function (search summary: [v1 reference](https://docs.copilotkit.ai/reference/v1/hooks/useFrontendTool)).
- `CopilotTextarea` is a drop-in `<textarea>` with autocomplete and AI insert and edit. It is imported from `@copilotkit/react-textarea` (search summary). The only page I found is a Vercel preview, not the main docs: [CopilotTextarea](https://docs-wa0acerf5-copilot-kit.vercel.app/reference/components/CopilotTextarea).
- A jsDelivr path in the search results names `@copilotkit/react-core@1.56.5`. I did not check npm for the latest version.

#### assistant-ui
- MIT licence. 13,288 GitHub stars. Last push 2026-11-17. Not archived. Described as "Typescript/React Library for AI Chat" (fetched: [GitHub API](https://api.github.com/repos/assistant-ui/assistant-ui)).
- `makeAssistantToolUI` renders UI for a tool that is defined elsewhere, such as a backend, an MCP server or LangGraph. `makeAssistantTool` registers client-side tools. The search summary says both are now marked deprecated in favour of a `Tools()` API (search summary: [Tools guide](https://www.assistant-ui.com/docs/guides/Tools)). That is churn risk.

#### Hashbrown
- Open-source headless TypeScript framework for generative UI in React and Angular. "The framework API owns browser state and rendering." Model calls go through a provider adapter to your server endpoint, and provider credentials stay on the server. Anthropic is listed as a provider (fetched: [Overview](https://hashbrown.dev/docs/react/start/overview)).
- Repository: https://github.com/liveloveapp/hashbrown (named on the overview page). The overview page does not state a licence.
- Hooks named on the overview page: `useUiChat`, `useChat`, `useStructuredChat`, `useCompletion`, `useStructuredCompletion`, `useUiCompletion`, `useDecision`, `useUiDecision`. `useTool` and UI Kits appear on other pages. Per the search summary, v0.5.0 with UI Kits is dated 2026-07-09 ([post](https://hashbrown.dev/blog/2026-07-09-hashbrown-v-0-5-0)).
- Stars and last push: not checked.

#### Vercel AI SDK, `useObject`
- Import from `@ai-sdk/react`. Options: `api` (the endpoint) and `schema` (Zod, ideally shared by client and server). Returns `object` (partial, fills while streaming), `submit`, `isLoading`, `error` and `stop`. Callbacks: `onFinish` (the object is `undefined` if validation fails) and `onError` (fetched: [Object generation](https://ai-sdk.dev/docs/ai-sdk-ui/object-generation)).
- Server side uses `streamText` with `Output.object({ schema })` from `ai`, returned with `createTextStreamResponse`. `Output.choice` covers classification (fetched: same page).
- The page does not state a package version or whether the hook is stable. A DEV post in the search results uses `experimental_useObject`, an older name. Use the current docs.
- Licence: not checked.

#### Tiptap
- The editor is MIT and free (fetched: [Pricing](https://tiptap.dev/pricing)).
- Paid items are platform features and cloud documents. Official prices: Start $59/mo or $49/mo annual (500 cloud docs); Team $179/$149 (5,000); Business $1,199/$999 (50,000); Enterprise custom. An extra developer seat costs $49 monthly or $39 annual (same page). Third-party sites quote other numbers, so use the official page.
- AI Toolkit: "Pricing is custom; contact sales." The licence terms are not stated. It lets AI agents edit documents, show suggestions for review, and compare documents (same page).
- The in-line AI extension appears in every plan. The page does not say whether it needs Tiptap's backend (same page).

#### BlockNote
- The official AI page says the `xl-` packages are "fully open source, but released under a copyleft license." Closed-source or proprietary products need a commercial licence, which comes with the Business subscription. The page gives no prices (fetched: [BlockNote AI](https://www.blocknotejs.org/docs/features/ai)).
- The exact licence name conflicts. The search summary says GPL-3.0, from the [XL commercial licence page](https://www.blocknotejs.org/legal/blocknote-xl-commercial-license), which I did not open. A third-party PR says AGPL: [suitenumerique/docs#1016](https://github.com/suitenumerique/docs/pull/1016). Read the LICENSE file in the installed package.
- No BlockNote-hosted backend is required. You can use your own infrastructure or a hosted LLM API directly (fetched: [BlockNote AI](https://www.blocknotejs.org/docs/features/ai)).
- The core editor is MPL-2.0 according to mirror READMEs (search summary). That is not an official source.

#### monacopilot (Monaco inline completion)
- MIT. Latest version 1.2.12 (jsDelivr path in search results). Providers: Anthropic, OpenAI, Groq and Google. Accepts a custom prompt and a custom request handler (search summary: [repo](https://github.com/arshad-yaseen/monacopilot), [README](https://cdn.jsdelivr.net/npm/monacopilot@1.2.12/README.md)).
- Activity conflicts. One registry snapshot shows the last push in May 2024. Another page shows an update in June 2026. Check the commit history before adopting it.

#### cmdk (command palette primitive)
- MIT. 13,152 stars. "Fast, unstyled command menu React component." Last push 2025-10-29. Not archived (fetched: [GitHub API](https://api.github.com/repos/pacocoursey/cmdk)).
- The last push is 13 months old. The metadata cannot show whether the project is finished or abandoned.

#### Tambo (generative UI for React)
- The React SDK and backend are MIT per the docs (search summary: [docs](https://docs.tambo.co/llms.mdx)). The AI chooses which of your components to render and which props to pass.
- The 1.0 post claims SOC 2 and HIPAA compliance. That is a vendor claim ([post](https://tambo.co/blog/posts/introducing-tambo-generative-ui)).
- The 11,149 star count comes from a directory snapshot. I did not verify it.

#### Claude side (from the bundled `claude-api` skill)
- Structured output: `client.messages.parse({ ..., output_config: { format: zodOutputFormat(Schema) } })`, where `zodOutputFormat` comes from `@anthropic-ai/sdk/helpers/zod`. Read `response.parsed_output`, which is `null` if parsing failed. Source: `/tmp/claude-1000/bundled-skills/2.1.326/5cebd4e32cc43a4444e09d8a02bf3bf0/claude-api/typescript/claude-api/tool-use.md`, lines 559-595.
- Structured output works on `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5`. Source: `.../claude-api/shared/tool-use-concepts.md`, line 540.
- Schema limits. Supported: object, array, string, integer, number, boolean, null, enum, `$ref`, and some string formats. Not supported: recursive schemas, numeric bounds (`minimum`, `maximum`), string length (`minLength`, `maxLength`), and `additionalProperties` set to anything but `false`. Source: `.../claude-api/shared/tool-use-concepts.md`, the "JSON Schema Limitations" section after line 546.
- Forced `tool_choice` (`any` or `tool`) returns a 400 on `claude-opus-5-5` and `claude-sonnet-5-5`. Use `auto` with `strict: true`, or use structured output instead. Source: `.../claude-api/shared/tool-use-concepts.md`, line 106.
- Models, prices per million tokens (cache dated 2026-11-03): `claude-opus-5-5` $4 in / $20 out; `claude-sonnet-5-5` $2 / $10; `claude-haiku-5-5` $0.10 / $0.50 for prompts up to 100K tokens. Source: the models table in the skill's `SKILL.md`.
- The skill's rule for this kind of code: call Claude only through the official Anthropic SDK (`@anthropic-ai/sdk`) or raw HTTP. Do not use an OpenAI-compatible shim.

### Inferences
- CopilotKit and assistant-ui solve chat-embedded and agent-driven UI. Their main value is the plumbing that reads app state and runs actions. For a dashboard with a fixed set of actions, that plumbing is small. My estimate is 100 to 200 lines of your own code.
- Hashbrown and Tambo generate UI by letting the model pick components. The factory screens have fixed layouts, so that model does not fit.
- The Tiptap AI Toolkit is paid. BlockNote AI is copyleft, and closed-source use needs a paid licence. Neither is worth adopting for prompt or YAML editing. For that job, a plain Monaco editor with its diff view is simpler. That is my judgment, and I did not check Monaco's current API.
- Every framework adds its own Claude call path: CopilotKit's runtime, Hashbrown's provider adapter, and the AI SDK's provider. Under the skill's rule, none of these is the Anthropic SDK. That is a strong reason to write the thin pattern yourself.

### Gaps
- Not searched: natural-language-to-filter libraries; Lexical; Plate AI; codemirror-copilot; AI features and licences of Kendo, MUI, AG Grid and Syncfusion; OpenUI, A2UI, Thesys C1 and Vercel AI Elements. AG-UI appears only as a CopilotKit description.
- CopilotKit: runtime self-hosting, Anthropic adapter, licences of `react-textarea` and the v2 hooks, latest npm version. All unverified.
- assistant-ui: headless or styled, Anthropic support, backend coupling. Unverified.
- Hashbrown: licence, stars, last push, Anthropic adapter package, `useTool` API. Unverified.
- Vercel AI SDK: licence, stable version, Anthropic provider package. Unverified.
- Tiptap: whether the AI features need Tiptap's backend. Unverified.
- cmdk: whether shadcn's Command component depends on it. I believe it does, but I did not check.
- I did not check whether the existing notes in `research_notes/Agentic frontend UI libraries/` already cover some of these libraries.

---

## Key Question 2: Which two or three in-app features give the most value for the least effort?

### Takeaway
Build two features first: a natural-language filter on the Runs and Inbox tables, and an "explain this run" summary on run detail. Each needs one endpoint and one structured Claude call. Add a third later: a proposed edit to an agent prompt or YAML, shown as a diff and submitted as a PR. That one is the most valuable but needs more UI and validation work.

### Inferences

1. **Natural-language filter for Runs and Inbox.** This has the best value-to-effort ratio.
   - The model returns a filter object. Field and operator are enums built from the table's real columns. Example: `"failed runs last week over $2"` becomes conditions on status, cost and a date range.
   - The model returns a symbolic range such as `last_7_days`. The server turns that into dates. Dates in the output are unreliable, because "last week" depends on today's date and the time zone.
   - Show the parsed filter as removable chips before applying it. A wrong reading then shows up on screen and does not hide rows silently.
   - Rows are fetched by your existing filter path, so the query stays deterministic. The model never sees the rows.
   - Lock-in: none.

2. **"Explain this run" summary on run detail.**
   - One call per run. Input: the transcript tail, the verdicts and the diff stats. Output: `{summary, likely_cause, evidence[], suggested_next_step}`.
   - Cache the result once the run is terminal, since a finished run should not change. This is my assumption about run state, not something I checked in the code.
   - Check every evidence quote against the real transcript in code. Otherwise the model can invent quotes that look genuine.
   - Streaming is optional. If the owner wants text to appear as it generates, use `streamText` on the server with `@anthropic-ai/sdk`, and a plain stream reader on the client. `useObject` would bring in the AI SDK's server path, which the skill's rule does not allow for Claude calls.

3. **Proposed edit to an agent prompt or YAML (later).**
   - The user describes a change. The model returns a proposed full file or a patch for one file. The UI shows a diff. Accepting the diff opens a PR through the existing flow, and `scripts/validate.sh` checks it.
   - This fits the factory well, because validation already gates every PR.
   - Defer it until features 1 and 2 work. It needs a diff view, a limit on file size, and a validation loop.

4. **Command palette with a natural-language action.** A cmdk palette, plus one structured call that maps the text to a fixed action enum. The value is lower than features 1 to 3 for an owner who already knows the app. Skip it for now.

5. **Copilot framework (CopilotKit or assistant-ui).** Not needed for features 1 to 3. Revisit only if the owner later wants the agent to run app actions on its own.

6. **Model choice.** The skill's default for Claude calls is `claude-opus-5-5`. Haiku 5.5 costs about 40 times less per input token. The NL filter makes many small calls, so the owner should decide whether Haiku 5.5 is good enough. Do not switch models without that decision.

---

## Key Question 3: Can a thin pattern (our endpoint, Claude structured output, Zod) replace a framework?

### Takeaway
Yes, for the three features above. The browser calls our Node 22 endpoint. The server calls Claude through `@anthropic-ai/sdk` with a Zod-derived `output_config.format`. The server then checks the business rules and returns JSON. Hashbrown's docs describe the same shape: credentials and endpoint policy stay on the server (fetched: [Overview](https://hashbrown.dev/docs/react/start/overview)).

### Cited Findings
- Server call shape, from the skill's TypeScript reference (`.../claude-api/typescript/claude-api/tool-use.md`, lines 559-595):
  ```ts
  const response = await client.messages.parse({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    messages: [{ role: "user", content: "..." }],
    output_config: { format: zodOutputFormat(FilterSchema) },
  });
  // response.parsed_output is null if parsing failed
  ```
- The skill says to check the stop reason before trusting the output. `refusal` comes with `stop_details`. A `max_tokens` stop can leave the JSON cut off (`.../claude-api/SKILL.md`, the Stop Reasons section).
- The skill says to use `output_config.format`. The older `output_format` parameter is deprecated (`.../claude-api/shared/tool-use-concepts.md`, the Structured Outputs section).

### Inferences
- The thin pattern covers features 1 to 3 with roughly one server file per feature. That is my estimate. It removes the framework's runtime, its state sync and its adapter layer.
- Keep Zod as the single source for the wire schema and the server-side validation. Claude does not enforce length or numeric bounds, so check those limits in code after parsing. This covers the allowed fields, the date range, and the cost threshold.
- Frontend code can call our endpoint with plain `fetch`. The skill's rule applies to code that calls Claude, and the browser does not call Claude.

### Gaps
- Whether the Zod version in this repo works with `zodOutputFormat`. Unverified.
- Whether `zodOutputFormat` drops or rejects `.min()` and `.max()`. Unverified.
- Whether `client.messages.stream()` combined with parsed output works in one call. The skill recommends streaming with `.finalMessage()` for long output. I did not check how it combines with `parse()`.
- The skill's cached model table and the Structured Outputs section should be checked against live docs before coding.

---

## Key Question 4: Which libraries are worth importing, and which lock you in?

### Takeaway
Import nothing for features 1 to 3. The Anthropic SDK and Zod are enough. Optional imports later: Monaco (for the prompt and YAML editor), and cmdk (for a command palette). Both are MIT and low lock-in. Avoid Tiptap AI, BlockNote AI, Hashbrown and Tambo for this dashboard.

### Cited Findings (ranked by lock-in, lowest first)
- **No library** (`@anthropic-ai/sdk` and Zod, plus your own endpoint). No lock-in. Recommended.
- **cmdk**. MIT, headless, small API. Last push 2025-10-29 ([GitHub API](https://api.github.com/repos/pacocoursey/cmdk)).
- **Monaco**, with its diff view, for the prompt and YAML editor. MIT (my knowledge; not checked this session).
- **monacopilot**. MIT, small. Activity disputed (see KQ1).
- **Vercel AI SDK `useObject`**. Thin, but it expects the AI SDK's server path (see KQ2). Medium coupling.
- **assistant-ui**. MIT. Its tool APIs are marked deprecated, per the search summary. Medium coupling.
- **CopilotKit**. MIT, very active (last push today). Runtime, hooks and the AG-UI protocol all define the architecture. Its Claude path is its own adapter, not the Anthropic SDK. Medium-high coupling.
- **Hashbrown**. Licence not stated on the overview page. Young (v0.5.0 in July 2026). Generative UI does not fit fixed screens. High coupling.
- **Tambo**. Generative UI. High coupling. Not needed.
- **Tiptap AI Toolkit**. Paid, custom pricing, cloud features. High coupling.
- **BlockNote AI**. Copyleft licence. Closed-source use needs a paid licence. High coupling.

### Inferences
- Next step: build features 1 and 2 as the thin pattern. Add feature 3 when the owner asks for it.
- Decisions for the owner:
  1. Model for the NL filter: `claude-opus-5-5` (the skill's default) or `claude-haiku-5-5` (about 40 times cheaper per input token).
  2. Whether the factory should ever run agent-driven app actions. If yes, revisit CopilotKit then, not now.
- Re-check the CopilotKit and assistant-ui licences and release status before any import. Both are MIT on the GitHub metadata checked today.

---

## Method and freshness
- Date checked: 2026-11-17. GitHub metadata came from the API. Other facts came from docs pages or search summaries, as marked above.
- Older information: the DEV post's `experimental_useObject` name, and third-party Tiptap prices. Both conflict with current sources.
- Claude facts come from the bundled skill, dated 2026-11-03. Confirm them against the live docs before writing code.
