# Orchestration patterns in Warp Factories

Sources were read on 2026-11-16. Doc pages are cited by canonical URL. Example files are cited on GitHub, with line numbers from the raw files where useful. Blog posts were checked with WebFetch. Items marked "Unverified" have no source that states them.

## 1. Which examples exist, and which use multi-agent coordination?

### Takeaway
The repository has 15 example directories. Twelve define two or more agents. Examples 00 and 02 use all five default roles (foreman, triage, spec, implement, review). Example 26 is the closest match to the foreman + SPEC + IMPLEMENT + REVIEW pattern, and it has no TRIAGE agent.

### Cited Findings

Example table. "Agents" lists each `agentType` from the `agent.md` frontmatter. Each README is linked in the first column.

| Example | One-line description | Agents (agentType) | Multi-agent? |
|---|---|---|---|
| [00-warp-default-agents](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/00-warp-default-agents) | Editable config for Warp's five default agents, matching Warp's defaults as of August 20, 2026 (no automations). | FOREMAN, TRIAGE, SPEC, IMPLEMENT, REVIEW | Yes, as a template |
| [01-single-repo-quickstart](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/01-single-repo-quickstart) | Smallest useful factory: a `factory-ready` GitHub label routes to an implementer that opens a PR; a human merges. | FOREMAN, IMPLEMENT | Yes, two agents, no spec or review |
| [02-sdlc-issue-to-pr](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/02-sdlc-issue-to-pr) | Full engineering factory from Slack, Linear, and GitHub through triage, spec when needed, implementation, and separate review; adds a macOS mobile-build agent and a scorer. | FOREMAN, TRIAGE, SPEC, IMPLEMENT, REVIEW, CUSTOM (mobile-build, runner `macos-build`) | Yes, full pipeline |
| [03-multi-harness](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/03-multi-harness) | One role per harness: Warp Agent foreman, Claude Code implementer, Codex reviewer. | FOREMAN, IMPLEMENT, REVIEW | Yes, no spec or triage |
| [04-code-review-only](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/04-code-review-only) | Single agent reviews each opened PR and posts advisory findings; a human decides. | FOREMAN (reviewer) | No |
| [05-ui-verification](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/05-ui-verification) | Single agent runs the app and checks labeled UI behavior in a browser, then posts evidence. | FOREMAN (verifier) | No |
| [06-common-automations](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/06-common-automations) | One maintenance agent started by CI failure, schedule, push, and Slack reaction triggers. | FOREMAN (maintainer) | No |
| [07-self-hosted-worker](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/07-self-hosted-worker) | The quickstart factory on a managed self-hosted worker (`workerHost: factory-worker`). | FOREMAN, IMPLEMENT | Yes, two agents |
| [08-slack-to-pr](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/08-slack-to-pr) | Slack mention starts work; progress and the PR link stay in the same thread. | FOREMAN, IMPLEMENT | Yes, two agents |
| [10-linear-to-pr](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/10-linear-to-pr) | Linear delegation or mention starts work; the PR is attached to the issue. | FOREMAN, IMPLEMENT | Yes, two agents |
| [11-jira-to-pr](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/11-jira-to-pr) | Jira Cloud assignment or mention starts work; the PR link is posted on the work item. | FOREMAN, IMPLEMENT | Yes, two agents |
| [12-github-assigned-issue](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/12-github-assigned-issue) | Assigning a labeled GitHub issue to the factory starts one bounded change; the PR is linked on the issue. | FOREMAN, IMPLEMENT | Yes, two agents |
| [24-monorepo-product](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/24-monorepo-product) | Scopes the factory to `apps/web` in a monorepo; shared-package edits are declared in a draft PR. | FOREMAN, IMPLEMENT, REVIEW | Yes, no spec |
| [25-related-services](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/25-related-services) | Coordinates a Go API and a Node consumer; one PR per repo, merged provider first. | FOREMAN, IMPLEMENT, REVIEW | Yes, no spec |
| [26-product-change-implementation](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/26-product-change-implementation) | Two automations: `factory-ready` writes a spec in a draft PR and stops; a human adds `spec-approved` to start implementation and review. | FOREMAN, SPEC, IMPLEMENT, REVIEW | Yes, closest to the target pattern (no TRIAGE) |

