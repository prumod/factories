# Warp Factories: concepts and architecture

Research date: 2026-11-16. Scope: what Warp Factories is, its building blocks, how a run executes, and its security model and human checkpoints.

Method and caveats: I used WebSearch and WebFetch against docs.warp.dev, warp.dev blog posts, and the `warpdotdev/warp-factory-examples` repo. The fetch tool returned model-written summaries, not raw page text, so quoted phrases are short and taken from those summaries. Check exact wording against the source before quoting it outside this file. Items I could not confirm from a primary source are marked **Unverified**.

## What a Warp Factory is, who it is for, and its status

### Takeaway
A Warp Factory is Warp's hosted system for running a team's cloud coding agents. The team defines the system as code. Agents take work items such as issues and return pull requests for human review. The product is in Early Access. Warp said on 2026-10-03 that it is moving to general availability. I found no GA date.

### Cited Findings
- Warp describes Factories as "open, flexible infrastructure for building your own software factory." Teams define workflows as code, connect repos and tools, and compare configuration changes with evaluations and benchmarks. — [Warp Factories overview](https://docs.warp.dev/factories/)
- Typical use: an agent takes a request from Slack, GitHub, Linear, or Jira, investigates it, makes the change, and returns a pull request for review. — [Warp Factories overview](https://docs.warp.dev/factories/)
- A "work item" is "one request the factory acts on." Examples: issues, support threads, pull requests, scheduled jobs. — [Warp Factories overview](https://docs.warp.dev/factories/)
- Factories runs on the Automation Platform, which also powers standalone cloud agents. — [Warp Factories overview](https://docs.warp.dev/factories/)
- Audience: teams building their own automated software pipeline. The Warp blog says enterprises use it to scale development and improve return on coding-agent spend. — [Warp Factories overview](https://docs.warp.dev/factories/); [The Factory Stack, Zach Lloyd, 2026-09-05](https://www.warp.dev/blog/the-factory-stack)
- Access requirements, per a search summary of the quickstart: team membership, admin access or the Factories Editor role, available run balance, and access to target repos. — [Factories quickstart](https://docs.warp.dev/factories/quickstart/) (search summary only; page not fetched)
- Status label: the docs navigation labels Factories "Early Access." — [Warp Factories overview](https://docs.warp.dev/factories/)
- Status change: "Warp Factories is transitioning from Early Access to general availability," and the team is "working closely with early design partners" before wider release. The post gives no date. — [Warp team offsite post, 2026-10-03](https://www.warp.dev/blog/warp-team-offsite-fall-2026)
- Third-party article, dated 2026-08-18 in page metadata: "Warp Factories is in closed early access." It also says qualifying organizations get "up to $10,000 in factory usage credits" and "There is no public pricing tier yet." — [AlphaSignal article](https://alphasignal.ai/news/warp-factories-moves-coding-agents-from-laptops-to-the-cloud). Third-party; not checked against a Warp pricing page.
- Schema label: every `factory.yaml` must set `schemaVersion: v1alpha1`. This is the only "alpha" label in the primary sources. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Scale claim, third-party: an AlphaSignal article attributes to Warp "roughly 200k agent runs per day across all customer factories," plus about 30% of Warp's own tasks running with automation coverage. The article cites no Warp document for the figure. **Unverified**. — [AlphaSignal article](https://alphasignal.ai/news/warp-factories-moves-coding-agents-from-laptops-to-the-cloud)
- Vendor claims, not independently verified: "being deployed by enterprises across the Fortune 500" ([The Factory Stack](https://www.warp.dev/blog/the-factory-stack)); "drove our team's cost per PR down 70%" in the past month ([offsite post](https://www.warp.dev/blog/warp-team-offsite-fall-2026)).
- Relationship to earlier product: docs link a page titled "Transitioning from Oz," and the runners page mentions a "legacy Oz CLI." This suggests Oz was an earlier name for the cloud agent platform. **Unverified** as a rename.

### Inferences
- The product is pre-GA. Access is gated by plan, role, and enrollment. Expect the schema and docs to change.
- No source calls the product "alpha" or "beta." The accurate term from primary sources is "Early Access." `v1alpha1` names the config schema version, not the product stage.

### Gaps
- No GA date. Whether GA has launched by 2026-11-16 is **unverified**. The latest primary signal I read is the 2026-10-03 post.
- Changelog: a search result listed [Warp docs changelog 2026](https://docs.warp.dev/changelog/2026/) as saying Factories is "now live in Early Access." I did not fetch it. **Unverified**.
- Pricing: only the third-party credit claim above. No primary pricing page was read.
- The "About factory agents" page I tried at https://docs.warp.dev/factories/about-factory-agents/ returned HTTP 404. The agent behavior docs were not read.

## Building blocks and how they relate

### Takeaway
A factory is a versioned definition tree rooted at `factory.yaml`. The main parts are agents, automations (triggers), runners (compute), and skills. Exactly one agent is the foreman, which is the entry point. Warp's docs do not define a `policies/` building block. Access rules are set through `networkPolicy`, per-agent secret and MCP lists, and roles.

### Cited Findings
- Definition: "a versioned tree of YAML and Markdown files rooted at `factory.yaml`," covering agents, automations, runners, skills, and webhooks. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/); [Warp Factories overview](https://docs.warp.dev/factories/)
- Two storage modes, same file format:
  - Warp-managed (default): edit in the Warp Factories web app. Warp validates, commits, and applies changes.
  - GitHub-backed (paid plan): the repo holds the definition, the web app shows it read-only, and merges to the production branch (`main` by default) update the factory. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Directory set in the docs: `agents/`, `automations/`, `runners/`, `routers/`, `benchmarks/`, `scorers/`, `skills/`, `webhooks/`. A resource's name comes from its path. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- `factory.yaml` required fields: `schemaVersion` (must be `v1alpha1`), `name`, `repositories` (may be empty), `agentDefaults`. Notable optional fields: `alias`, `credentialStrategy`, `networkPolicy`, `secrets`, `mcpServers`, `integrations`, `codeForges`, `scorerDefaults`, `selfImprovement`, `github.factoryConfigChecks`. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Foreman: `alias` sets the @-mention handle. `agentDefaults` must set exactly one of `model` or `harness`. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Agents:
  - File: `agents/<name>/agent.md`. The Markdown body is the agent's prompt. Optional YAML frontmatter sets `description`, `agentType`, `spawnableBy`, `networkPolicy`, execution overrides, and `idleTimeoutMinutes` (1 to 60). — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
  - `agentType` values: `CUSTOM` (default), `FOREMAN` (alias `MAIN`; one per factory), `TRIAGE`, `SPEC`, `IMPLEMENT`, `REVIEW`, `VERIFY`. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/); [examples README](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/README.md)
  - Each agent sets its own model or harness, runner, secrets, and MCP servers. Access is granted per agent. — [Software factory as code, 2026-09-30](https://www.warp.dev/blog/software-factory-as-code)
  - Declaring `secrets` or `mcpServers` on an agent or automation replaces the inherited list. It does not merge. — [examples README](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/README.md)
- Automations:
  - File: `automations/<name>/automation.md`. Frontmatter sets `enabled` (default `true`), `agent` (default: the foreman), `triggers` (required), and `displayName`. The body is the starting prompt. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
  - Each trigger needs `provider` and `event`, plus `filter` or `schedule`. Filter keys combine with AND. A schedule takes a UTC cron expression. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
  - Trigger examples: GitHub `issue_labeled`, webhook `received`, schedule `cron_fired`. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Runners:
  - File: `runners/<name>.yaml`. A runner is a reusable compute config that sets OS, CPU architecture, instance size, and sandbox image. — [Runners](https://docs.warp.dev/factories/runners/)
  - Factory agents use the factory default runner unless an agent or automation selects another. The default must be Linux. — [Runners](https://docs.warp.dev/factories/runners/)
  - OS options: Linux (fresh Docker container per run; x86-64 and aarch64); macOS (fresh Apple Silicon VM; versions 14, 15, 26, 27, default 26); Windows (fresh VM; x86-64; Warp-hosted only). — [Runners](https://docs.warp.dev/factories/runners/)
- Skills: each skill is a folder with a `SKILL.md`. Skills in `skills/` are available to all agents. Skills in `agents/<name>/skills/` are available to one agent. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/); [examples README](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/README.md)
- Scorers: `scorers/<name>/scorer.md`. A scorer grades finished conversations from 0 to 1, with labels, a passing score, and a sampling rate. An optional self-improvement agent reviews failed runs on a schedule and proposes changes as pull requests. — [Software factory as code](https://www.warp.dev/blog/software-factory-as-code); [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Benchmarks: suites that replay a team's own conversations to compare models. — [Software factory as code](https://www.warp.dev/blog/software-factory-as-code)
- Webhooks: third-party event sources, checked against a managed secret. — [Software factory as code](https://www.warp.dev/blog/software-factory-as-code)
- Integrations: `slack`, `microsoft-teams`, `linear`, `jira`. Code forges: `GITHUB`, `GITLAB`, `AZURE_DEVOPS`. Linear and Jira cannot both be declared as issue trackers. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Policies: the docs' directory tree has no `policies/` folder. Network egress is set with `networkPolicy` in `factory.yaml` or in agent frontmatter. Host entries must be hostnames or IP addresses, with no URLs, ports, CIDRs, or wildcards. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/); [Software factory as code](https://www.warp.dev/blog/software-factory-as-code), which says "No separate policies folder is described."
- Validation: Warp checks syntax, required fields, and resource access before applying. If validation fails, the last valid definition stays in effect. Unknown keys are rejected. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Local validator: `scripts/validate_factory_files.py` in the examples repo checks factory, agent, automation, runner, and scorer files. It does not check routers, benchmarks, webhooks, or skills. It does not confirm runner references or team secrets. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Example repo: `examples/00` through `examples/26`, with no `09`. Each example is a full factory definition to copy and customize. The README lists MIT for the repo license. — [examples README](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/README.md)
- Access roles: Factory user and Editor roles control who runs and configures a factory. Team and workspace admins inherit Admin access. These roles do not govern spec or pull-request review. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)

### Inferences
- "Policies," as listed in the research question, is not a Warp building block. The nearest equivalents are `networkPolicy`, the per-agent secret and MCP allowlists, roles, and isolated runners.
- This repo's own `AGENTS.md` describes `policies/` as part of the "Warp Factories `v1alpha1` layout." It also describes a runner field `egress` mapped to an OpenSandbox spec. The Warp pages I read show neither: no `policies/` folder, and egress is `networkPolicy`. Check the repo's definition files against Warp's published JSON Schemas before claiming Warp compatibility. I did not fetch those schemas. Repo file: `/home/tiago/.t3/worktrees/factory/t3-c7f2cf28-788cd008a7b2a702/AGENTS.md`.
- The repo's `AGENTS.md` maps `agentType` values to steps differently from Warp's docs. It maps `FOREMAN` to the TRIAGE step and `REVIEW` to the VERIFY step. Warp's docs list `TRIAGE` and `VERIFY` as separate `agentType` values. Check the repo's agent files against Warp's `agentType` list.

### Gaps
- Source conflicts on the default agent set:
  - Lifecycle page: Foreman, Triage, Spec, Implement, Review ([How factories work](https://docs.warp.dev/factories/how-factories-work/)).
  - Factory definition page: adds `VERIFY` and `CUSTOM` as `agentType` values.
  - Software factory as code blog: Foreman, Triage, Implementation, Code Review, Design ([blog](https://www.warp.dev/blog/software-factory-as-code)). It does not match the `agentType` names.
- `workerHost`: listed under `agentDefaults` and used by example 07. Not mentioned on the runners page. Exact semantics **unverified**.
- Skills and policies pages are linked from the docs. I did not fetch them.
- The infrastructure page says Kubernetes support for `networkPolicy` is pending. Current status **unverified**.

## How a run executes end to end, and where it runs

### Takeaway
A work item enters from an integration, an automation, a direct request, or Factory MCP. The foreman routes it. Triage, spec (optional), implement, and review each run as a separate cloud agent run. A person must approve the spec before implementation by default. Runs execute on Warp-hosted compute by default. Enterprise teams can run workers on their own infrastructure, but Warp still runs the control plane.

### Cited Findings
- Stages: "triage, spec, implement, review, verify, ship, and monitor," with human review checkpoints for spec, code, and product. The foreman can skip stages or send work back for revisions. — [Warp Factories overview](https://docs.warp.dev/factories/)
- Default lifecycle, as the docs describe it:
  1. Trigger and intake: a work item enters from a connected integration, an automation, a direct run, or Factory MCP. Automations filter events and schedules and choose an agent.
  2. Foreman: routes the request, replies in the tool where the work started, and picks the shortest path that still meets the quality policy.
  3. Triage: researches, reproduces if needed, and sets scope and complexity. Skipped if the request already explains the change.
  4. Planning: defines behavior, technical constraints, and validation criteria. Skipped for small, well-understood changes.
  5. Human approval (default policy): implementation waits for a person to sign off on the spec.
  6. Building: makes the change on a branch and opens a pull request with test and visual evidence.
  7. Reviewing: checks the change against requirements, tests, and security expectations. The verdict is advisory.
  8. Revision loop: findings send work back to building.
  9. Human handoff (default policy): the factory presents the result, evidence, and findings, and updates the original work item. "A person decides what happens next."
  10. Complete or cancelled: the foreman completes the item after a merge notification or confirmation that the PR landed. "Handoff alone doesn't complete it."
  — [How factories work](https://docs.warp.dev/factories/how-factories-work/)
- Handoffs: the foreman passes each agent the context it needs. Returning work continues the existing conversation. — [How factories work](https://docs.warp.dev/factories/how-factories-work/)
- Each agent run is "an ordinary cloud agent run on the Automation Platform." — [Warp Factories overview](https://docs.warp.dev/factories/)
- Control plane vs execution plane:
  - Warp runs coordination: runs, identity and config, observability, integrations, storage, and inference routing.
  - The execution plane, a Warp-hosted sandbox or a worker you run, handles checkout, setup, tool calls, builds, and commands.
  - Prompts, results, transcripts, attachments, artifacts, and telemetry still pass through Warp with self-hosted compute. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- Execution hosts:
  - Warp-hosted: Warp provisions and manages the sandbox.
  - Managed self-hosted (Enterprise plan): your team runs the worker. Checkouts, commands, and sandbox files stay on your machines.
  - Unmanaged self-hosted and other CLI agents cannot be a factory's execution host. They can exchange work with a factory through Factory MCP. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- Managed self-hosting isolation, by backend:
  - Docker (default): one container per task on the worker host.
  - Kubernetes: one Job per task in the worker's namespace.
  - Direct: one workspace per task on the worker host, sharing the host OS and kernel.
  - Command: isolation delegated to your external runtime. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- Worker connections are outbound only. No inbound ports are needed. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- Warp-hosted run setup: Warp provisions the sandbox and clones repos before setup. Runner setup commands run first, then environment setup commands, then the agent starts. A setup command that fails or runs past 30 minutes fails the run. — [Runners](https://docs.warp.dev/factories/runners/)
- Model calls from the Warp Agent come from Warp's backend, not from your worker. Self-hosted inference gateways must accept connections from Warp. Public HTTPS gateways need two fixed Warp IP addresses allowlisted. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- Intake sources: Slack, Microsoft Teams, GitHub, GitLab, Azure DevOps, Linear, Jira, custom webhooks, and cron schedules. Results return to where the work began. — [Warp Factories overview](https://docs.warp.dev/factories/); [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Example triggers: labeled GitHub issue to PR (example 01); assigned labeled GitHub issue (example 12); Slack mention (example 08); Jira mention or assignment (example 11). — [examples README](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/README.md)
- Monitoring: runs appear on the Runs page. Work that needs input appears under the "Waiting on you" filter on Home. — [How factories work](https://docs.warp.dev/factories/how-factories-work/)
- Validation sync: Warp syncs GitHub-backed changes once the `warp/factory-config` check passes. `github.factoryConfigChecks` sets which target branches get the check (`main` by default, or `all`). — [examples README](https://raw.githubusercontent.com/warpdotdev/warp-factory-examples/main/README.md); [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)

### Inferences
- A factory run is a chain of separate agent runs. Each stage has its own cloud environment, and a shared conversation links them. This follows from "each agent's run is a cloud agent run" and the handoff rules. The docs do not state it directly.
- Warp is in the path of every run, even with self-hosted workers. Self-hosting moves checkout and command execution. It does not move coordination, transcripts, or inference routing.

### Gaps
- The docs give no maximum retry count, iteration limit, or timeout for the review-to-build revision loop.
- Whether a sandbox is reused when work returns for revision is **unverified**. The docs say the conversation resumes, not the sandbox.
- Where intake and handoff run is not specified. The docs say only that each agent run is a cloud run.

## Security model, limits, and human checkpoints

### Takeaway
Each agent runs in its own environment. Each agent gets its own explicit secret and MCP allowlist. Inference credentials stay outside the sandbox. Network egress is controlled by `networkPolicy`. Warp says it never merges on a user's behalf, and merge control belongs to the repo. Human checkpoints: spec approval (default), answers to the foreman's questions, handoff decision, and merge.

### Cited Findings
- "The factory never merges on your behalf." Repository permissions and branch protection control approval and merge access. — [Warp Factories overview](https://docs.warp.dev/factories/); [How factories work](https://docs.warp.dev/factories/how-factories-work/) ("Merging is enforced by your repository.")
- Spec approval is part of the foreman's editable instructions, not a repository permission. — [Warp Factories overview](https://docs.warp.dev/factories/)
- Changes to a GitHub-backed factory go through pull-request review. — [Warp Factories overview](https://docs.warp.dev/factories/)
- Human checkpoints (default policy): spec approval before implementation; answers to the foreman's questions when requirements or review findings are unclear; the handoff decision; merge. — [How factories work](https://docs.warp.dev/factories/how-factories-work/)
- Review verdict is advisory. — [How factories work](https://docs.warp.dev/factories/how-factories-work/)
- Credentials:
  - Inference credentials are used only at the Warp-to-provider boundary and are never injected into the sandbox.
  - Execution secrets come from an explicit per-agent allowlist. An agent that does not act as a specific user gets no managed secrets by default.
  - Harness authentication (for example, Claude Code or Codex) runs inside the execution environment and is configured separately from the allowlist. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- Isolation between agents: "every agent (foreman, implementation, code review, etc.) runs inside its own cloud environment (Docker, k8s, or direct)," which keeps secret and MCP server access separated. — [Warp Factories docs search summary](https://docs.warp.dev/factories/) (search summary; not verbatim)
- Secret redaction applies to known values at output boundaries. The docs call it "a backstop," not a replacement for narrow permissions and rotation. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- MCP config must not hold credentials in `env` or `headers`. Reference a managed secret instead. — [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Egress: restricted via `networkPolicy`. The docs cover scope, deny precedence, and built-in policies. Blocked-host diagnostics help troubleshoot failed requests. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- Repo identity: checkout and push run either under the creating user's authorization (changes attributed to that user) or as the agent for unattended work. The `credentialStrategy` setting controls this. Values: `EXECUTOR` (default) and `CREATOR` (paid plan). — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/); [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- Isolation depends on the backend. Direct shares the host kernel. Command depends on your runtime. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- Storage: transcripts, artifacts, and prompt attachments default to Warp-managed storage. Each category can be mapped to self-hosted storage separately. Warp keeps control-plane data: configuration, lifecycle metadata, operational logs, and usage and billing records. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- Retention: for bring-your-own providers, retention follows your provider contract. Warp cannot enforce zero data retention for them. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- Inference options: Warp-managed; team-managed keys and endpoints (Business and Enterprise); Bedrock via your IAM role through OIDC (Enterprise). Gemini Enterprise is not supported for factory runs. Personal BYOK does not apply to factory runs. — [Infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
- Runner and time limits:
  - Setup command fails or runs past 30 minutes: run fails.
  - Agent `idleTimeoutMinutes`: 1 to 60.
  - Linux CPU and memory: powers of two within the plan maximum.
  - macOS: five fixed configurations, from 4 vCPU and 7 GB to 12 vCPU and 56 GB.
  — [Runners](https://docs.warp.dev/factories/runners/); [Factory definition syntax](https://docs.warp.dev/factories/factory-as-code/)
- The overview says the page states no numeric quotas or rate limits. — [Warp Factories overview](https://docs.warp.dev/factories/)
- Vendor claims from the blog, not verified in the docs: "full audit trails" for agent interactions and tool calls; "No external provider should get to train on this data"; zero data retention "is required." — [The Factory Stack](https://www.warp.dev/blog/the-factory-stack)

### Inferences
- The main isolation boundary is per agent. Each agent gets its own sandbox, secret allowlist, and MCP list. The docs say agents are isolated from each other for secret and MCP access. They do not say an agent cannot see another agent's outputs.
- The spec gate is a prompt, not a permission. Approval is part of the foreman's editable instructions. A change to the foreman prompt can remove the gate. Repo branch protection is the only hard merge control.
- Factory roles do not control PR or spec review. A weakly protected repo can merge without a human. This follows from the docs saying merge is enforced by the repo.

### Gaps
- MCP server isolation for agents is not described. The infrastructure page says it covers Factory MCP only as an exchange path for unmanaged agents.
- Whether `networkPolicy` applies by default to all agents, and what the named built-in policies contain, is **unverified**. The built-in list was not in the pages I read.
- No numeric limits on retries, iterations, rate, or concurrency were found.
- The vendor's audit-trail and retention claims are unverified against primary docs.
