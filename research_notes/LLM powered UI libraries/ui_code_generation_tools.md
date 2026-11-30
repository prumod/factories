# UI code generation tools and agent-facing component registries

Snapshot: 2026-11-17. Goal: plain React, TypeScript, Tailwind and shadcn/Radix code that lives in our repo, which we own.

## How to read this note

- **Verified**: read in a primary source (repo, GitHub API, official docs) on 2026-11-17.
- **Unverified**: a lead, an aggregator, a search snippet, or sources that conflict. Nothing here was installed or run.
- Stars and push dates come from the GitHub API on 2026-11-17. "Page only" means the API was rate-limited, so the repo page was used.
- Scope: tools that make UI code at build time, and the registries and docs that agents use to write it. Runtime generative UI (the model picks components while the app runs) is covered in [generative_ui_frameworks.md](../../research_notes/LLM%20powered%20UI%20libraries/generative_ui_frameworks.md). Section 4d summarises it only.
- Method: the task asked for `deep-research/references/researcher.md` first. That file does not exist at the path given, nor under `~/.claude` or `~/.agents`. This pass used primary sources first and treated search results as leads.
- Other notes in this folder were not edited. [in_app_copilot_components.md](../../research_notes/LLM%20powered%20UI%20libraries/in_app_copilot_components.md) was not read.

## 1. Answers first

1. **Least-effort workflow.** Write one `DESIGN.md` in the dashboard app. It uses Google's open format (Apache-2.0). Add the shadcn MCP server and two skills to the implementer agent. Run one pilot screen through the factory. No new product is needed. Steps are in section 5.
2. **Tools to add to the agents.** Now: the shadcn MCP server, the shadcn skill, and Anthropic's `frontend-design` skill (Apache-2.0). Next: a Playwright MCP server for the reviewer, so it can screenshot the running dashboard. Add nothing hosted. Details in section 6.
3. **What to avoid.** Hosted generators that need their own service or paid credits (21st.dev, Builder.io, and Figma or Stitch in the loop). Runtime generative UI. Whole-app builders (bolt.diy, Dyad, llamacoder). Tools that clone websites or other products. Details in section 7.
4. **Correction to the existing report.** [reports/Agentic frontend UI libraries.md](../../reports/Agentic%20frontend%20UI%20libraries.md) lists shadcn's successor to AI SDK Elements as "Not yet assessable". It is now assessed. shadcn's "AI Elements" has 21 copy-in patterns. They include Trace, Terminal, Test Results, Stack Trace, Tool, Plan and Subagent. This is a candidate for the Run detail screen.

## 2. Corrections and new facts