Sources for the table: the example READMEs and `agent.md` frontmatter linked above, and the default-agent roles in [About factory agents](https://docs.warp.dev/factories/factory-agents/). The rule that exactly one agent is the foreman (`agentType: FOREMAN`, alias `MAIN`) is in [01 README](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/01-single-repo-quickstart/README.md).

Role definitions:
- Foreman: [About factory agents, "Foreman"](https://docs.warp.dev/factories/factory-agents/). It is the only default agent that talks to the requester.
- Triage, spec, implement, review: the same page, in its "Triage", "Spec", "Implement", and "Review" sections. The spec agent produces a draft PR. The review agent "doesn't approve or merge the pull request."
- Review verdict is advisory: [How Factories work, "Reviewing"](https://docs.warp.dev/factories/how-factories-work/).

Notes on the examples:
- Example 00 has no automations folder. It is a configuration template, not a trigger-driven factory.
- Example 02 is the only example with a CUSTOM agent. It also has a scorer with `selfImprovement: true` and `samplingRate: 25` ([scorer.md](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/02-sdlc-issue-to-pr/scorers/task-compliance/scorer.md)).
- Example 03 sets the harness per agent. The implementer uses `harness.type: claude` with model `opus`. The reviewer uses `harness.type: codex` with model `gpt-5.3-codex` ([03 implementer](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/03-multi-harness/agents/implementer/agent.md), [03 reviewer](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/03-multi-harness/agents/reviewer/agent.md)).
- Example 07 sets `workerHost` for a managed self-hosted worker. The docs say managed self-hosting requires an Enterprise plan ([How Factories work, infrastructure](https://docs.warp.dev/factories/infrastructure-and-security/)).

### Inferences
- The multi-agent examples split by role, not by repository. Examples 24 and 25 add a reviewer to the implementer-foreman pair, and no example adds a TRIAGE agent without the spec agent.
- Example 26 shows the human gate as a separate automation run, not as a waiting agent. Section 2 covers this.

### Gaps
- The examples do not show an agent-count limit. No example has more than one implementer for the same work item.

---

## 2. How does one agent hand work to another? Does the delegating agent wait?

### Takeaway
In factories, the foreman hands work to a configured agent with the `run_agents` tool, which the docs name. Prompts in the examples refer to this only as "dispatch the X agent" and never name the tool. Follow-up messages to an existing child conversation are the documented way to send revisions. Whether the foreman's own run stays alive while children work is not stated. The docs describe event-driven observation and "keep waiting" as an option, and the examples are written so the foreman stops at human gates.

### Cited Findings

Mechanism (factories):
- "The foreman uses `run_agents` to dispatch configured factory agents. It receives a list of available agents and their unique IDs (UIDs)." It sets `remote` to run the child in the cloud and supplies `agent_run_configs[].agent_identity_uid`. The `name` field only labels the run; by default, the child uses the selected agent's environment, runner, host, harness, and model. ([Creating custom agents, "Dispatch a configured agent"](https://docs.warp.dev/factories/factory-agents/creating-custom-agents/))
- The example prompts use this as a convention: "Dispatch the spec agent with the issue reference" ([26 foreman, line 31](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/26-product-change-implementation/agents/foreman/agent.md#L31)). No example file contains the string `run_agents`.
- Per-child metadata: `run_agents.metadata` sets batch values and `agent_run_configs[].metadata` sets per-child values. Limits: 20 keys per run, 256-byte values ([Creating custom agents, "Select a setup profile"](https://docs.warp.dev/factories/factory-agents/creating-custom-agents/)).
- Access control on who can start an agent: `spawnableBy` in `agent.md`. Omitted means only the foreman; an empty list means none; a named list means exact agent names ([Factory definition syntax, `agent.md` fields](https://docs.warp.dev/factories/factory-as-code/)). The docs do not say how this is enforced.
- Continuing work: the default foreman prompt says "Subagents keep their conversation and their context after they complete. Send subsequent work to the agent that already has the context, as a follow-up message in its conversation. Do not dispatch a new agent for it." ([00 foreman, Follow-ups](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/00-warp-default-agents/agents/foreman/agent.md)). Example 25 sends review findings to the implementer as a follow-up in its existing conversation ([25 foreman, line 35](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/25-related-services/agents/foreman/agent.md#L35)). The API for this is `POST /api/v1/agent/runs/{runId}/followups` ([Factory endpoints, "Continue and monitor the run"](https://docs.warp.dev/factories/factory-api/)).
- Idle availability for follow-ups: `idleTimeoutMinutes` (1 to 60) keeps a completed session available. Without a value, the default is 10 minutes, or 60 minutes for an orchestrated child run ([factory-as-code](https://docs.warp.dev/factories/factory-as-code/)).

Mechanism (ad hoc orchestration, outside factories):
- One parent and its direct children. "Orchestrations today are exactly one level deep" ([Multi-agent orchestration, "The parent/child model"](https://docs.warp.dev/platform/orchestration/)).
- Each agent has an inbox addressed by agent ID. Messages are "durable, server-backed." A child in a terminal state "is still addressable by its agent ID and will wake up to handle follow-up instructions" ([Multi-agent orchestration, "Messaging between agents"](https://docs.warp.dev/platform/orchestration/)).
- Lifecycle states: `INPROGRESS`, `SUCCEEDED`, `FAILED`, `BLOCKED`, `ERROR`, `CANCELLED`. The parent "observes these events to decide what to do next (keep waiting, send a follow-up, spawn a replacement, finish) without polling any child" ([same page, "Run state transitions"](https://docs.warp.dev/platform/orchestration/)).
- Child prompts come from the parent at spawn time. The model, harness, and execution settings apply to every child in the batch ([same page, "How a child agent is configured"](https://docs.warp.dev/platform/orchestration/)).
- Approval: `/orchestrate` and `/plan` require user approval before any child launches ([same page, "Approval mode"](https://docs.warp.dev/platform/orchestration/)). The API equivalent is `mode: orchestrate` on `POST /agent/runs`. Caller-driven fan-out sets `parent_run_id` on each child ([Running orchestrated agents, "Starting an orchestrated run from the API"](https://docs.warp.dev/platform/orchestration/multi-agent-runs/)).
- Named factory-agent dispatch "has its own resource configuration" ([Multi-agent orchestration, intro](https://docs.warp.dev/platform/orchestration/)).

Waiting behavior, as stated:
- The fan-out pattern "waits for all of them to complete and merges their results." The DAG pattern "waits on their state transitions" ([Multi-agent orchestration, "Common patterns"](https://docs.warp.dev/platform/orchestration/)).
- Local-to-cloud: "The parent keeps working while children execute in parallel" ([same page, "Where parent and child agents can run"](https://docs.warp.dev/platform/orchestration/)).
- A blocked child shows as `BLOCKED`. "The parent's transcript also reflects the child's BLOCKED state so the parent can wait, send a follow-up, or cancel the child" ([Orchestration notifications](https://docs.warp.dev/agents/capabilities/agent-notifications/)).

Human gates in example prompts:
- Example 00 foreman stops at PR hand-off. "Stopping here is not completion" ([00 foreman, PR hand-off](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/00-warp-default-agents/agents/foreman/agent.md#L48)).
- Example 26 `factory-ready` automation: "Comment on the issue with the spec pull request link... Then stop. Do not start implementation" ([26 foreman, "On factory-ready" step 5](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/26-product-change-implementation/agents/foreman/agent.md#L33)). The `spec-approved` automation is a separate trigger: "Do not assume a previous run exists." Both automations say this. The `factory-ready` automation adds "Read the issue's current state first" ([factory-ready automation.md, lines 9-10](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/26-product-change-implementation/automations/factory-ready/automation.md#L9-L10); [spec-approved automation.md, line 9](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/26-product-change-implementation/automations/spec-approved/automation.md#L9)).
- Example 02 foreman waits in-procedure: "Wait for the mobile-build result before handing off the work" ([02 foreman, line 34](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/02-sdlc-issue-to-pr/agents/foreman/agent.md#L34)).
- Example 26 caps revisions: "Send the unambiguous findings back ... as a follow-up in its conversation, once. Do not run the review again on the revision" ([26 foreman, lines 50-51](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/26-product-change-implementation/agents/foreman/agent.md#L50-L51)).

Blog framing (no mechanism given): a WebFetch summary of the Warp blog describes subagents that take each stage of a work item to the next agent ([Warp blog](https://www.warp.dev/blog/open-infrastructure-for-building-a-software-factory)); this is a paraphrase, not a verbatim quote. The blog does not describe blocking or waiting between agents.

### Inferences
- The foreman's `run_agents` call is the mechanism for both fan-out and sequential hand-off. Example prompts are written as steps: dispatch, then react when the child reports.
- Example 26 avoids a waiting foreman. Each human gate ends the run, and a label event starts a new one. That pattern means no run has to stay alive across a human decision.
- The default and example prompts treat the foreman as event-driven: it is re-entered on merge notifications and on replies. That fits the docs' statement that events drive the next decision.
- The follow-up rule in the examples (send revisions to the existing child) relies on child conversations persisting after completion. The `idleTimeoutMinutes` field bounds how long that works.

### Gaps
- Unverified: whether a factory foreman's run stays alive while a child it dispatched is running. The docs describe the orchestration parent as observing events, and example 02 implies an in-run wait. No source states the mechanism for factory children.
- Unverified: whether `spawnableBy` is enforced by the platform or only documented.
- Unverified: what happens when `remote` is omitted from a `run_agents` call (local child or error). The docs show only `remote: {}`.
- Unverified: whether the `run_agents` permission in the CLI profile (`always_ask`, `always_allow`, `never_allow`, [CLI permissions and profiles](https://docs.warp.dev/agents/cli/permissions-and-profiles/)) applies to factory foremen. The page describes it only for the Warp Agent CLI.
- Unverified: whether child runs can be dispatched across factories.

---

## 3. How are runs started, tracked, retried, or stopped?

### Takeaway
Runs start from factory endpoints, automations (events and schedules), integrations, Factory MCP, or ad hoc orchestration. Tracking uses `GET /agent/runs/{runId}` and the Runs page. Platform retries cover only retryable infrastructure errors. Prompts cap their own retries (for example, one review cycle). Cancellation exists through the API and the Warp app, with several documented exceptions. Factory MCP has no cancel tool.

### Cited Findings

Start:
- Factory dispatch: `POST /api/v1/factory/{uid}/runs`. The only required field is `prompt`. Optional: `title`, `ticket_ref` (`<source>:<id>`), `ticket_url` ([Factory endpoints](https://docs.warp.dev/factories/factory-api/)).
- Automation triggers: GitHub `issue_labeled`, `issue_assigned`, `issue_mentioned`, `pull_request_*`, `workflow_run_completed`, `push`, `schedule` (`cron_fired`); Slack `app_mention`, `message_dm`, `reaction_added`; Linear and Jira `agent_session_created`; factory `work_item_stage_changed`; `webhook` ([Automation triggers](https://docs.warp.dev/factories/automation-triggers/)). Example trigger definitions are in the example `automation.md` files, for example [26 `factory-ready`](https://github.com/warpdotdev/warp-factory-examples/tree/main/examples/26-product-change-implementation/automations/factory-ready).
- Factory MCP: `send_task` creates a task or hands work back to an existing one ([Factory MCP, tool table](https://docs.warp.dev/factories/factory-mcp/)).
- Ad hoc: `oz agent run-cloud --prompt ... --environment ...`. The CLI "doesn't currently accept a parent run ID flag, so script-launched runs from the CLI are independent runs" ([Running orchestrated agents](https://docs.warp.dev/platform/orchestration/multi-agent-runs/)).

Track:
- `GET /api/v1/agent/runs/{runId}` returns state, `parent_run_id`, `conversation_id`, `session_link`, and `artifacts` ([Multi-agent orchestration, "Retrieving conversations and artifacts"](https://docs.warp.dev/platform/orchestration/multi-agent-runs/)).
- `GET /api/v1/agent/runs?ancestor_run_id=...` lists all descendants. `GET .../conversation` and `GET .../transcript` return the conversation and raw transcript ([same page](https://docs.warp.dev/platform/orchestration/multi-agent-runs/)).
- Run states named in the run endpoint docs: `QUEUED`, `INPROGRESS`, `SUCCEEDED`, `FAILED`, with the note that these are "the most common states" ([Agent & run endpoints quickstart](https://docs.warp.dev/factories/api-and-sdk/quickstart/)).
- Factory dashboard: the Runs page shows a timeline, cost, and a **Sub-agents** tab. The run page has **View session** for live follow-up ([Factory dashboard, "Inspect runs"](https://docs.warp.dev/factories/factory-dashboard/)).
- Home: the **Waiting on you** filter shows questions, spec approvals, PR reviews, and other items that need a person ([Factory dashboard, "Home"](https://docs.warp.dev/factories/factory-dashboard/)).
- Factory MCP tracking: `list_tasks`, `search_task`, `get_task`, `get_conversation`, `message_foreman`, `send_task`, `complete_task`, `list_notification_routes` ([Factory MCP](https://docs.warp.dev/factories/factory-mcp/)). "Sending work to a factory means you're no longer watching it" ([same page](https://docs.warp.dev/factories/factory-mcp/)).
- Notifications in ad hoc orchestration fire on the parent's conversation only ([Orchestration notifications](https://docs.warp.dev/agents/capabilities/agent-notifications/)).

Retry:
- Retryable platform errors are retried automatically before a task fails: `internal_error`, `resource_unavailable` ([Error reference](https://docs.warp.dev/factories/api-and-sdk/troubleshooting/errors/)).
- Capacity saturation (429): "Your task will be queued and retried automatically" ([Error reference](https://docs.warp.dev/factories/api-and-sdk/troubleshooting/errors/)).
- Failure types: `environment_setup_failed` (retry status not confirmed) and `infrastructure_timeout` (exceeded the maximum allowed runtime; "Retry the task. If it consistently times out, break the work into smaller ... subtasks") ([Error reference](https://docs.warp.dev/factories/api-and-sdk/troubleshooting/errors/)). The maximum runtime value is not given.
- Setup failure: "A setup command that exits with a nonzero status or runs longer than 30 minutes fails the run during environment setup" ([Runners](https://docs.warp.dev/factories/runners/)).
- Prompt-level retry caps: example 26 sends findings back "once" ([26 foreman, lines 50-51](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/26-product-change-implementation/agents/foreman/agent.md#L50-L51)).

Stop:
- `POST /api/v1/agent/runs/{runId}/cancel` cancels a run that is "queued or in progress" ([Agent & run endpoints](https://docs.warp.dev/factories/api-and-sdk/)).
- Pending runs cannot be cancelled yet: "Pending agent runs cannot be cancelled, retry after a moment" ([Error reference, conflict](https://docs.warp.dev/factories/api-and-sdk/troubleshooting/errors/conflict/)).
- Self-hosted runs cannot be cancelled through the API, and neither can local runs. Self-hosted runs are cancelled in the hosting infrastructure; local runs are cancelled from the client. GitHub Actions runs are cancelled in the workflow view ([Error reference, operation-not-supported](https://docs.warp.dev/factories/api-and-sdk/troubleshooting/errors/operation-not-supported/)).
- Warp app: `Ctrl+C` kills a selected child agent, "stops the child's work, cancels the cloud run if the child is a cloud agent" ([CLI cloud and orchestration](https://docs.warp.dev/agents/cli/cloud-and-orchestration/)).
- Runs page: "stop or score the run" ([Factory dashboard, "Inspect runs"](https://docs.warp.dev/factories/factory-dashboard/)).
- Factory MCP: the documented tools include no cancel operation ([Factory MCP tool table](https://docs.warp.dev/factories/factory-mcp/)).
- Task completion is separate from run stop. "Nothing else completes a task for you, so a task that you never complete stays open forever" ([00 foreman, step 7](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/00-warp-default-agents/agents/foreman/agent.md#L33)).

Duplicates and continuity:
- "One event can match more than one automation, and each match starts its own run. If a single action starts duplicate runs, narrow or remove one of the overlapping triggers" ([Factory automations](https://docs.warp.dev/factories/automations/)).
- A reply in the same thread, issue, or PR "continues that work item instead of starting a new one" ([Connect your factory](https://docs.warp.dev/factories/connect-your-factory/)).
- Example 12: an assignment without the label "is silently dropped." Assigning to an unlabeled issue "starts nothing" ([12 README, lines 59-61 and 229](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/12-github-assigned-issue/README.md)).

### Inferences
- Retry behavior is split. The platform retries infrastructure faults. Work-level retries (rerun a step, send it back for a fix) are written into prompts, and each example caps them differently.
- Example 26's rule "Do not assume a previous run exists" implies that automation runs keep no memory between triggers. Each run rebuilds state from issue labels, linked PRs, and the spec branch.
- Cancellation is not a factory-level control in the docs. The stop controls are the API (queued or in-progress runs), the Runs page, and the Warp app. A factory-wide pause or disable was not found in the sections read.

### Gaps
- Not found: retry count, backoff, or time window for `internal_error` or `resource_unavailable`.
- Not found: the value of the maximum runtime that triggers `infrastructure_timeout`.
- Not found: factory-level concurrency or queue limits. The only concurrency settings found are Direct-backend `max_concurrent_tasks` ([external orchestrators](https://docs.warp.dev/factories/self-hosting/external-orchestrators/)) and monorepo worktree examples.
- Unverified: whether a failed factory run can be restarted in place, or whether a new run is needed.

---

## 4. What does the platform handle, and what do the prompts handle?

### Takeaway
The platform owns scheduling, sandboxes, secrets, network and repository access, logs, and run tracking. Prompts own the workflow: the order of stages, when to stop, when to ask, and the handoff text. Two gates are enforced only by prompt policy: spec approval and clarifying questions. Merging is enforced by repository permissions.

### Cited Findings

Split as stated by the docs:
- Spec approval: "Workflow policy in the foreman's instructions, which your team can change." Merging: repository permissions decide who can approve and merge (paraphrase; exact wording not confirmed). Runtime access: "Each agent reaches only the repositories, secrets, and MCP servers in its configuration." ([About factory agents, "Human decision points and permissions"](https://docs.warp.dev/factories/factory-agents/)).
- "Access is different... What an agent can reach comes from its configuration and the permissions of the connected providers, never from its instructions" ([same section](https://docs.warp.dev/factories/factory-agents/)).
- Control plane vs execution plane: Warp coordinates runs, identity, configuration, observability, integrations, storage, and inference routing. A Warp-hosted sandbox or managed worker runs checkout, setup, tools, and commands ([Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)).
- Sandboxes: Warp-hosted agents run in isolated Docker containers; "Environments are ephemeral and destroyed after each run" ([Architecture and deployment](https://docs.warp.dev/enterprise/enterprise-features/architecture-and-deployment/)). Isolation depends on backend: Direct "shares the host OS and kernel"; Command "delegates isolation to your external runtime" ([Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)).
- Ad hoc child isolation: "Filesystem isolation depends on the execution mode: cloud-local children share the parent's environment" ([Multi-agent orchestration](https://docs.warp.dev/platform/orchestration/)). Separate Git worktrees are required when agents share a host: "assigning different prompts does not isolate their files" ([same page, "Repository isolation and review"](https://docs.warp.dev/platform/orchestration/)).
- Secrets: agent-level `secrets` and `harness.auth` with `managedSecret` ([factory-as-code](https://docs.warp.dev/factories/factory-as-code/); example 03 implementer). Secrets docs: [Factory secrets](https://docs.warp.dev/factories/secrets/).
- Network: `networkPolicy` at factory and agent scope; denials at either scope win. Kubernetes network controls are pending ([factory-as-code](https://docs.warp.dev/factories/factory-as-code/)).
- Factory MCP: "Factory MCP has no read-only or per-factory scopes: a connected client acts with the full permissions of the account or agent it authenticates as" ([Factory MCP](https://docs.warp.dev/factories/factory-mcp/)).
- Logs and storage: transcripts and artifacts use Warp-managed storage unless self-hosted data storage is configured. Warp "still retains control-plane data, including configuration, lifecycle metadata, operational logs, and usage and billing records" ([Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)).
- Quality loop: scorers classify completed runs; Self-improvement groups failures into follow-up PRs. "Every proposal arrives as a pull request for your review; nothing is adopted on its own" ([How Factories work, "How the factory improves itself"](https://docs.warp.dev/factories/how-factories-work/)).
- Scheduling and routing: automations "filter events and schedules and select an agent to handle the work" ([How Factories work, "Intake"](https://docs.warp.dev/factories/how-factories-work/)). GitHub assignment filters combine with AND ([12 README](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/12-github-assigned-issue/README.md)).
- Prompt-owned behavior in the examples: stage order and skip rules ([00 foreman, step 2](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/00-warp-default-agents/agents/foreman/agent.md)); the "factory:<alias>" routing label on PRs and issues ([00 foreman](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/00-warp-default-agents/agents/foreman/agent.md)); attribution comments; issue status ([26 foreman, step 6-7](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/26-product-change-implementation/agents/foreman/agent.md)).
- A WebFetch summary of the Warp blog (paraphrase, not verbatim) says each factory agent has computer use and its own skills, MCPs, and memories ([Warp blog](https://www.warp.dev/blog/open-infrastructure-for-building-a-software-factory)). It does not state per-agent isolation or waiting rules.

### Inferences
- Example prompts do not configure access. Example 26 cannot grant the spec agent a secret. Access is set in the definition, which the examples keep in YAML and `agent.md` frontmatter.
- The one enforced gate is merge. A factory that needs a human merge relies on branch protection and repository permissions, not on the foreman's instructions.
- Because spec approval is prompt policy, example 26 chose to make it a label-triggered second run. That moves the check into an event the platform already routes.

### Gaps
- Not found: how the platform records each agent's permissions or secret scope in the run record.
- Not found: retention periods for transcripts and artifacts.
- Unverified: whether approval requests from agents (command approval, `BLOCKED`) surface in factory Home. The docs describe `BLOCKED` for ad hoc children only.

---

## 5. Known limitations and open questions

### Takeaway
The docs state several limits: one orchestration level, no cancel for pending runs, no API cancel for self-hosted or local runs, and no Factory MCP cancel. Some behavior is documented inconsistently or not at all: whether a foreman waits for children, `spawnableBy` enforcement, idle-timeout defaults, and the runtime limit.

### Cited Findings

Stated limits:
- Ad hoc orchestration is one level deep: "A child agent... does not spawn its own children" ([Multi-agent orchestration](https://docs.warp.dev/platform/orchestration/)).
- Pending runs cannot be cancelled ([Error reference, conflict](https://docs.warp.dev/factories/api-and-sdk/troubleshooting/errors/conflict/)).
- Self-hosted and local runs cannot be cancelled through the API ([Error reference, operation-not-supported](https://docs.warp.dev/factories/api-and-sdk/troubleshooting/errors/operation-not-supported/)).
- `oz agent run-cloud` cannot set a parent run ID ([Running orchestrated agents](https://docs.warp.dev/platform/orchestration/multi-agent-runs/)).
- Child agent conversations in ad hoc orchestration are excluded from the toast stream and the notification mailbox ([Agent Notifications](https://docs.warp.dev/agents/capabilities/agent-notifications/)).
- Factory MCP: no cancel tool and no read-only or per-factory scopes ([Factory MCP](https://docs.warp.dev/factories/factory-mcp/)).
- Environment setup: "A setup command that exits with a nonzero status or runs longer than 30 minutes fails the run" ([Runners](https://docs.warp.dev/factories/runners/)).
- Kubernetes network controls are pending ([factory-as-code](https://docs.warp.dev/factories/factory-as-code/)).
- Managed self-hosting requires an Enterprise plan ([Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)).

Inconsistencies and discrepancies between sources:
- Idle timeout. The factory-agent field says the default is 10 minutes, or 60 for an orchestrated child ([factory-as-code](https://docs.warp.dev/factories/factory-as-code/)). The external-orchestrator page says an agent process "normally remains available for follow-up prompts for 45 minutes" by default ([External orchestrators](https://docs.warp.dev/factories/self-hosting/external-orchestrators/)). The pages describe different layers (worker default vs agent field), so the factory-child default is not settled.
- Run states. The orchestration page lists six child states and does not list `QUEUED` ([Multi-agent orchestration](https://docs.warp.dev/platform/orchestration/)). The run endpoint docs list `QUEUED` as the first state ([Agent & run endpoints quickstart](https://docs.warp.dev/factories/api-and-sdk/quickstart/)).
- Setup failure wording. The runner page says the run fails; the microservices guide says a nonzero setup exit "fails the sandbox" ([Setting up a factory for microservices](https://docs.warp.dev/factories/guides/microservices-factory/)). Both describe a failed run. This is wording only.
- Completion. The docs say the foreman completes work "on a later merge notification or your confirmation" ([About factory agents](https://docs.warp.dev/factories/factory-agents/)). Example 00 says the foreman calls `complete_task` with its own run ID ([00 foreman, step 7](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/00-warp-default-agents/agents/foreman/agent.md#L33)). These are compatible: the prompt is the trigger, and the docs state the default.
- Sandboxes for factory children. Each factory agent's run "is a cloud agent run" on Warp-hosted or self-hosted compute ([How Factories work](https://docs.warp.dev/factories/how-factories-work/)). Whether each child gets a fresh sandbox is not stated for factories.

### Inferences
- A two-agent factory (foreman + implementer) is the simplest verified pattern. Multi-role factories add parallel review and spec stages, and their handoffs depend on the unverified waiting behavior.
- The human-gate design in example 26 is the most robust gate in the examples: it does not depend on a waiting process.

### Gaps
- Unverified: whether the foreman stays alive while children run (section 2).
- Unverified: whether `spawnableBy` is enforced (section 2).
- Unverified: `infrastructure_timeout` runtime value (section 3).
- Unverified: retry count and backoff for retryable platform errors (section 3).
- Unverified: factory concurrency and queue limits (section 3).
- Unverified: whether a factory can be paused without deleting it.
- Earlier-draft correction: an earlier draft cited the Warp blog for per-agent cloud environments. The blog does not say that. It is removed from these notes.
- Sources: example and doc links are primary (GitHub and docs.warp.dev). The blog posts are primary Warp material but are marketing-level and give no mechanism detail.
