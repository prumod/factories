# Run visualization components for the factory dashboard

Research date: 2026-11-17. Scope: React components and open-source products for agent-run views (traces, timelines, logs, diffs, workflow graphs, human-in-the-loop queues, Markdown, tables, charts).

Method: GitHub API and npm registry metadata fetched on 2026-11-17. LICENSE files and READMEs read through the GitHub API. Web search snippets used only where marked. I did not install, build or render any library. Star counts are GitHub API values from 2026-11-17 unless marked third-party. Anything marked Unverified was not checked against source.

## Key Question 1: Is there a reusable agent trace or run viewer, or must we build from primitives?

### Takeaway
No open-source trace viewer fits our run detail screen as a package we can import. AgentPrism (MIT, alpha, copy-in) is the only agent-specific component set found. It has a span tree, span details and token and price badges. Its component list shows no waterfall view, and its data model is OpenTelemetry-first. Build our own run viewer on shadcn/Radix and Tailwind. Use AgentPrism and the Langfuse timeline code as design references.

### Cited Findings

#### Agent-specific component sets
- AgentPrism is an open-source React component library for agent traces, built by Evil Martians. Its README labels it an alpha release and says "APIs may change" — [evilmartians/agent-prism README](https://github.com/evilmartians/agent-prism#readme).
- Packaging: copy the UI components into the source tree with `npx degit`. Install the data and types packages from npm: `@evilmartians/agent-prism-data` 1.0.0 and `@evilmartians/agent-prism-types` 1.0.0, both modified 2026-10-08 — [README install section](https://github.com/evilmartians/agent-prism#readme); [npm data](https://www.npmjs.com/package/@evilmartians/agent-prism-data).
- Requirements in the README: React 19+, Tailwind CSS 3, TypeScript. Tailwind 3 may conflict with a Tailwind 4 project — [README prerequisites](https://github.com/evilmartians/agent-prism#readme).
- Component directory: TraceViewer, TraceList, TreeView, DetailsView, SpanCard, SpanStatus, TokensBadge, PriceBadge, ThinkingBadge, CopyButton, SearchInput — [packages/ui/src/components](https://github.com/evilmartians/agent-prism/tree/main/packages/ui/src/components). No waterfall or timeline file appears in that listing.
- Quick start converts OpenTelemetry documents with `openTelemetrySpanAdapter.convertRawDocumentsToSpans` — [README quick start](https://github.com/evilmartians/agent-prism#readme). Our run record would need mapping into its `TraceSpan` type.
- Repository: MIT, 409 stars, last push 2026-10-08 — [evilmartians/agent-prism](https://github.com/evilmartians/agent-prism). Launch post: the team built it after parsing nested JSON traces by hand — [Evil Martians launch post](https://evilmartians.com/chronicles/debug-ai-fast-agent-prism-open-source-library-visualize-agent-traces). Live demo: [agent-prism.evilmartians.io](https://agent-prism.evilmartians.io).
- The unscoped npm name `agent-prism` (0.1.0, MIT, modified 2026-05-20) is not confirmed as the same project. Use the scoped `@evilmartians` packages — [npm agent-prism](https://www.npmjs.com/package/agent-prism).
- Vercel AI Elements includes `agent.tsx`, `tool.tsx` and `confirmation.tsx`. The confirmation component exports `Confirmation`, `ConfirmationRequest`, `ConfirmationAccepted`, `ConfirmationRejected` and `ConfirmationActions`. These are presentation components for chat-style AI apps, not a trace viewer — [packages/elements/src](https://github.com/vercel/ai-elements/tree/main/packages/elements/src); [confirmation.tsx](https://github.com/vercel/ai-elements/blob/main/packages/elements/src/confirmation.tsx).
- AI Elements: Apache-2.0 per its LICENSE header — [LICENSE](https://github.com/vercel/ai-elements/blob/main/LICENSE). 2,529 stars, last push 2026-10-14 — [repo](https://github.com/vercel/ai-elements). Built on shadcn/ui and installed by a CLI, so the files are copied into the project — [Vercel AI Elements overview (search snippet)](https://blog.vercel.com/academy/ai-sdk/ai-elements.md).
- assistant-ui: MIT, 13,288 stars, pushed 2026-11-17. It is a chat library, not a run viewer — [repo](https://github.com/assistant-ui/assistant-ui).

#### Trace platforms (apps, with no reusable UI package found)
| Product | Licence | Reusable UI? | Source |
|---|---|---|---|
| Langfuse | MIT outside `ee/` directories | No package. Trace timeline file `TimelineDense.tsx` is MIT but app-coupled. | [LICENSE](https://github.com/langfuse/langfuse/blob/main/LICENSE); [TimelineDense.tsx](https://github.com/langfuse/langfuse/blob/main/web/src/features/traces/components/TraceTimelineDense/TimelineDense.tsx) |
| Arize Phoenix | Elastic License 2.0 (source-available, not OSI open source) | UI is in `app/`, not packaged. `js/packages` holds SDKs only (phoenix-client, phoenix-otel, phoenix-evals). | [LICENSE](https://github.com/Arize-ai/phoenix/blob/main/LICENSE); [js/packages](https://github.com/Arize-ai/phoenix/tree/main/js/packages) |
| Laminar (lmnr) | Apache-2.0 | `frontend/` is an app. No UI package seen at top level. | [repo](https://github.com/lmnr-ai/lmnr) |
| Opik | Apache-2.0 | `apps/opik-frontend` is an app. No UI package seen. | [apps](https://github.com/comet-ml/opik/tree/main/apps) |
| SigNoz | MIT outside `ee/` and `cmd/enterprise/` | App. Not packaged. | [LICENSE](https://github.com/SigNoz/signoz/blob/main/LICENSE) |
| Jaeger UI | Apache-2.0 | App package `jaeger-ui` is private and not on npm. `@jaegertracing/plexus` 0.1.0 was last published 2022-06-12, so it is stale. | [packages](https://github.com/jaegertracing/jaeger-ui/tree/main/packages); [plexus on npm](https://www.npmjs.com/package/@jaegertracing/plexus) |
| Grafana Tempo | AGPL-3.0 | UI lives in Grafana, not in this repo. | [repo](https://github.com/grafana/tempo) |
| Uptrace | AGPL-3.0 | App. | [repo](https://github.com/uptrace/uptrace) |
| OpenLIT | Apache-2.0 | npm `openlit` is an SDK (ISC), not UI. | [repo](https://github.com/openlit/openlit); [npm](https://www.npmjs.com/package/openlit) |

### Inferences
- Build the run viewer ourselves on shadcn/Radix and Tailwind. No package matches the run detail screen (waterfall, span tree, details and logs together). AgentPrism is alpha, needs Tailwind 3 and expects OpenTelemetry data. Our run JSON is simpler than a full trace.
- The waterfall is small to build: each span is a bar positioned on a time axis.
- Use AgentPrism's source as a design reference for the tree and detail layout and for the token and price badges. If the owner accepts copying in a component without editing it, its `TreeView` and badges are candidates.
- Use Langfuse's `TimelineDense` as a reference for dense timeline design. Its code is MIT, but it depends on the app. Copy it only if the owner wants that code in-tree.
- Keep Phoenix out of copy-in because of its licence. Keep Tempo and Uptrace out because of AGPL-3.0.

### Gaps
- I read only the directory listing of AgentPrism's components. I did not read `TraceViewer` or `TreeView`, and I did not confirm whether any view is a timeline.
- I did not read Langfuse's `TimelineDense` code, so its styling stack is unverified.
- I checked only top-level directories for Laminar, Opik and SigNoz. Their UI component trees are unverified.
- AgentPrism's claim that it ingests Langfuse formats comes from a third-party summary. Unverified.
- A community "agent-trace" component on 21st.dev (search hit: https://21st.dev/@n1m4mz/components/agent-trace.md) was not vetted.

## Key Question 2: What is the smallest library set that covers all run-visualization needs?

### Takeaway
Six npm packages, plus copy-in shadcn/Radix and selected AI Elements files, cover the needs. Build the span waterfall and the state timeline ourselves. Add React Flow only if we draw the VERIFY-to-IMPLEMENT retry loop as a graph.

### Cited Findings

#### Trace and span tree
| Option | Licence | Packaging | Style | Maturity (2026-11-17) | Tailwind/shadcn fit |
|---|---|---|---|---|---|
| Own build | Ours | Source | Ours | n/a | Full control |
| [AgentPrism](https://github.com/evilmartians/agent-prism) | MIT | Copy-in plus npm data and types | Styled, Radix-based | Alpha; 409 stars; pushed 2026-10-08 | Requires Tailwind 3 |
| [Langfuse TimelineDense](https://github.com/langfuse/langfuse/blob/main/web/src/features/traces/components/TraceTimelineDense/TimelineDense.tsx) | MIT | Source inside an app | Unverified | Pushed 2026-11-17 (repo) | Unverified |

#### Run state timeline and step list
- No open-source run-state timeline package fits. `@stepperize/react` 8.0.1 is MIT, modified 2026-10-16. I read only its npm metadata — [npm](https://www.npmjs.com/package/@stepperize/react).
- AI Elements includes `plan.tsx`, `task.tsx`, `queue.tsx` and `checkpoint.tsx`. I read only the file names — [packages/elements/src](https://github.com/vercel/ai-elements/tree/main/packages/elements/src).

#### Logs and terminal
| Option | Licence | Packaging | Style | Maturity (2026-11-17) | Fit |
|---|---|---|---|---|---|
| [@xterm/xterm](https://github.com/xtermjs/xterm.js) 6.0.0 | MIT | npm; `@xterm/addon-fit` 0.11.0 | Terminal emulator with theme option | 21,358 stars; pushed 2026-11-16 | ANSI-correct sandbox output |
| [@melloware/react-logviewer](https://github.com/melloware/react-logviewer#readme) 6.6.0 | MPL-2.0 (file-level copyleft) | npm | Styled log component | 170 stars; pushed 2026-11-16 | Loads from URL, WebSocket or EventSource; ANSI colour and search |
| [react-lazylog](https://www.npmjs.com/package/react-lazylog) 4.5.3 | MPL-2.0 | npm | Styled | Last npm publish 2022-06-26 | Stale; the melloware package forked it |

- The README of react-logviewer says it is forked from mozilla-frontend-infra/react-lazylog — [README](https://github.com/melloware/react-logviewer#readme).
- AI Elements includes `terminal.tsx` (file name only; not read) — [packages/elements/src](https://github.com/vercel/ai-elements/tree/main/packages/elements/src).

#### Diffs
| Option | Licence | Packaging | Style | Maturity (2026-11-17) | Fit |
|---|---|---|---|---|---|
| [@pierre/diffs](https://github.com/pierrecomputer/pierre/blob/main/packages/diffs/README.md) 1.6.4 | Apache-2.0 | npm; React and vanilla APIs | Shiki-based; split or stacked; follows Shiki themes | Repo 6,555 stars; pushed 2026-11-17; npm modified 2026-11-14 | Strong fit: same highlighter as code views |
| [@git-diff-view/react](https://www.npmjs.com/package/@git-diff-view/react) 0.1.8 | MIT | npm | GitHub-style split and unified views | npm modified 2026-10-15 | Good alternative |
| [react-diff-view](https://github.com/otakustay/react-diff-view) | MIT | npm | Consumes unified git diff text | 1,020 stars; pushed 2026-03-30 | Older design; needs `git diff` text |
| [react-diff-viewer-continued](https://www.npmjs.com/package/react-diff-viewer-continued) 4.4.0 | MIT | npm | Text diff | 236 stars; pushed 2026-08-12 | Text-based, not patch-first |
| [@monaco-editor/react](https://www.npmjs.com/package/@monaco-editor/react) 4.7.0 over [monaco-editor](https://github.com/microsoft/monaco-editor) | MIT | npm | Full editor with diff mode | monaco-editor 46,980 stars; pushed 2026-11-13 | Heavy for read-only diffs; bundle size not measured |

- Pierre's README says it is built on Shiki with the JavaScript regex engine by default, and that it offers split or stacked layouts and follows Shiki themes — [packages/diffs README](https://github.com/pierrecomputer/pierre/blob/main/packages/diffs/README.md).
- Pierre's README describes React and vanilla JS components; the search snippet names the React entry point `@pierre/diffs/react`. Unverified against source.
- Name clashes: unaffiliated packages `@vinnymac/diffs` and `ahmed-precision-diffs` copy Pierre's README. Use only the official `@pierre/diffs` — [search snippet](https://cdn.jsdelivr.net/npm/@vinnymac/diffs@1.2.4-vue.0/README.md).
- Stale data: a search snippet gave git-diff-view as 0.0.26. The npm registry gives 0.1.8. Third-party counts of 409 stars and 8,923 to 92,136 weekly downloads conflict with each other — [npm page (search snippet)](https://www.npmjs.com/package/@git-diff-view/react). Not used.

#### Workflow graph
- [@xyflow/react](https://github.com/xyflow/xyflow) 13.0.1 is MIT, modified 2026-11-16. The repo has 39,057 stars and was pushed 2026-11-17. The description covers React, Svelte and Vue, and says it is customizable — [repo](https://github.com/xyflow/xyflow); [npm](https://www.npmjs.com/package/@xyflow/react).
- AI Elements includes `canvas.tsx`, `node.tsx`, `edge.tsx`, `connection.tsx`, `controls.tsx`, `panel.tsx` and `toolbar.tsx`. I read only the file names — [packages/elements/src](https://github.com/vercel/ai-elements/tree/main/packages/elements/src).
- Layout engines (dagre, elkjs) were not evaluated.

#### Markdown and code
- [Streamdown](https://github.com/vercel/streamdown): 5,771 stars, pushed 2026-11-17. The repo describes it as "a drop-in replacement for react-markdown, designed for AI-powered streaming." npm `streamdown` 2.7.1 is Apache-2.0, modified 2026-10-19 — [repo](https://github.com/vercel/streamdown); [npm](https://www.npmjs.com/package/streamdown).
- GitHub reports Streamdown's licence as NOASSERTION. Its LICENSE file is Apache 2.0 — [LICENSE](https://github.com/vercel/streamdown/blob/main/LICENSE).
- [react-markdown](https://github.com/remarkjs/react-markdown) 10.1.0 is MIT. The repo has 15,937 stars and was pushed 2026-10-03. It is not streaming-specific.
- [Shiki](https://github.com/shikijs/shiki) 4.6.0 is MIT. The repo has 13,931 stars and was pushed 2026-11-02. Pierre uses it.

#### Tables, inbox and lists
- [@tanstack/react-table](https://github.com/TanStack/table) 9.3.1 is the npm `latest` tag, MIT, modified 2026-10-12. The repo has 28,578 stars and was pushed 2026-11-14. The repo describes it as "Headless UI." It is major version 9; I did not read the migration notes.
- [@tanstack/react-virtual](https://github.com/TanStack/virtual) 3.14.26 is MIT. The repo has 7,198 stars and was pushed 2026-11-08. It is headless.
- [@dnd-kit](https://github.com/clauderic/dnd-kit): `@dnd-kit/core` 6.3.1 is MIT, last npm publish 2024-12-05. The newer `@dnd-kit/react` 0.5.3 is MIT and was modified 2026-10-31 — [npm](https://www.npmjs.com/package/@dnd-kit/react). Only needed for kanban, which is not in v1.
- [react-virtuoso](https://www.npmjs.com/package/react-virtuoso) 4.18.23 is MIT and modified 2026-11-15. It is an alternative to TanStack Virtual.
- [Radix primitives](https://github.com/radix-ui/primitives): MIT, 19,516 stars, pushed 2026-10-14. Headless base for shadcn.
- [shadcn/ui](https://github.com/shadcn-ui/ui): MIT, 128,390 stars, pushed 2026-11-17. Copy-in components built on Radix and Tailwind.

#### Charts
| Option | Licence | Packaging | Style | Maturity (2026-11-17) | Fit |
|---|---|---|---|---|---|
| [Recharts](https://github.com/recharts/recharts) 3.10.1 | MIT | npm | Styled through props | 27,717 stars; pushed 2026-11-16 | Score and cost charts |
| [visx](https://github.com/airbnb/visx) 4.0.0 | MIT | npm | Low-level, unstyled primitives | 21,112 stars; pushed 2026-06-22 | Custom charts |
| [nivo](https://github.com/plouc/nivo) | MIT | npm | Own theme system | 14,145 stars; pushed 2026-07-21 | Alternative |
| [Tremor](https://github.com/tremorlabs/tremor) / `@tremor/react` 3.18.7 | Apache-2.0 | npm | Tailwind-styled | Stale: npm last published 2025-01-13; repo last pushed 2025-10-10 | Avoid for new work |

- shadcn/ui's chart components are built on Recharts. This is from general knowledge and was not re-checked today. Unverified.

#### Inspiration products
- [Mission Control](https://github.com/builderz-labs/mission-control): MIT, 6,503 stars, pushed 2026-11-17. The repo describes it as a self-hosted control plane for AI agents that dispatches tasks, reviews runs and tracks spend. It is the closest match to our Runs, Inbox and cost screens. Its stack was not checked.
- [ProPR](https://github.com/integry/propr): Apache-2.0 per a search snippet. Its dashboard shows run success rate, spend, a 30-day activity chart and a task-status breakdown — [project site](https://propr.pages.dev/). A PeerPush listing describes it only as a PR review tool — [PeerPush](https://peerpush.com/p/propr-sxec). Repo stats were not checked.
- [OpenHands](https://github.com/OpenHands/OpenHands): MIT, 93,635 stars, pushed 2026-11-17. It has a full web UI for agent sessions. I did not read its components.
- Live trace UIs for design reference: [Langfuse](https://github.com/langfuse/langfuse), [Phoenix](https://github.com/Arize-ai/phoenix), [Laminar](https://github.com/lmnr-ai/lmnr), [Opik](https://github.com/comet-ml/opik), and the [AgentPrism demo](https://agent-prism.evilmartians.io).

### Inferences
Recommended minimal set. These are recommendations, not verified fits.

| Need | Pick | Licence | Reason | Fallback |
|---|---|---|---|---|
| Base components | shadcn/ui + Radix (copy-in) | MIT | Matches our stack | None |
| Step cards, tool calls, approve or reject | AI Elements (copy-in, selected files: agent, tool, confirmation, plan, task, checkpoint) | Apache-2.0 | `Confirmation` covers the inbox approve or reject pattern | Build from shadcn |
| Span tree and waterfall | Own build; reference AgentPrism | Ours | No package fits | AgentPrism tree (copy-in) |
| Diffs | `@pierre/diffs` | Apache-2.0 | Shiki theming; React API; active | `@git-diff-view/react` (MIT) |
| Logs and sandbox terminal | `@xterm/xterm` + `@xterm/addon-fit` | MIT | ANSI-correct, mature | `@melloware/react-logviewer` (MPL-2.0) |
| Runs, scorers and inbox tables | `@tanstack/react-table` + `@tanstack/react-virtual` | MIT | Headless; virtualised for long lists | None |
| Charts | `recharts` (via shadcn chart pattern) | MIT | Mature | visx |
| Markdown for plans, reviews and PR bodies | `streamdown` | Apache-2.0 | Streaming-aware | `react-markdown` (MIT) |
| Workflow graph (optional) | `@xyflow/react` | MIT | Only if we draw the retry loop | None needed for v1 |

Not in v1: dnd-kit (no kanban), react-virtuoso (TanStack Virtual is enough), Monaco (diffs are read-only), nivo, Tremor, assistant-ui (chat only), a separate stepper package (build the stepper from primitives).

Decisions for the owner:
- Copy-in files versus "never patch": the owner's rule allows copy-in components, but AI Elements and AgentPrism are meant to be edited after copying. If "never patch" also covers edits to copied files, wrap them in our own components instead.
- Tailwind version: AgentPrism needs Tailwind 3. Check the dashboard's Tailwind version before choosing it.

### Gaps
- I installed or rendered nothing. There are no bundle sizes, accessibility checks or runtime tests.
- Pierre, Streamdown and AI Elements APIs were read from READMEs and file names only.
- Tailwind v4 compatibility of shadcn, AI Elements, Pierre, Streamdown and xterm is unverified.
- Whether xterm stays responsive on very large logs (100k+ lines) is untested. Scrollback size is configurable.
- Layout libraries for the graph (dagre, elkjs) were not evaluated.
- Not reviewed: Linear's inbox (no source), Vercel templates, shadcn dashboard blocks, MUI X.
- The TanStack Table v9 migration notes were not read.
- Third-party star and download counts conflict across sources. I used only GitHub API and npm registry values.