- **shadcn AI Elements is real and copy-in.** Verified in the [shadcn changelog](https://ui.shadcn.com/docs/changelog/2026-10-ai-elements): "There is no package to install. Each pattern is a composition you copy into your project." Components installed from the old library "keep working". Install example: `pnpm dlx shadcn@latest add trace`. The old project's README says it "will be deprecated at the end of November 2026" ([vercel/ai-elements](https://github.com/vercel/ai-elements)). Its Apache-2.0 licence was read from its [LICENSE](https://raw.githubusercontent.com/vercel/ai-elements/main/LICENSE). The successor's licence was not read.
- **Two different "OpenUI" projects.** [wandb/openui](https://github.com/wandb/openui) is Apache-2.0 (22,765 stars, pushed 2026-11-05). It describes UI and renders it live, and its main output is UI code. [thesysdev/openui](https://github.com/thesysdev/openui) is MIT (15,297 stars, pushed 2026-11-17). It is a runtime renderer, so it belongs in section 4d.
- **Storybook's standalone MCP repo is archived.** [storybookjs/mcp](https://github.com/storybookjs/mcp) was archived on 2026-11-10. Its README says the addon moved into Storybook as of v10.6.0.
- **21st.dev pricing.** The [official pricing page](https://21st.dev/pricing.md), read today, differs from the aggregator sites. Aggregator prices of $11 to $14 and $20 a month are unreliable.
- **Builder.io pricing.** The [official pricing page](https://www.builder.io/pricing) shows Pro at $24 per user a month and Team at $40 per user a month, with 500 credits a month. An aggregator's "$99 Starter" figure conflicts with this.

## 3. What each kind of tool outputs

- **Copy-in source you own after copying:** shadcn registry and AI Elements, Magic UI, 21st.dev components (paid to fetch), tweakcn theme variables.
- **Generated code you keep:** screenshot-to-code, wandb/openui, Stitch and Builder.io exports, OpenKombai. FigmaToCode is GPL-3.0, so do not copy its code.
- **A whole project in another app, not in our repo:** bolt.diy, Dyad, llamacoder, open-lovable.
- **Edits our repo through our agent:** Onlook, on macOS only.
- **Renders at run time (a runtime dependency):** OpenUI renderer, json-render, A2UI, CopilotKit, Tambo. See section 4d.
- **Knowledge for agents, no UI code of its own:** shadcn MCP, shadcn skill and llms.txt, Storybook MCP, Context7, TanStack Intent, DESIGN.md, Playwright MCP (for checking screens).

## 4. Candidates

### 4a. Registries, skills and docs for agents

| Tool | Licence and cost | Output | Local? Claude? | Maturity (2026-11-17) | Verdict |
|---|---|---|---|---|---|
| [shadcn MCP server](https://ui.shadcn.com/docs/mcp) (`npx shadcn@latest mcp`) | MIT ([repo](https://api.github.com/repos/shadcn-ui/ui)). Free. | Lookup and add commands for copy-in code. Seven tools: `get_project_registries`, `list_items_in_registries`, `search_items_in_registries`, `view_items_in_registries`, `get_item_examples_from_registries`, `get_add_command_for_items`, `get_audit_checklist` ([source](https://raw.githubusercontent.com/shadcn-ui/ui/main/packages/shadcn/src/mcp/index.ts)). Tools appear to return command text, which the agent then runs (inferred from the helper name, unverified). | Local CLI. The public registry needs network. Claude Code is a documented client. | 128,390 stars; pushed 2026-11-17. | **Adopt.** It makes agents pick real shadcn components instead of inventing them. Private registries need a token. |
| [shadcn skill](https://ui.shadcn.com/docs/skills) (`pnpm dlx skills add shadcn/ui`) | Licence not stated on the docs page. Free. | Instructions only. Tells the agent to run `shadcn info --json` first, and gives composition rules (for example, `FieldGroup` for forms). Covers Tailwind v3 and v4. | Any agent that loads skills. | Part of shadcn (MIT). | **Adopt a copy** of the `SKILL.md`, not the installer. The copy then lives in our repo. |
| [shadcn llms.txt](https://ui.shadcn.com/llms.txt) | Free. | Index of about 110 doc pages (about 16 KB). Links to the registry JSON schema and MCP docs. | Plain text. | Current. | **Adopt as a link** from the skill. Do not vendor the whole file. |
| [shadcn AI Elements](https://ui.shadcn.com/docs/changelog/2026-10-ai-elements) | Copy-in source. Licence of the new files not read. | 21 patterns, for example Chat, Prompt Input, Reasoning, Tool, Plan, Subagent, Trace, Terminal, Test Results, Stack Trace, Checkpoint, Confirmation. Install per pattern with `shadcn add`. | Source code in our repo. | Launched October 2026. | **Evaluate** on the Run detail screen. The predecessor is deprecated (see section 2). |
| [Magic UI](https://magicui.design/docs/installation) | MIT ([repo](https://api.github.com/repos/magicuidesign/magicui)). Free components. Pro: "templates and 50+ premium components", offered at $199 as a single payment with "Get Lifetime Access" (docs page). | Copy-in code. Install with `pnpm dlx shadcn@latest add @magicui/globe`. | Source in our repo. | 23,335 stars; pushed 2026-11-17. | **Use selectively.** Its effects suit marketing pages more than an ops dashboard. Do not buy Pro for this. |
| [21st.dev / "21st MCP"](https://21st.dev/mcp.md) (formerly Magic MCP) | ISC for the [repo](https://github.com/21st-dev/magic-mcp) (6.6k stars). Generation is hosted and needs an API key. Free plan has no monthly AI credits. Builder $6 a month (yearly). Builder + AI $15 to $60 a year for 500 to 2,000 credits. Team $7.50 a seat a month (official [pricing](https://21st.dev/pricing.md)). | Components retrieved from a remote API. Generation (`generate`, `iterate_generation`) appears only when AI access is on. | Hosted. Works with Claude Code. | Stars 6.6k (page only). Push date not read. | **Avoid in the factory.** It sends requests to a paid hosted service and needs a new egress host. Fine for a human to browse. |
| [Storybook MCP](https://storybook.js.org/docs/ai/mcp/overview) (`@storybook/addon-mcp`) | MIT ([storybook](https://api.github.com/repos/storybookjs/storybook) at 91.6k stars, page only). Free. | Nine tools, for example `docs-list`, `docs-show`, `docs-show-story`, `stories-changed`, `test-run`. Runs at `localhost:6006/mcp` with the Storybook dev server. Does not require Chromatic. | Local. Any MCP client. | Standalone repo archived 2026-11-10; the addon moved into Storybook 10.6.0. Docs say "in preview". | **Skip in v1.** It needs a Storybook setup we do not have. Revisit only if we build a component catalogue. |
| [Context7](https://github.com/upstash/context7) | MIT (65k stars, page only). Hosted MCP at `mcp.context7.com` with an optional API key. | Version-specific library docs. Tools: `resolve-library-id`, `query-docs`. | Hosted. Works with Claude Code. | Active. | **Avoid in the factory.** Queries go to a hosted service (inferred from the hosted endpoint). For factory agents, vendor the docs instead. |
| [TanStack Intent](https://tanstack.com/intent/latest) (`@tanstack/intent`) | Licence not read. Free. | Agent skills shipped inside npm packages, versioned with each library. TanStack Table already ships them ([docs](https://tanstack.com/table/latest/docs/agent-skills)). Commands: `install`, `list`, `load <package>#<skill>`. | Local, from npm. | Alpha. Introduced March 2026 (secondary sources). | **Adopt when we add TanStack Table.** Review skill text first. A March 2026 blog warns that third-party skills can carry prompt-injection risk. |
| [TanStack llms.txt index](https://tanstack.com/llms.txt) | Free. | Index of 19 libraries. Each has its own file at `tanstack.com/<library>/latest/llms.txt`. No API signatures in the index. | Plain text. | Current. | **Use per library** when we add a TanStack package. |
| [Streamdown docs](https://streamdown.ai/llms.txt) | Licence per the existing report (Apache-2.0), not re-read here. | Full docs, about 214,000 characters. Covers props and Tailwind v4 setup. | Plain text. | Current. | **Reference only.** Too large to inline. Link from a skill. |
| Radix | No official `llms.txt` found. [radix-ui.com/llms.txt](https://www.radix-ui.com/llms.txt) returned 404. Third-party Radix MCP servers exist but were not vetted. | n/a | n/a | n/a | **Skip.** Read Radix behaviour from its docs. Read component source through the shadcn MCP's `view_items_in_registries`. |
| [Ant Design MCP](https://ant.design/docs/react/mcp) (`npx -y @ant-design/cli mcp`) | Licence not read. | Official MCP server, `llms.txt` and `llms-full.txt`. Vendor-published agent docs. | Local. | Tool names differ between the English and Chinese pages. | **Pattern example only.** Not our stack. It shows what a component vendor should publish. |
| Mantine, Chakra UI | Not found in one search. | n/a | n/a | n/a | **Unverified.** Not checked. |
| [Anthropic `frontend-design` skill](https://raw.githubusercontent.com/anthropics/skills/main/skills/frontend-design/SKILL.md) | Apache-2.0 ([LICENSE.txt](https://raw.githubusercontent.com/anthropics/skills/main/skills/frontend-design/LICENSE.txt)). Free. | Instructions only, framework-agnostic. Plan palette, type and layout first. Avoid the "SaaS card kit" (identical rounded cards and soft shadows). Use motion sparingly. Critique with screenshots. Sets an accessibility floor. | Any Claude Code setup. | Stars not read (API rate-limited). | **Adopt a copy**, keep the licence file. Its push for distinctive looks can clash with a dense, Linear-style dashboard. `DESIGN.md` must win on conflicts. |
| [Playwright MCP](https://github.com/microsoft/playwright-mcp) | Apache-2.0. Free. | Browser control. Key tools: `browser_snapshot` (accessibility tree) and `browser_take_screenshot`. | Local. Any MCP client. | 39.8k stars (page only). | **Adopt for the reviewer** in phase 2. It screenshots the running dashboard. The runner needs a browser, which the current image does not have. |

### 4b. Generators from screenshots or designs (the output is code we keep)

| Tool | Licence and cost | Output | Local? Claude? | Maturity (2026-11-17) | Verdict |
|---|---|---|---|---|---|
| [screenshot-to-code](https://github.com/abi/screenshot-to-code) | MIT. Free, self-hosted with our own API keys. | HTML and Tailwind, React and Tailwind, Vue and Tailwind, Bootstrap, Ionic. Does not use shadcn components unless we rewrite them. | Local (FastAPI backend, React/Vite frontend, or Docker Compose). Claude models supported. The page lists model names inconsistently. | 81,267 stars; pushed 2026-11-15. | **Optional, for prototypes only.** Use it on our own mock-ups. Do not use it to clone other products. |
| [wandb/openui](https://github.com/wandb/openui) | Apache-2.0. Free. | Generated UI code, rendered live. The exact output format is not fully specified on the page. | Local. Claude support not checked. | 22,765 stars; pushed 2026-11-05. | **Prototypes only.** It overlaps with screenshot-to-code. |
| [OpenKombai](https://github.com/gojodennis/OpenKombai) | MIT. Free. | React, Tailwind CSS and Lucide icons, from screenshots or design files. | Local, via Ollama (Llama 3.2 Vision, Qwen 2.5 Coder). | 24 stars, 11 commits, no releases. Activity unclear. | **Watch.** It is the only fully local screenshot-to-React tool found. Its output quality is untested. |
| Google Stitch | Closed, hosted by Google. Free tier: about 350 generations a month (third-party blogs, unverified). | HTML and CSS, Tailwind, React (JSX), Figma. Exports `DESIGN.md` (secondary sources). | Hosted. Connects to Claude Code through an MCP endpoint that needs an API key (community guides, unverified). | Launched March 2026 (secondary). No official MCP or pricing page found. | **Exploration only, for the owner.** Not in the factory loop until its official docs are read. |
| [Figma MCP server](https://developers.figma.com/docs/figma-mcp-server/) (remote at `mcp.figma.com/mcp`) | Closed. The desktop server needs a Dev or Full seat on a paid plan. Figma's guide lists the remote server as available across plans and seats. | Generates code from selected frames, and extracts variables and components. Frameworks not named on the page. | Hosted (remote). | Official. Rate limits not stated. | **Only if the owner designs in Figma.** Not needed to start. |
| [Builder.io Visual Copilot](https://www.builder.io/pricing) | Closed, paid. Pro $24 per user a month, Team $40 per user a month (official page). 500 credits a month per plan. | Exported code. Visual Copilot is not named on the official page. | Hosted. | Mature (vendor). | **Contrast only.** Paid, hosted, and metered by credits. |
| [FigmaToCode](https://github.com/bernaferrari/FigmaToCode) | GPL-3.0. Free Figma plugin. | React (JSX), Tailwind 3 and 4, Svelte, SwiftUI, Flutter. | Figma plugin. | 5.3k stars (page only); no release date shown. | **Avoid copying code.** GPL-3.0 would apply to our code. Using the plugin on a design is fine. |

### 4c. Whole-app builders and editors

| Tool | Licence and cost | Output | Local? Claude? | Maturity (2026-11-17) | Verdict |
|---|---|---|---|---|---|
| [Onlook](https://github.com/onlook-dev/onlook) | Apache-2.0 for the source. Free. Some assets carry other licences. | Visual editor on our real React and Tailwind code. The agent (our Claude Code or Codex account) edits files in our repo. | Local desktop app. macOS only: the page lists Apple Silicon and Intel builds. Windows "coming soon". No Linux build is published. | 27,234 stars; pushed 2026-11-17. | **Good for the owner on a Mac.** Not usable on this Linux host without a source build (untested). |
| [bolt.diy](https://github.com/stackblitz-labs/bolt.diy) | MIT. The WebContainers API has separate commercial terms. | Whole projects. Export by Git push, ZIP, or deploy to Netlify, Vercel or GitHub Pages. Does not say output goes into a repo we own. | Local (`pnpm run dev`). Ollama, LM Studio, or Claude with our keys. | 20,098 stars; pushed 2026-11-16. | **Avoid in the factory.** It builds a project in its own app, not components in ours. |
| [Dyad](https://github.com/dyad-sh/dyad) | Apache-2.0 for most files. `src/pro/` has a separate licence whose text is not in the repo's LICENSE file. | Whole projects, in a local desktop app. | Local, with our own keys. | 22,316 stars; pushed 2026-11-17. | **Avoid.** Do not copy anything from `src/pro/`. |
| [open-lovable](https://github.com/firecrawl/open-lovable) | MIT. | Recreates a website as a React app. | Not checked. | 28,918 stars; last push 2026-10-09. | **Avoid.** Cloning a website is the wrong goal for this dashboard. |
| [llamacoder](https://github.com/Nutlope/llamacoder) | MIT. | Claude Artifacts-style app generator. | Hosted inference through Together AI. No local option found. | 7.2k stars (page only). | **Avoid.** Not a different project from ex3ndr/llama-coder, which is a VS Code autocomplete extension (not checked in depth). |
| Lovable, v0, Magic Patterns | Closed, hosted. | Whole projects. | Hosted. | Not checked in this pass. | **Contrast only.** |

### 4d. Runtime generative UI (excluded by the owner's rule)

Each of these needs a runtime, so the generated screen depends on a library at run time. The owner's rule rules these out. Details, licences and star counts are in [generative_ui_frameworks.md](../../research_notes/LLM%20powered%20UI%20libraries/generative_ui_frameworks.md).

- **OpenUI renderer (thesysdev):** MIT. The model writes its own UI language, which a renderer shows at run time. C1 is an optional hosted API.
- **json-render (Vercel Labs):** Apache-2.0. The model picks from a component catalogue at run time.
- **A2UI (Google):** Apache-2.0. A wire protocol between an agent and a renderer.
- **CopilotKit:** MIT. A runtime between the frontend and the agent.
- **Tambo:** MIT for the front end. Its hosted cloud stops responding after 2026-10-31, per its self-hosting guide, so self-hosting needs three containers.

### 4e. Design systems, tokens and themes

| Tool | Licence and cost | Output | Local? Claude? | Maturity (2026-11-17) | Verdict |
|---|---|---|---|---|---|
| [DESIGN.md](https://github.com/google-labs-code/design.md) (Google Stitch, `@google/design.md`) | Apache-2.0. Free. | A plain file: YAML tokens (`colors`, `typography`, `rounded`, `spacing`, `components`) plus Markdown sections (Overview, Colors, Typography, Layout, Elevation, Shapes, Components, Do's and Don'ts). Linter: `npx @google/design.md lint DESIGN.md`. `export --format dtcg` writes a W3C-style file. | Local file. The linter runs from npm. Any agent can read a Markdown file. | 28,900 stars (page only). Status: alpha. | **Adopt the format** as our own file. Use the linter optionally. Keep it plain, because the spec may change. |
| [W3C Design Tokens Format 2025.10](https://www.w3.org/community/reports/design-tokens/CG-FINAL-format-20251028/) | Open. | Token interchange format. First stable version announced 2025-10-28 by the Community Group. | n/a | Stable per the group's repo. | **Note only.** Not needed for one web dashboard. |
| [Style Dictionary](https://github.com/style-dictionary/style-dictionary) | Apache-2.0. Free. | Turns tokens into CSS, JS or other platform files. Support for the W3C format was not verified. | Local. | 4.9k stars (page only). | **Skip in v1.** Tailwind and shadcn CSS variables are enough. |
| [tweakcn](https://github.com/jnsahaj/tweakcn) | Apache-2.0. Free. | Visual theme editor for shadcn and Tailwind. Output format is not stated on the page; it probably emits shadcn CSS variables (unverified). | Hosted at tweakcn.com, or local via Docker. | 10.6k stars (page only). | **Human use.** Pick colours once, then paste the variables into our `globals.css`. |
| [UI UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) | MIT. Free. | A skill with searchable design data: 80 UI styles (51 active), 192 palettes, 74 font pairings, 1,934 approved Google Fonts. Runs a Python `search.py` script that the agent executes. Installs for 25 agent tools, including Claude Code and the vendor. | Local (Python standard library, per the page). | 150.7k stars (page only). Release date not shown. | **Optional, after review.** It runs scripts the agent executes. Read them first. Skip for v1. |
| [Penpot](https://github.com/penpot/penpot) | MPL-2.0. Free. Self-hostable (Docker or Kubernetes). | Open-source design tool. Has an MCP server (in the repo's `mcp` directory). Its tools were not read. | Self-hosted. | 62.5k stars (page only). | **Option** if we want an open-source design tool instead of Figma. Not needed to start. |

## 5. Recommended workflow (least effort)

Steps 1 to 3 change the repo. Do them by hand, or as one factory issue.

1. **Write `DESIGN.md`** in the dashboard app folder. Put the rules in it, not screenshots of other products. Cover density, sidebar, table rows, status colours, type scale, spacing, radii, motion limits and a do and don't list. Take inspiration from the vendor, Linear, Vercel and GitHub Actions as written rules, not copies. Optionally lint with `npx @google/design.md lint DESIGN.md`.
2. **Set up shadcn.** Run `pnpm dlx shadcn@latest init` in the dashboard app and commit `components.json`. Run `pnpm dlx shadcn@latest mcp init --client claude` to add the MCP server to `.mcp.json`.
3. **Add skills.** Copy the shadcn `SKILL.md` and Anthropic's `frontend-design` `SKILL.md` into the implementer's agent skills folder. Keep each licence notice. Add a short `dashboard-design` skill of our own. It points to `DESIGN.md` and forbids new UI libraries unless the issue asks for one.
4. **Pilot one screen.** Use the Runs list as one factory issue. Check the PR against `DESIGN.md` by reading it and by viewing the screenshot.
5. **Then evaluate AI Elements** (Trace, Terminal, Test Results) on the Run detail screen.

## 6. Factory additions, ranked

Factory paths are relative to the repo root (`config/...`).

| Add | Where | Egress needed | Phase |
|---|---|---|---|
| shadcn skill (copied `SKILL.md`) | `config/agents/implementer/skills/shadcn/` | None | 1 |
| `frontend-design` skill (copied, licence kept) | `config/agents/implementer/skills/frontend-design/` | None | 1 |
| `dashboard-design` skill (ours, points to `DESIGN.md`) | `config/agents/implementer/skills/dashboard-design/` | None | 1 |
| `DESIGN.md` | Dashboard app folder | None | 1 |
| shadcn MCP server (`npx shadcn@latest mcp`) | Implementer's MCP config | `registry.npmjs.org` (already allowed by the runner). `ui.shadcn.com` is probably needed at run time (unverified). | 1 |
| AI Elements patterns (copied in with `shadcn add`) | `components/ui/` in the dashboard app | `ui.shadcn.com` (unverified) | 1, evaluate on Run detail |
| TanStack Intent skills | Installed from the TanStack Table package | `registry.npmjs.org` | When Table is added |
| Playwright MCP server, with screenshots for the PR | Reviewer's MCP config | Needs a Chromium build and its download host (unverified). Current image is `node:22-bookworm-slim`, which has no browser. | 2 |

Egress notes:
- The core allowlist in [config/policies/egress.yaml](../../config/policies/egress.yaml) allows only GitHub and `api.anthropic.com`. The runner in [config/runners/linux-small.yaml](../../config/runners/linux-small.yaml) adds npm and PyPI.
- Add UI hosts to a UI-specific runner's `egress` list. Do not add them to the core policy, which applies to every factory.
- How MCP servers attach to an agent was not checked. Confirm in `docs/running.md` before wiring any of them.

## 7. Avoid

- **Hosted generators that become the source of code:** 21st.dev, Builder.io, and Stitch or Figma in the loop. Each one adds a paid service, a credential and an egress host.
- **Hosted doc services inside the sandbox:** Context7. Vendor the docs or use a skill instead.
- **Runtime generative UI:** OpenUI renderer, json-render, A2UI, CopilotKit, Tambo. The owner's rule excludes generated code that needs a runtime.
- **Whole-app builders:** bolt.diy, Dyad, llamacoder, Lovable, v0. They build a project in their own place, not components in our repo.
- **Cloning tools:** open-lovable, and screenshot-to-code on other products. Use other products as inspiration only.
- **Copyleft copy-in:** FigmaToCode (GPL-3.0). Do not copy code from `src/pro/` in Dyad either.
- **Deprecated libraries:** Vercel AI SDK Elements, which is deprecated at the end of November 2026.
- **Unreviewed third-party skills:** UI UX Pro Max runs scripts. Read any skill and its scripts before adding it.
- **The standalone Storybook MCP repo:** archived. Use the addon in Storybook 10.6 or later, if we ever add Storybook.

## 8. Unverified, and what would settle each

- **shadcn MCP at run time:** whether it fetches from `ui.shadcn.com`, and whether the sandbox allows it. Settle with one run inside the runner sandbox.
- **Licence of the new AI Elements files and the shadcn skill:** settle from each registry item or the repo's LICENSE file.
- **Google Stitch:** no official MCP or pricing page was found. The 350-generations figure comes from blogs.
- **Figma rate limits:** not stated in the guide read. Settle from Figma's plans page.
- **Radix, Mantine and Chakra agent docs:** no official `llms.txt` was found for Radix (404). Mantine and Chakra were not found in one search.
- **Magic UI MCP page:** not read. The licence comes from the repo.
- **Penpot MCP tools:** not read.
- **open-lovable:** only its stated purpose was read. Which services it calls was not checked.
- **Onlook on Linux:** no Linux build is published. A source build was not tried.
- **wandb/openui output format:** the page does not fully specify it.
- **OpenKombai quality:** 24 stars and no release. Untested.
- **UI UX Pro Max network calls:** the page says the scripts make no network calls. Not verified.
- **TanStack Intent:** alpha. Its licence was not read. A March 2026 blog reported an `intent list` bug in version 0.0.19.
- **Style Dictionary and W3C format support:** not verified.
- **Context7 data handling:** the privacy inference is from the hosted endpoint. The data-handling policy was not read.
- **Ant Design tool names:** the English and Chinese pages disagree.
- **Lovable, v0, Magic Patterns:** not checked.
- **No candidate was installed or run.** Every fit judgement rests on documentation and metadata.

## 9. Sources

Primary pages are linked inline in the tables above. The main ones:

- shadcn: [MCP docs](https://ui.shadcn.com/docs/mcp), [skills](https://ui.shadcn.com/docs/skills), [AI Elements changelog](https://ui.shadcn.com/docs/changelog/2026-10-ai-elements), [llms.txt](https://ui.shadcn.com/llms.txt), [MCP source](https://raw.githubusercontent.com/shadcn-ui/ui/main/packages/shadcn/src/mcp/index.ts)
- Pricing: [21st.dev](https://21st.dev/pricing.md), [Builder.io](https://www.builder.io/pricing)
- Storybook: [MCP overview](https://storybook.js.org/docs/ai/mcp/overview), [archived MCP repo](https://github.com/storybookjs/mcp)
- Design: [DESIGN.md](https://github.com/google-labs-code/design.md), [W3C 2025.10](https://www.w3.org/community/reports/design-tokens/CG-FINAL-format-20251028/)
- Factory config: [egress policy](../../config/policies/egress.yaml), [runner](../../config/runners/linux-small.yaml), [implementer agent](../../config/agents/implementer/agent.md)
