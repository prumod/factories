# Warp Factories screens and open-source coding-agent platforms

Research notes, dated 2026-11-17.

Scope: what each Warp Factories screen contains, and which free, open-source platforms cover those screens. The Warp facts come from docs.warp.dev pages read through a summarizing fetch tool, plus search snippets where the note says so. The OSS facts come from GitHub pages read the same way, plus search snippets where noted. The fetch tool summarizes with a small model, so quotes must be checked on the live page before anyone repeats them. No candidate was installed or run. The GitHub pages showed no commit or release dates, so no "active late 2026" claim is verified. Star counts are snapshot values with no date.

This file does not repeat the earlier Warp report, `reports/Warp Factories how it works.md`. It covers screen contents only. The search used about 34 tool calls, above the usual budget, because the candidate list was wide.

## Key question 1: What does each Warp Factories screen contain, and what does the user do there?

### Takeaway
Warp's docs describe each screen in one or two lines. The screens for daily work are Home (the "Waiting on you" queue), Runs, the factory Dashboard and Automations. Scorers, Self-improvement and Benchmarks measure runs and propose changes. No page describes a count badge. The name "Inbox" is inconsistent across sources (see Gaps).

### Cited Findings

**Team-level sidebar**

- **New Chat**: pick a factory in the dropdown under the prompt box, type the request, and send it to that factory's foreman. [Factory dashboard](https://docs.warp.dev/factories/factory-dashboard/)
- **Home, "Waiting on you"** (the user's sidebar label is Inbox; the docs call this view Home): the default status filter. It lists items directed to you across your factories. Item types: Asked question, Answered question (information only), Spec review, PR review, Blocked, Failed. [Factory home](https://docs.warp.dev/factories/factory-home/); [Factory inbox](https://docs.warp.dev/factories/factory-inbox/)
- **Clearing items**: an item clears when it is no longer relevant. A PR review clears when a review is submitted, or when the PR is merged or closed. A question clears when its answer is submitted. You can click "Mark as resolved"; "Undo" restores an item. Opening an item marks it read, not resolved. Resolving does not delete the run. [Factory inbox](https://docs.warp.dev/factories/factory-inbox/)
- **Scope**: Home is personal. Waiting on you includes GitHub PR review requests on other people's work. [Factory home](https://docs.warp.dev/factories/factory-home/)
- **Runs**: the dashboard page says "Runs you can access across your team." The Home page says its run views "show only factory runs you started." The two statements conflict. [Factory dashboard](https://docs.warp.dev/factories/factory-dashboard/); [Factory home](https://docs.warp.dev/factories/factory-home/)
- **Run detail**: a timeline and cost, a Sub-agents tab for child runs, and "View session," which follows the agent and lets you send follow-up instructions while the sandbox is active. [Factory dashboard](https://docs.warp.dev/factories/factory-dashboard/)
- **MCPs and apps**: named only; the contents are not described. [Factory dashboard](https://docs.warp.dev/factories/factory-dashboard/). A related item is the Factory MCP, which lets a local coding agent send work to a factory, take it over locally, and hand it back. [Factories overview](https://docs.warp.dev/factories/)
- **Secrets**: the sidebar entry is titled "Managing factory secrets." Its contents are not described on the pages read. [Factories overview](https://docs.warp.dev/factories/). The earlier report covers the secret model: execution secrets come from a per-agent allowlist, and inference keys never enter the sandbox.
- **Usage** (the bottom-left "Usage available" label is not described on any page read). Per a search snippet of Warp's credit docs, the balance, included allowance and reset date sit under Settings > Billing and usage. The included allowance is used first. Once funds run out, runs stop with an insufficient-credits error. Charges track billable active agent time. The pricing pages disagree on the overage rate: one says API rates, another says 20% above API rates. [Platform credits](https://docs.warp.dev/support-and-community/plans-and-billing/platform-credits/) (search snippet, page not opened); [Insufficient credits error](https://docs.warp.dev/factories/api-and-sdk/troubleshooting/errors/insufficient-credits.md) (search snippet)

**Factory-level screens (after you select a factory)**

- **Dashboard**: a date-range filter. It shows Autonomy, PR cycle time and Cost per PR, plus opened vs. merged PRs and a run-breakdown chart. Scorer cards appear when Scorers exist. Expanding Cost per PR lists the most expensive PRs. The page gives no formula for Autonomy. [Factory dashboard](https://docs.warp.dev/factories/factory-dashboard/)
- **Agents**: lists the factory's agents. You can create or edit them (instructions, models, harnesses, tools). [Factory dashboard](https://docs.warp.dev/factories/factory-dashboard/)
- **Automations**: define triggers. The options are a schedule (including cron), GitHub, Linear, Slack or Jira events, or delivery to a custom webhook. The editor is read-only when the definition lives in an external repo. The **Webhooks** tab creates webhooks, copies URLs, rotates secrets and shows the delivery log. [Factory dashboard](https://docs.warp.dev/factories/factory-dashboard/)
- **Factory definition**: appears only on Warp-managed factories. You browse and edit definition files. Saving validates the definition and commits all changes together. Agent-proposed changes appear as a spec review on Home, where you can comment on the diff, select "Request changes," or select "Approve & merge." The tab is hidden for GitHub-backed factories, where you edit through pull requests. [Factory dashboard](https://docs.warp.dev/factories/factory-dashboard/). For GitHub-backed mode, the repo holds the definition, the web app shows it read-only, and a merge to `main` updates the factory. [Earlier report, section "Versioned files define every agent, trigger and sandbox"](../../reports/Warp%20Factories%20how%20it%20works.md)
  - Answer to "editable in UI? synced with git?": on Warp-managed factories, yes, you edit in the UI and Warp commits. The docs do not say whether those commits are mirrored to a git repo you own. On GitHub-backed factories, the UI is read-only and git is the source.
- **Scorers**: an LLM-based judge of finished runs from the agents you pick. Configuration fields: agents evaluated, judge instructions, judge model, classifications (each with a score), pass threshold, and sample rate. Each evaluation records "a classification, score, and reasoning." The page says a Scorer does not produce a numeric grade alone. Results appear on the dashboard's Scorers page. Scorers can also be defined in files as `scorers/<name>/scorer.md`. [Scorers](https://docs.warp.dev/factories/measure-and-improve/scorers/)
  - The page does not say a Scorer can block or gate a run. It evaluates after completion.
- **Self-improvement**: lists the PRs that follow-up runs opened after Scorer failures. A failure is any score below the Scorer's pass threshold. Self-improvement is turned on per Scorer. A scheduled check starts a run for an agent after 25 distinct unreviewed failures, or when its oldest unreviewed failure is seven days old. "Run now" starts an ad hoc run for any agent with one unreviewed failure. On GitHub-backed factories, `selfImprovement.failedRunThreshold` in `factory.yaml` sets the count trigger, from 1 to 50. Each PR has a "Regressions addressed" section that links the failing runs and Scorer results. A change can target app code or the factory itself (prompts, skills, config). Reviewers come from `reviewerType`: `admins` (default), `team`, `custom` (listed in `reviewerEmails`), or `none`. Unless the type is `none`, Warp requests one eligible reviewer at random. Nothing is applied without review. [Self-improvement](https://docs.warp.dev/factories/measure-and-improve/self-improvement/)
  - Badge: the page describes no count or badge. The 25-failure figure is a trigger threshold, not a displayed number.
- **Benchmarks**: compares agent configurations on fixed tasks. In the UI, click Benchmarks, then New, choose the agent, and add tasks. A task starts from a completed run or from scratch. Each task needs a prompt and "Correctness criteria," which the built-in Correctness Scorer uses to judge success. Version-controlled factories define suites in `benchmarks/<suite-slug>/suite.yaml` and tasks in `benchmarks/<suite-slug>/tasks/<task-slug>.yaml`. At launch, you choose a harness and model (or a custom router) and a runner for each configuration, plus Scorers and repetitions. Results: an overall recommendation (when two or more configurations are comparable), recommendations for efficiency and lowest cost, a comparison chart, an overall table with per-Scorer averages, Scorer grids, and trial details (run time, cost, scores). Cost includes Scorer usage. The docs say to read results "as a comparison, not as a universal model ranking." Applying a result is a manual step. [Benchmarks](https://docs.warp.dev/factories/benchmarks/)
- **Settings**: Identity (name, avatar, Foreman name), Repositories, Pull request authorship, Analysis model, Runners, Integrations, and Deletion (irreversible). Externally managed settings are read-only. [Factory dashboard](https://docs.warp.dev/factories/factory-dashboard/)

**Warp's own summary of the measurement features**: Scorers "classify runs against your criteria." Self-improvement "proposes changes for review." Benchmarks "compare configurations on the same tasks." [Factories overview](https://docs.warp.dev/factories/)

**Source conflict, not opened**: a search snippet of Warp's engineering blog says built-in Scorers cover code quality, efficiency and task compliance. The Scorers page does not mention built-in Scorers, and the Benchmarks page names only the built-in Correctness Scorer. [Engineering self-improving factories](https://www.warp.dev/blog/engineering-self-improving-software-factories) (search snippet only)

### Inferences
- The sidebar "Inbox" is most likely the same item list as Home's "Waiting on you" view, because the item types match. The docs do not confirm this.
- The Self-improvement badge probably counts something awaiting action, such as proposed PRs or open follow-up runs. This is a guess. Check the live UI.
- Autonomy has no stated formula. Do not copy the label without defining it.
- Scorers do not gate merges, per the pages read. The merge gate is repository branch protection, as the earlier report concluded.

### Gaps
- Inbox vs. Home: one search snippet describes a separate global Inbox limited to tasks you started. The fetched docs describe only Home and never name an Inbox. Needs a live check.
- Runs scope conflicts (team-wide vs. only runs you started).
- Secrets, MCPs and apps, and sidebar Integrations: no contents found in the docs read.
- Usage: the credits page was seen only as a search snippet, and the bottom-left label is not documented.
- Self-improvement badge: not documented.
- Warp launch videos and changelogs: not reviewed in this pass.

## Key question 2: Which OSS project is closest to Warp's factory dashboard?

### Takeaway
ProPR (integry/propr) is closest to the factory flow. A GitHub label starts a run. The web dashboard has an attention queue and per-run records with cost. Each run gets its own worktree and container. Mission Control (builderz-labs/mission-control) is closest in screen breadth, but it takes work from its own task board, not from GitHub issues. Agent Orchestrator's "Needs you" lane is the closest match to Warp's Waiting on you view, but it is a desktop app. No candidate natively provides Scorers, Self-improvement or Benchmarks.

### Cited Findings

**Screen matrix.** Verdict key: NATIVE = shipped in the product's UI. PLUGGABLE = provided through an extension point such as config files, MCP or a plugin. BUILDABLE-ONLY = not provided; you would build it on top. N/A = not relevant to that product. "?" = not verified in the sources read. "*" = evidence from a summary or search snippet, not from a run. Each cell is backed by the candidate's evidence list below, which holds the links.

| Warp screen | ProPR | Mission Control | Agent Orchestrator | OpenHands Agent Canvas* | GitHub Agentic Workflows | Coder Tasks* | OpenAI Symphony* |
|---|---|---|---|---|---|---|---|
| New Chat | NATIVE (Planner Studio) | BUILDABLE-ONLY | NATIVE | NATIVE | N/A | NATIVE | N/A |
| Inbox / Waiting on you | NATIVE (attention queue, Inbox) | NATIVE (task board, approvals) | NATIVE ("Needs you" lane) | BUILDABLE-ONLY | N/A (GitHub notifications) | BUILDABLE-ONLY | BUILDABLE-ONLY |
| Runs and run detail | NATIVE (per-run records) | NATIVE (task board, agent sessions) | NATIVE (worker chat, files, terminal) | NATIVE | N/A (Actions run view) | NATIVE | BUILDABLE-ONLY |
| Dashboard metrics | NATIVE, partial (activity, historical stats) | NATIVE, partial (fleet, pipeline, cost views) | BUILDABLE-ONLY | BUILDABLE-ONLY | N/A | BUILDABLE-ONLY | BUILDABLE-ONLY |
| Agents | NATIVE (agent and model per issue) | NATIVE (registration, heartbeats, config) | NATIVE (agent and model per task) | NATIVE (Agent Servers added in UI) | PLUGGABLE (engine in frontmatter) | PLUGGABLE (templates, MCP) | BUILDABLE-ONLY (Codex only) |
| Automations | NATIVE (issue label); schedules ? | NATIVE (schedules); issue trigger BUILDABLE-ONLY | BUILDABLE-ONLY | NATIVE (schedules, webhooks, GitHub) | PLUGGABLE (Actions triggers) | ? | NATIVE (Linear polling only) |
| Scorers | BUILDABLE-ONLY (`/review` gives a per-PR score) | BUILDABLE-ONLY ("evals" listed, not described) | N/A | N/A | N/A | N/A | N/A |
| Self-improvement | BUILDABLE-ONLY (`/ultrafix` fixes one PR) | BUILDABLE-ONLY | N/A | N/A | BUILDABLE-ONLY (per-run CI investigation) | N/A | N/A |
| Benchmarks | BUILDABLE-ONLY (same issue, several model labels) | N/A | N/A | N/A | N/A | N/A | N/A |
| Factory definition | BUILDABLE-ONLY (not described) | N/A | N/A | BUILDABLE-ONLY | NATIVE (repo files, no UI editor) | ? | BUILDABLE-ONLY |
| Settings | NATIVE (GitHub App, repos) | NATIVE | NATIVE (CLI, mobile pairing) | NATIVE | N/A | NATIVE | ? |
| Secrets | ? | ? | ? | ? | ? | ? | ? |
| MCPs and apps | PLUGGABLE (MCP chat clients create work) | ? | ? | ? | ? | PLUGGABLE (MCP for custom agents) | ? |
| Usage / cost | NATIVE (per-call cost in run records) | NATIVE (token and cost views) | ? | ? | N/A | ? | ? |

**Per-candidate evidence**

**ProPR (integry/propr)**
- Licence: Apache-2.0. 34 stars, 9 forks. Latest release 0.9.1, which the project calls pre-1.0. No commit or release date shown. [Repo](https://github.com/integry/propr)
- Work trigger: adding the `AI` label to a GitHub issue starts work. A model label such as `llm-claude-opus55` selects the agent. On a PR, `/review` gives grouped findings and a score, `/fix` applies them, and `/ultrafix` repeats review and repair until a target score is reached. Ordinary review comments also prompt follow-up commits. Assignment is not a trigger. [Repo](https://github.com/integry/propr)
- UI: Dashboard (activity summary, attention queue, running work, completed results, historical stats); Planner Studio (plans in chat and creates GitHub issues); per-run records (prompts, streamed logs, commits, per-call cost); an Inbox across browser, installed PWA and desktop, with notification settings per person and repository; a desktop app in release candidate. [Repo](https://github.com/integry/propr)
- Isolation: each run gets its own branch, Git worktree and Docker container. An outbound allowlist firewall exists but is off by default. [Repo](https://github.com/integry/propr)
- Self-host: Linux amd64 with Docker and Node 22 or 24. Setup uses the `propr-cli` npm package. Bring your own GitHub App, or use the optional hosted Connect relay. Single-task evaluation: 2 vCPU, 4 GB RAM, 20 GB disk. Regular use: 8 GB RAM or more. [Repo](https://github.com/integry/propr)
- Caveats: GitHub only, self-hosted only, pre-1.0. Usage and timing figures are the project's own claims.

**Mission Control (builderz-labs/mission-control)**
- Licence: MIT. About 6.5k stars and 139 forks on the fetched page; a directory listing showed 5.6k, so snapshots differ. The page says "Mission Control is alpha software." [Repo](https://github.com/builderz-labs/mission-control)
- Self-host: Node 22 or newer with pnpm for a source install, `install.sh --local`, or Docker (the `ghcr.io` image, port 3000). The first admin account is created at `/setup`. [Repo](https://github.com/builderz-labs/mission-control)
- Screens listed: Overview (active sessions, fleet status, task pipeline); Tasks (board from inbox to completion, plus quality review); Agents; Memory; Skills Hub; Schedules (cron calendar); Activity; Settings. Also listed: logs, token and cost views, alerts, webhooks, roles, approvals, audits, evals. [Repo](https://github.com/builderz-labs/mission-control)
- Work model: dispatches tasks to runtimes (OpenClaw, Claude Code, Codex). The page says it "does not replace their reasoning or tool loops." No GitHub issue or PR input is described. [Repo](https://github.com/builderz-labs/mission-control)

**Agent Orchestrator (OrchestratorInc/agent-orchestrator; the ComposioHQ path returned this page)**
- Licence: Apache-2.0. About 14.8k stars, 2.0k forks. No dates shown. [Repo](https://github.com/OrchestratorInc/agent-orchestrator)
- UI: desktop app for macOS, Windows and Linux, with iOS and Android companion apps. Kanban lanes: Working, Needs you, In review, Ready to merge. Sessions move between lanes by agent state, PR status, CI and reviews. A PR timeline shows failed checks and review comments. [Repo](https://github.com/OrchestratorInc/agent-orchestrator)
- Work model: you tell the project's main agent what to build in natural language. It plans and starts a worker per piece. No issue-tracker input (GitHub Issues, Linear, Jira) is documented. [Repo](https://github.com/OrchestratorInc/agent-orchestrator)
- Feedback loop: "Failed checks, review comments, and merge conflicts go back to the worker that owns the branch until the PR is approved." The page does not say whether this needs user action. [Repo](https://github.com/OrchestratorInc/agent-orchestrator)
- Isolation: local workers use git worktrees. Cloud workers run in vendor-hosted workspaces. Backend self-hosting is not documented on the page. [Repo](https://github.com/OrchestratorInc/agent-orchestrator)

**OpenHands (OpenHands/OpenHands)**
- Licence: "MIT license" per the repo sidebar. OpenHands Cloud is described as "our commercial offering." OpenHands Enterprise is also named. The page lists no feature differences between the open-source repo and the cloud products. About 93.6k stars, 12.5k forks. No dates shown. [Repo](https://github.com/OpenHands/OpenHands)
- UI: "Agent Canvas," described as "The self-hosted developer control center for coding agents and automations." It runs at localhost:8000, or at `/canvas` in the Docker image. [Repo](https://github.com/OpenHands/OpenHands)
- Isolation: with `OH_CONVERSATION_RUNTIME=docker`, each conversation runs in its own container. The npm launch has no sandbox, and the page warns that the agent then has broad access to host files. [Repo](https://github.com/OpenHands/OpenHands)
- Automations: run on a schedule or on webhook events. One example is "automatically decomposing GitHub issues into tasks." The page does not show how the GitHub trigger is configured. [Repo](https://github.com/OpenHands/OpenHands)

**GitHub Agentic Workflows (github/gh-aw)**
- Licence: MIT. About 5.6k stars, 630 forks. No release label such as "technical preview." Some releases (>= 0.83.3, < 0.85.4) were retired after a security vulnerability. The README says "Use it with caution, and at your own risk." [Repo](https://github.com/github/gh-aw)
- Definition: Markdown with YAML frontmatter (triggers, access, tools, engine). `gh aw compile` writes a `.lock.yml` that GitHub Actions runs. Built-in engines: GitHub Copilot, Claude Code, OpenAI Codex, Google Gemini, Pi. [Repo](https://github.com/github/gh-aw)
- Run view: no dashboard of its own is mentioned. Runs go through GitHub Actions. The page does not say where results appear; the Actions UI is an inference. [Repo](https://github.com/github/gh-aw)
- Note: runs execute on GitHub's infrastructure, not in your own sandbox.

**Coder Tasks (coder/coder), search snippet only**
- Licence: AGPL-3.0 core, with a paid Premium tier. The Community edition excludes the AI Gateway and Agent Firewall. Coder's docs versions disagree on some licensing detail. [Coder Tasks docs](https://coder.com/docs/@main/ai-coder/tasks) (search snippet)
- Tasks: an interface for running agents such as Claude Code and Aider on Coder workspaces. Each task gets its own workspace. Any MCP-capable terminal agent can be added. Coder recommends a template with narrower permissions for Tasks. [Coder Tasks docs](https://coder.com/docs/@main/ai-coder/tasks) (search snippet)
- GitHub-issue trigger: not seen in the sources. Not opened.

**OpenAI Symphony (openai/symphony)**
- Licence: Apache-2.0. About 28.1k stars, 2.9k forks. No dates shown. [Repo](https://github.com/openai/symphony)
- Status: "a low-key engineering preview for testing in trusted environments." The Elixir version is an "experimental reference implementation." [Repo](https://github.com/openai/symphony)
- Tracker: the README demo caption says Symphony "monitors a Linear board for work." GitHub Issues are not mentioned. [Repo](https://github.com/openai/symphony)
- Dashboard: none named in the README. A third-party write-up mentions structured logs and an optional HTTP dashboard. This is not confirmed in the repo. [Launch post, search snippet](https://openai.com/index/open-source-codex-orchestration-symphony/); [third-party write-up, search snippet](https://codex.danielvaughan.com/2026/04/28/openai-symphony-codex-orchestration-linear-autonomous-agent-workflows/)
- Architecture (third-party write-up, search snippet): a daemon polls the tracker, claims eligible issues, sets up isolated workspaces, and launches Codex App Server subprocesses. Vendor-reported figures include a sixfold rise in merged PRs in three weeks, which is unverified.

**Vibe Kanban (BloopAI/vibe-kanban)**
- Licence: Apache-2.0. About 28.7k stars. The page says "Vibe Kanban is sunsetting." No shutdown date appears. [Repo](https://github.com/BloopAI/vibe-kanban)
- UI: a kanban board for planning, plus per-task workspaces with a branch, terminal, dev server and built-in browser preview. Supports 10+ agents. No GitHub issue input. [Repo](https://github.com/BloopAI/vibe-kanban)

**Open SWE (langchain-ai/open-swe; the README brands it "Robin")**
- Licence: MIT, which does not cover `vendor/`. About 11.2k stars. [Repo](https://github.com/langchain-ai/open-swe)
- Status: "Under active development." "Expect breaking changes and rough edges." "We're not accepting issues or external contributions at this time." [Repo](https://github.com/langchain-ai/open-swe)
- Triggers: a dashboard, GitHub issues and PR conversations, Slack, Linear mentions or delegation, scheduled tasks, and opt-in PR review. No GitHub label or assignment trigger is described. [Repo](https://github.com/langchain-ai/open-swe)
- Sandbox: LangSmith is the default. The page says local execution "does not provide cloud sandbox isolation." It also says deploying as-is requires Managed Deep Agents. [Repo](https://github.com/langchain-ai/open-swe)

**Claude Squad (smtg-ai/claude-squad)**
- Licence: AGPL-3.0. About 8.8k stars. No dates shown. [Repo](https://github.com/smtg-ai/claude-squad)
- UI: terminal only ("A simple TUI interface"). Each task gets an isolated git workspace. GitHub touchpoints are the `s` key, which pushes a session branch, and the `gh` CLI prerequisite. No issue or PR linking. [Repo](https://github.com/smtg-ai/claude-squad)

**Sweep (sweepai/sweep)**
- The README now reads "Sweep: AI coding assistant for JetBrains" and links a JetBrains plugin. The old GitHub-issue-to-PR flow is not in the README. [Repo](https://github.com/sweepai/sweep)
- Licence: the fetched page showed no license line. Aggregators disagree: one lists Elastic License 2.0, and AlternativeTo lists "Open Source and Freemium" (search snippets). Not a current candidate.

**Kodus (kodustech/kodus-ai)**
- An AI code review agent, not a factory. Secondary sources say the community edition is AGPLv3 and the enterprise tier is commercial. The LICENSE file was not opened. [Repo](https://github.com/kodustech/kodus-ai); [Self-hosting page](https://kodus.io/self-hosted-ai-code-review/) (search snippets)

**Kilo Code (Kilo-Org/kilocode)**
- Agent Manager runs parallel agents and can open a PR from its review screen. Licence sources conflict. The README says MIT. Kilo landing pages say Apache-2.0 or MIT. The Gateway and Cloud backend are "Repository license" with no name. [Repo](https://github.com/Kilo-Org/kilocode/) (search snippet); [Open-source page](https://kilo.ai/landing/open-source) (search snippet)
- No self-hostable factory dashboard was verified.

**Other projects found, not checked**: VibeCtl (MIT, Go, React, MongoDB; multi-project view that includes issue tracking; search snippet only), amux (tmux manager for parallel Claude Code sessions), and ADHDev (AGPL, git-worktree dispatch; Reddit mention only). Plandex, Goose, Devon and Cline were not checked in this pass.

### Inferences
- ProPR's label trigger is closer to Warp's issue-assigned trigger than any other candidate's. Warp requires a label and an assignment together. No candidate documented an assignment trigger.
- Mission Control's screen set (Overview, Tasks, Agents, Schedules, Activity, cost views) matches Warp's Dashboard and Agents screens. Its work comes from its own board, so a GitHub-issue flow would need building.
- Agent Orchestrator's lanes match the Waiting on you design. It is a desktop app, not a web dashboard.
- Warp's Scorers, Self-improvement and Benchmarks have no native OSS counterpart in this set. The nearest pieces are ProPR's per-PR score and fix loop, and Mission Control's "evals," which are not described.
- Autonomy, PR cycle time and cost per PR can be computed from run records. No candidate states these metrics.

### Gaps
- No repo page showed activity dates. "Active late 2026" is unverified for every candidate.
- OpenHands, Coder, Symphony, gh-aw and Kilo were verified from summaries and snippets, not from a full README read or a run. The summarizing fetch may have dropped detail.
- Sweep's licence is unresolved.
- Plandex, Goose, Devon and Cline were not checked.
- No live screenshots were reviewed.

## Key question 3: Should the project adopt one of these as-is, or borrow ideas?

### Takeaway
Borrow ideas. Do not adopt. Each candidate misses at least one core part of the factory: GitHub-issue intake, sandboxed runs, or a control plane that fits a single factory. The candidates closest to the flow are early. ProPR is pre-1.0 with 34 stars. Mission Control is alpha. Symphony is a preview. Vibe Kanban is sunsetting. Adopting one would add a second control plane beside the existing OpenSandbox, SuperPlane and Postgres stack, which the single-factory, no-overengineering constraint rules out.

### Cited Findings
- ProPR is pre-1.0 (release 0.9.1) with 34 stars. [Repo](https://github.com/integry/propr)
- "Mission Control is alpha software." [Repo](https://github.com/builderz-labs/mission-control)
- Symphony is "a low-key engineering preview for testing in trusted environments." [Repo](https://github.com/openai/symphony)
- "Vibe Kanban is sunsetting." [Repo](https://github.com/BloopAI/vibe-kanban)
- gh-aw retired some releases after a security vulnerability. [Repo](https://github.com/github/gh-aw)
- Open SWE is "not accepting issues or external contributions at this time." [Repo](https://github.com/langchain-ai/open-swe)
- Warp's self-improvement starts at 25 unreviewed failures or seven days of age. [Self-improvement](https://docs.warp.dev/factories/measure-and-improve/self-improvement/)

### Inferences (recommendations; reversible; the user decides)
Borrow, in this order:
1. **Inbox as a view over runs.** Filter runs by state: asked question, spec review, PR review, blocked, failed. Clear items when the PR is merged or closed, or when the question is answered. Add "Mark as resolved" with undo. ProPR's attention queue and Agent Orchestrator's "Needs you" lane show the same idea. Cost: one query and one page.
2. **Run detail page.** Show a timeline, cost, child runs, and a follow-up message box while the sandbox is alive. This is Warp's "View session" idea. Source: [Warp factory dashboard](https://docs.warp.dev/factories/factory-dashboard/).
3. **Four dashboard numbers.** PRs opened vs. merged, PR cycle time, cost per PR, and an autonomy metric you define yourself. Warp gives no formula for Autonomy.
4. **Defer Scorers, Self-improvement and Benchmarks.** Warp's self-improvement waits for 25 failures or seven days, so a single factory needs run volume first. If built later, Scorers are an LLM judge with a pass threshold and sample rate.
5. **Do not build a UI editor for the definition.** Keep the definition in git, as Warp's GitHub-backed mode does. gh-aw uses the same files-as-workflow pattern.

Skip for now: the MCP and app catalog, a Secrets screen, a webhook manager, an agent editor, and a usage page. Add any of these only when a need appears.

### Gaps
- No candidate was installed. ProPR has the shortest documented local install path (Docker plus `propr-cli`), so it is the one trial worth running if a hands-on check is wanted.
- Warp's live UI was not viewed. The Inbox name, the self-improvement badge, the Usage page, and the Secrets and MCP screens need a logged-in look.
- Warp launch videos and changelogs were not reviewed.
