# Chat rendering libraries and full chat apps for the factory New Chat

Research date: 2026-11-19
Issue: [prumod/factory#48](https://github.com/prumod/factory/issues/48). The New Chat screen in `apps/browser` answers questions about factory runs. It calls tools, and each action tool needs an inline confirmation.

Extends:
- [`../Agentic frontend UI libraries/chat_component_libraries.md`](../Agentic%20frontend%20UI%20libraries/chat_component_libraries.md)
- [`../Factory dashboard OSS options/chat_uis.md`](../Factory%20dashboard%20OSS%20options/chat_uis.md)
- [`../LLM powered UI libraries/in_app_copilot_components.md`](../LLM%20powered%20UI%20libraries/in_app_copilot_components.md)

Read alongside (written today by another note in this folder):
- [`component_libraries.md`](component_libraries.md): chat kits and the ranked base choice (assistant-ui).
- [`runtimes_and_protocols.md`](runtimes_and_protocols.md): the Claude credential rule and the tool-approval runtimes.

## Takeaway

1. **Build the chat in the dashboard. Do not embed a full chat app.** Are you sure you want to embed? Embedding looks simpler, but every full app brings its own sign-in, database and model keys, and most have licence or branding limits. The only embeddable parts are visitor-facing widgets. The factory operator needs the tool-confirmation flow, which none of the widgets offers.
2. **Use Streamdown for assistant text.** It is Apache-2.0, supports React 19, and handles incomplete Markdown while a reply streams. The repo already depends on it (`apps/browser/package.json`, pinned 2.7.1).
3. **Keep Shiki for code.** The repo already has a Shiki highlighter (`apps/browser/src/components/code.tsx:18`). Do not add Prism.
4. **Leave math, Mermaid and list virtualization out of v1.** Each one adds weight, and a single run's chat is short. Add them later with lazy loading if a need appears.
5. **Copy the approval states from LibreChat and Open WebUI.** A tool call waits in a pending state. The user chooses approve, reject or answer, and the run resumes. Both apps have this flow, and both are documented or in source (see section 5).
6. **Open decision:** the Claude credential rule. Any model route needs a key that the repo rules allow. See `runtimes_and_protocols.md`. This blocks the chat route, not the rendering choice.

## Labels

- Unmarked facts come from a primary source read on 2026-11-19. Primary sources are: repo files and LICENSE texts (read through `gh api`), README files, npm tarballs and registry metadata, and fetched official docs pages.
- **(unverified)**: the claim is from an earlier note, from memory, or from inference. No primary source was read this pass.
- **(search)**: the claim comes only from a code-search hit or a web snippet. The full file was not read.
- Sizes marked "eager" were measured in a scratch Vite build (method in section 1). They are not a published figure.

---

## 1. Rendering libraries

### 1a. Comparison matrix

| Library | Licence (source) | Maintenance (GitHub push · stars · npm latest) | Eager gzip, React external | Incomplete Markdown while streaming | Vite 8 + React 19 fit |
|---|---|---|---|---|---|
| **Streamdown** 2.7.1 (repo) / 2.8.0 (npm) | Apache-2.0 ([LICENSE](https://github.com/vercel/streamdown/blob/main/LICENSE)); npm `license` field | pushed 2026-11-18 · 5,778 · 2.8.0 published 2026-11-17 | 164.5 KB (2.8.0); 157.7 KB (2.7.1) | Yes. README: "Handles incomplete Markdown gracefully" and "Unterminated block parsing: build with `remend`" ([README](https://github.com/vercel/streamdown#readme)). `parseIncompleteMarkdown` defaults to true in 2.8.0 shipped code. **(unverified)** for 2.7.1 | Peers `react` ^18 or ^19. Scratch build with Vite 8.3.8 and React 19.3.1 succeeded |
| **remend** 1.5.0 (1.4.0 locked by streamdown 2.7.1) | Apache-2.0 (npm) | Shipped from the Streamdown monorepo, published 2026-11-17 | 9.0 KB | Is the preprocessor: closes unterminated bold, italic, code, strikethrough, links and images before parsing | No React peer. Works with any Markdown parser |
| **react-markdown** 10.1.0 | MIT ([GitHub](https://github.com/remarkjs/react-markdown)) | pushed 2026-10-03 · 15,940 · npm last published 2025-03-07 (see section 7) | 50.5 KB with GFM; 132.2 KB with math and rehype-katex | No. The README has no streaming section | React `>=18`. Fits |
| **markdown-to-jsx** 9.10.6 | MIT (npm tarball `LICENSE`; the GitHub root has no LICENSE file) | pushed 2026-11-06 · 2,393 · npm published 2026-11-06 | 31.6 KB | Yes, opt-in: `optimizeForStreaming` ([README](https://github.com/quantizor/markdown-to-jsx#readme)). Holds back incomplete syntax. Caveat: it also hides `*args` and `_id` while on | React `>=16` peer. Fits. No copy buttons or code plugins |
| **marked** 18.2.1 | MIT (npm) | pushed 2026-11-19 · 37,319 · 18.2.1 published 2026-11-16 | 15.4 KB | No. Parser only | Not a React renderer. Streamdown already depends on it |
| **Shiki** 4.6.0 | MIT ([GitHub](https://github.com/shikijs/shiki)) | pushed 2026-11-02 · 13,940 · 4.6.0 published 2026-11-02 | 72.9 KB (core, JS engine, github-dark, TypeScript). Other languages load lazily | n/a. For streams use `@shikijs/stream` 4.6.0 (MIT, peer `react` ^19) with `CodeToTokenTransformStream` (`allowRecalls`) **(unverified in a browser)** | Already in the repo (`code.tsx:18`). Scratch build also produced a 158.9 KB gzip WASM chunk for the Oniguruma engine; whether it loads at runtime is **(unverified)** |
| **react-syntax-highlighter** 16.1.2 (Prism) | MIT | pushed 2026-10-08 · 4,672 | 311 KB (686 KB total) | n/a | Heavy. Reject |
| **prism-react-renderer** 2.4.1 | MIT | GitHub pushed 2025-01-02 · 2,000; npm modified 2026-07-20 (see section 7) | 26.6 KB | n/a | Adds a second highlighter. Reject |
| **KaTeX** (`katex` 0.19.1 on npm) | MIT ([GitHub](https://github.com/KaTeX/KaTeX)) | pushed 2026-11-19 · 20,528 | 76.6 KB (JS and CSS path measured with 0.16.22 in scratch) | n/a | Fits. Lazy-load only if math is needed |
| **Mermaid** 12.3.0 | MIT ([GitHub](https://github.com/mermaid-js/mermaid)) | pushed 2026-11-19 · 91,163 · npm published 2026-11-11 | 168 KB core; 1.53 MB total | n/a | Lazy-load only. Its default `securityLevel` is `strict` **(unverified this pass)** |
| `@streamdown/code` 2.0.1 | Apache-2.0 (npm) | published 2026-11-17 | 224 KB with Streamdown (1.98 MB total; languages lazy) | n/a | Peers `react` ^18 or ^19 |
| `@streamdown/math` 1.0.4 | Apache-2.0 (npm) | published 2026-11-17 | 246 KB with Streamdown | n/a | Peers `react` ^18 or ^19 |
| `@streamdown/mermaid` 1.0.4 | Apache-2.0 (npm) | published 2026-11-17 | 336 KB with Streamdown (1.15 MB total; diagrams lazy) | n/a | Peers `react` ^18 or ^19 |

**Method for the sizes.** A scratch Vite 8.3.8 project imported each package with React external. The eager size is the code reachable from the entry without dynamic `import()`, gzipped. It was measured with an esbuild metafile in `/tmp/claude-1000/research/bundle/measure_eager.py`. Earlier numbers that inlined dynamic imports were too high, so they were replaced.

**Full scratch build.** The check app imports Streamdown with `code`, `math` and `mermaid` plugins, plus the other candidates. Vite reports a main chunk of 1,593.10 kB minified and 490.65 kB gzipped. It also warns about chunks over 500 kB. Source: `/tmp/claude-1000/research/bundle/vite_build.log`. The build was not run in a browser.

### 1b. Streamdown in this repo

- The dashboard uses Streamdown for stored run transcripts. It sets `mode="static"` and `parseIncompleteMarkdown={false}` (`apps/browser/src/components/run/transcript-view.tsx:39`). Stored text is complete, so the static mode is right there.
- The chat reply is still streaming. It needs the default streaming mode. Set `isAnimating` from the stream status. The README shows the same pattern: `isAnimating={status === 'streaming'}` ([README](https://github.com/vercel/streamdown#readme)).
- Streamdown includes `rehype-sanitize` and `rehype-harden` (repo `bun.lock`; README "Security-first"). Its link-safety prompt is on by default **(unverified this pass)**.
- The stylesheet already scans Streamdown's output (`apps/browser/src/styles.css:5`).
- **Version.** The repo pins 2.7.1. npm latest is 2.8.0. Check 2.8.0 against the repo's usage before upgrading. The `remend` version also changes (1.4.0 locked, 1.5.0 latest).

### 1c. Math, diagrams and copy buttons

- **Math.** Use `@streamdown/math` (KaTeX) only if the factory's answers need formulas. Expect no formulas in run answers. Leave it out of v1. Measured cost: 246 KB eager.
- **Diagrams.** `@streamdown/mermaid` renders only when a reply has a Mermaid fence. Leave it out of v1. Measured cost: 336 KB eager. If added, it must load lazily.
- **Copy buttons.** Streamdown adds a copy button to code blocks and a render button for diagrams. The README describes these as "a button to render them" ([README](https://github.com/vercel/streamdown#readme)). Streamdown also turns off copy buttons while a message streams **(unverified this pass)**. Check this in the chat before relying on it.

### 1d. Auto-scroll and virtualization

| Library | Licence | Maintenance (GitHub push · stars · npm) | Eager gzip | What it gives a chat | Notes |
|---|---|---|---|---|---|
| **use-stick-to-bottom** 1.1.6 | MIT ([GitHub](https://github.com/stackblitz-labs/use-stick-to-bottom)) | pushed 2026-06-04 · 785 · npm 2026-06-04 | 2.7 KB | Keeps the view at the bottom while content grows (ResizeObserver). A user scroll up stops following. Exports `StickToBottom`, `StickToBottom.Content`, `useStickToBottomContext` | Peers React 16 to 19. The npm `repository` field names `samdenty/`, the GitHub URL names `stackblitz-labs/` (see section 7) |
| **react-virtuoso** 4.18.23 | MIT (npm tarball `LICENSE`; no root LICENSE file on GitHub) | pushed 2026-11-16 · 6,492 · npm 2026-11-15 | 20.8 KB | Has `followOutput`. The prop receives `isAtBottom` and returns the scroll behaviour. Also an imperative data API | Peers React 16 to 19. Confirmed in the installed `dist/index.d.ts`, which declares `followOutput?: FollowOutput` |
| **@tanstack/react-virtual** 3.14.26 | MIT ([GitHub](https://github.com/TanStack/virtual)) | pushed 2026-11-19 · 7,201 · npm 2026-11-03 | 10.5 KB | Headless virtual rows only. No stick-to-bottom. The app writes the scroll logic | Peers React 16 to 19 |

**Recommendation for this screen.** Start without virtualization. A single run's chat is short. If assistant-ui's viewport does not stick to the bottom, add `use-stick-to-bottom` (2.7 KB). Add react-virtuoso (20.8 KB) only when a long transcript needs it. The threshold is **(unverified)**; it is an inference from the screen's use.

### 1e. Accessibility notes

- **Transcript as a log.** WAI-ARIA 1.2 gives the `log` role an implicit `aria-live="polite"`, so new messages are announced ([WAI-ARIA 1.2, log role](https://www.w3.org/TR/wai-aria-1.2/#log)) **(unverified anchor, read in an earlier step)**. Put `role="log"` on the message list.
- **Stop token-by-token announcements.** Set `aria-busy="true"` on the list or the streaming message while it streams. Clear it when the reply ends. Then a screen reader hears the finished reply, not every token. The `aria-busy` state is defined in WAI-ARIA 1.2 **(unverified this pass)**. The implementation is a recommendation.
- **Feed pattern is the wrong fit.** The APG feed pattern is for article lists that load as the user scrolls ([APG feed pattern](https://www.w3.org/WAI/ARIA/apg/patterns/feed/)). Chat uses `log`.
- **Approval card.** When a tool call waits, move focus to the card or announce it through the log. Give the buttons clear labels, such as "Approve run retry", not "Approve". Keep the card in the transcript so the user sees what they confirmed. This is a recommendation; it was not checked against an APG dialog pattern **(unverified)**.

---

## 2. Full chat apps and widget SDKs

### 2a. Comparison matrix

| App or SDK | Licence (source) | Maintenance (GitHub push · stars) | MCP | Tool confirmation | Sign-in with GitHub | Deploy footprint (from repo) | Embed effort into the dashboard |
|---|---|---|---|---|---|---|---|
| **LibreChat** | MIT ([LICENSE](https://github.com/danny-avila/LibreChat/blob/main/LICENSE)) | pushed 2026-11-19 · 47,350 | Yes. Per-user connections; OAuth servers ([docs](https://www.librechat.ai/docs/features/mcp)) | **Yes.** Admin-set approval; the run pauses and shows approve, reject or edit-arguments ([docs](https://www.librechat.ai/docs/features/agents)) | Yes. `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_CALLBACK_URL` ([docs](https://www.librechat.ai/docs/configuration/authentication/OAuth2-OIDC/github); `.env.example` lines 1030–1031) | MongoDB, Meilisearch, a vector DB and a RAG API (`docker-compose.yml` services: `api`, `admin-panel`, `mongodb`, `meilisearch`, `vectordb`, `rag_api`). Redis for scaling ([README](https://github.com/danny-avila/LibreChat#readme)) | High. Full app with its own login and database. No widget |
| **Open WebUI** | **Open WebUI License**: custom. BSD-style terms plus clause 4 on branding ([LICENSE](https://github.com/open-webui/open-webui/blob/main/LICENSE)). Not OSI open source | pushed 2026-11-19 · 159,095 | Yes, Streamable HTTP only ([docs](https://docs.openwebui.com/features/extensibility/mcp/)) | Backend: `tool_approval.py` resolves calls with `approve`, `reject` or `answer` and tracks `requires_approval` (source). UI flow **(search)** | Yes. `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` ([`backend/open_webui/config.py`](https://github.com/open-webui/open-webui/blob/main/backend/open_webui/config.py)) | Default is one container with SQLite (`env.py`: `sqlite:///…/webui.db`). Postgres through `DATABASE_URL` ([README](https://github.com/open-webui/open-webui#readme)) | High. Svelte front end. Clause 4 limits branding changes (see 2b) |
| **LobeHub** | **LobeHub Community License**: Apache-2.0 base plus conditions ([LICENSE](https://github.com/lobehub/lobehub/blob/main/LICENSE)). Distributing a derivative needs a commercial licence | pushed 2026-11-19 · 85,862 | Yes. MCP server marketplace ([README](https://github.com/lobehub/lobehub#readme)) | **(unverified)**. Not in the README | Via SSO. `github` is a listed provider in `AUTH_SSO_PROVIDERS` ([`.env.example`](https://github.com/lobehub/lobehub/blob/main/.env.example) line 372) | PostgreSQL, Redis, RustFS, SearXNG and an agent gateway in Docker Compose ([README](https://github.com/lobehub/lobehub#readme)). Next.js | High. Full app. Licence blocks distributing a modified version |
| **Hugging Face chat-ui** | Apache-2.0 ([LICENSE](https://github.com/huggingface/chat-ui/blob/main/LICENSE)) | pushed 2026-11-19 · 11,042 | Yes. `MCP_SERVERS` env, and a user can add servers ([README](https://github.com/huggingface/chat-ui#readme)) | **(search)**. No approval flow found in code search | No GitHub. OpenID Connect: `OPENID_*` env ([`.env`](https://github.com/huggingface/chat-ui/blob/main/.env)). Default provider is huggingface.co | MongoDB required. Embedded fallback for development only ([README](https://github.com/huggingface/chat-ui#readme)). SvelteKit | High. Svelte app plus MongoDB |
| **Onyx** (app) | Split: content outside `ee/` directories is MIT. `ee/` is the Onyx Enterprise License ([LICENSE](https://github.com/onyx-dot-app/onyx/blob/main/LICENSE)) | pushed 2026-11-19 · 33,471 | Yes. `mcp_server` service in `docker-compose.yml`; README: MCP for external actions | **(unverified)** | Google OAuth, OIDC and SAML are listed. Tier not checked ([README](https://github.com/onyx-dot-app/onyx#readme)) | 13 or more services: API, background, web, MCP, webhook, two model servers, Postgres, OpenSearch, nginx, Redis, MinIO, code interpreter (`deployment/docker_compose/docker-compose.yml`) | Very high. Whole knowledge stack |
| **Onyx chat widget** (`onyx-chat-widget` 1.1.1, in `widget/`) | Outside `ee/`, so MIT by the repo LICENSE text (inference). `package.json` has no licence field | Same repo | n/a | n/a | JWT passthrough, or a limited-scope API key visible to visitors ([widget README](https://github.com/onyx-dot-app/onyx/blob/main/widget/README.md)) | Lit web component, Shadow DOM, SSE streaming. Vendor says about 100–150 kB gzip **(unverified)** | Low for a visitor page. Wrong for operators: it does not do tool approval (unverified) |
| **Chatwoot** | MIT core ([LICENSE](https://github.com/chatwoot/chatwoot/blob/develop/LICENSE)); `enterprise/` has its own `enterprise/LICENSE` (verified: the file exists in the repo) | pushed 2026-11-19 · 40,203 | not checked | n/a. Customer-support inbox, not an LLM chat | Google and Microsoft OAuth (`.env.example` lines 210–213, 323). No GitHub | Rails, Sidekiq, Postgres (pgvector) and Redis (`docker-compose.production.yaml`) | Not applicable. It is a support product |
| **Botpress webchat** (`@botpress/webchat` 5.5.8) | MIT (npm). The Botpress repo LICENSE is MIT | Botpress repo pushed 2026-11-18 · 15,004. npm modified 2026-10-16 | not checked | not checked | n/a. Visitor widget | Hosted Botpress bot. The npm `repository` field points to `botpress/genisys`, which returns 404 on GitHub. Source location **(unverified)** | Low to medium for a visitor page. It needs a Botpress bot backend |
| **Rasa webchat** (`rasa-webchat` 1.0.1) | Apache-2.0 ([LICENSE](https://github.com/botfront/rasa-webchat/blob/master/LICENSE)) | botfront repo pushed 2026-02-13 · 1,018. npm last published 2022-05-14 | n/a | n/a | n/a | Needs a Rasa server | Reject. npm peers are React `^16.8.3` only, and it is stale |
| **Deep Chat** (`deep-chat-react` 2.5.1) | MIT ([LICENSE](https://github.com/OvidijusParsiunas/deep-chat/blob/main/LICENSE)) | pushed 2026-10-24 · 3,751. npm modified 2026-08-27 | not checked | not checked | n/a | Client library. The app supplies the backend | Low. A chat component. Overlaps with assistant-ui. Fallback only |
| **chatbot-ui** | MIT ([LICENSE](https://github.com/mckaywrigley/chatbot-ui/blob/main/LICENSE)) | pushed 2024-08-03 · 33,305. **Stale** (over two years) | not checked | not checked | not checked | not checked | Reject. Not maintained |
| **Typebot** | **FSL-1.1-Apache-2.0** ([LICENSE](https://github.com/baptisteArno/typebot.io/blob/main/LICENSE)). Source-available, with a Competing Use restriction. The text has an Apache-2.0 conversion clause "effective on the second anniversary" (scratch LICENSE line 90). The exact date rule is **(unverified)** | pushed 2026-11-07 · 10,638 | not checked | not checked | not checked | not checked | Reject. Bot builder, not an LLM chat, and the licence is not open source |

### 2b. Licence notes for the full apps

- **Open WebUI clause 4.** Branding may not be removed or changed unless the deployment has no more than 50 end users in any rolling 30-day period, or the licensee has written permission or an enterprise licence. Read the full LICENSE text before any embed. Embedding the UI into the factory dashboard may count as a branded deployment **(inference; needs a legal read)**.
- **LobeHub.** Running it as a service without modifying the source is allowed. Distributing a derivative needs a commercial licence (LICENSE, clause 1b).
- **Onyx and Chatwoot.** Only the `ee/` and `enterprise/` directories have the restricted licence. Keep any copied code out of those directories.

### 2c. What the full apps show for this screen

- **LibreChat** has the closest match to the issue: MIT, MCP, a pause-and-approve flow for tools and GitHub OAuth. Its approval modes are **Always ask**, **Always approve**, **Ask once per chat** and **Ask once, then always approve**. Admin rules still apply on top ([agents docs](https://www.librechat.ai/docs/features/agents)). Copy the flow, not the stack.
- **Open WebUI** has the same three actions in backend code (`approve`, `reject`, `answer`) and a `timed_out` field (`backend/open_webui/utils/tool_approval.py`). Use these names for the API. The Open WebUI MCP docs require `WEBUI_SECRET_KEY` to keep OAuth tokens across restarts ([docs](https://docs.openwebui.com/features/extensibility/mcp/)). The same point applies to any OAuth tool this dashboard adds.
- **Onyx** is useful for MCP reference only. Its widget is visitor-facing. Its README warns that a browser-held API key is visible to visitors.

---

## 3. Discrepancies

- **Streamdown version.** The repo pins 2.7.1. npm latest is 2.8.0. The `remend` lock is 1.4.0, latest 1.5.0.
- **Streamdown licence.** GitHub detection returns `NOASSERTION`. The LICENSE file is a short Apache-2.0 header ([LICENSE](https://github.com/vercel/streamdown/blob/main/LICENSE)). The npm field says Apache-2.0.
- **markdown-to-jsx and react-virtuoso.** Neither repo has a LICENSE file at its root. Their `package.json` has no licence field. The npm tarballs contain an MIT `LICENSE`. Source: npm tarballs `package/LICENSE`.
- **react-markdown.** npm last published 2025-03-07. GitHub last pushed 2026-10-03.
- **prism-react-renderer.** GitHub last pushed 2025-01-02. npm modified 2026-07-20.
- **katex.** npm latest is 0.19.1. The scratch measurement used 0.16.22.
- **use-stick-to-bottom.** The npm `repository` field names `samdenty/`. The GitHub URL names `stackblitz-labs/`. Which owner is canonical is **(unverified)**.
- **Rasa webchat.** `RasaHQ/rasa-webchat` returns 404 on GitHub. The repo is `botfront/rasa-webchat`. The npm `repository` field is malformed (`git@https://…`).
- **Botpress webchat.** The npm `repository` field names `botpress/genisys`, which returns 404 on GitHub. The source is not located.
- **Onyx.** The README badge says MIT. The LICENSE file splits the `ee/` directories off as enterprise. The README also says CE is MIT.
- **LobeHub.** The root `package.json` says MIT. The LICENSE file is the LobeHub Community License. GitHub detection returns `NOASSERTION`.
- **Open WebUI.** GitHub detection returns `NOASSERTION`. The LICENSE file is custom (section 2b).
- **Chatwoot.** The README says MIT. The `enterprise/` directory has its own LICENSE.

## 4. Other checks

- Virtuoso `followOutput` is confirmed from the installed type file, not from the docs page. The docs page did not show the API names.
- The Onyx widget's "100–150 kB gzip" is the vendor's README claim. It was not measured.
- `docs.openwebui.com` pages for the old paths return 404. The current MCP page is `features/extensibility/mcp`.
- GitHub code search was rate-limited for part of this pass. Anything that depends only on a code-search hit is tagged **(search)**.

## 5. Recommendation

**Build in-app, not embed.**

- Embedding a full app adds a second sign-in, a second database and a second set of model keys. It also brings licence limits (Open WebUI clause 4, LobeHub derivative terms).
- The factory needs an operator chat with inline tool confirmation. The only embeddable widgets are visitor-facing, and none of them offers that flow.
- LibreChat and Open WebUI are the reference for the approval states and the OAuth setup. Copy the flow, not the code.

**Rendering pieces for v1, in order:**

1. **Streamdown** for the assistant text. Use the default streaming mode with `isAnimating` tied to the stream. Keep `mode="static"` for stored transcripts (`transcript-view.tsx:39`). Decide the version first: 2.7.1 pinned, or 2.8.0 after a check.
2. **Shiki**, already in `code.tsx`. Do not add Prism.
3. **Auto-scroll.** Use assistant-ui's viewport if it sticks to the bottom **(unverified)**. Otherwise add `use-stick-to-bottom` (2.7 KB).
4. **Accessibility.** `role="log"` on the list. `aria-busy` while a reply streams. A labelled approval card.
5. **Leave out:** math (246 KB eager with Streamdown), Mermaid (336 KB), and list virtualization. Add each only with a real use case, and load it lazily.

**Approval states.** Use the names from Open WebUI's backend: `pending` or `requires_approval` → `approve`, `reject` or `answer`, with a `timed_out` flag. Add LibreChat's per-tool modes later, if the owner wants them.

**Open decision for the owner:** which credential the chat route may use. See [`runtimes_and_protocols.md`](runtimes_and_protocols.md). Rendering does not depend on it.

## 6. Unverified or not checked

- Streamdown 2.7.1's default for `parseIncompleteMarkdown`. Verified only for 2.8.0 shipped code.
- Streamdown's link-safety prompt and its copy-button behaviour during streaming. Read earlier; not re-checked.
- assistant-ui's own auto-scroll and whether it accepts Streamdown as its text renderer. Read from the sibling note; not re-checked.
- `@shikijs/stream` with `CodeToTokenTransformStream` in a browser.
- The WASM chunk (158.9 KB gzip): whether it loads at runtime.
- Open WebUI's approval UI in the frontend. Backend only.
- LobeHub, Onyx, Chatwoot, Botpress and Deep Chat: MCP and tool-confirmation support not checked, except where the table says so.
- Typebot's conversion date rule (the text says "second anniversary"; the years are not checked).
- Onyx widget size (vendor claim) and its tool support.
- Botpress webchat source location.
- Mermaid's default `securityLevel`.
- The WAI-ARIA `log` anchor and `aria-busy` text: read in an earlier step, not re-fetched.
