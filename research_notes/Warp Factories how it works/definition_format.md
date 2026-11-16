# Warp Factories definition format (v1alpha1)

> Scope: the `v1alpha1` definition format, as of 2026-11-16. No publication dates or commit hashes are visible in the sources. Sources: the official Warp docs, Warp's published JSON Schemas, and the `warpdotdev/warp-factory-examples` repo.
> Method caveat: every fetch passed through a summarizing model. Quoted text below is as the summary returned it, not byte-verified against the raw file. Property names and enum values come from the schema summaries. Not read: `factory.schema.json`, the scorer/router/webhook schemas, the "Creating custom agents" and "Events and filters" docs pages, and any official skills doc. About 22 tool calls were used, past the researcher's ~15 guideline, to close schema gaps.

## Q1. What fields does each file accept, which are required, and what do they do?

### Takeaway
Each resource is a file or folder, and its path gives its name. `factory.yaml` holds factory-wide defaults and the repositories. `agent.md` and `automation.md` hold YAML frontmatter (settings) followed by a Markdown body (the prompt). `runners/<name>.yaml` defines the sandbox. The agent, automation, and runner schemas reject unknown keys (`additionalProperties: false`).

### Cited Findings

#### factory.yaml
- Required keys: `schemaVersion` (must be `v1alpha1`), `name`, `repositories` (list of `owner` and `name`; may be empty), and `agentDefaults`. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- `agentDefaults` must set exactly one of `model` or `harness`. It can also set `runner`, `environmentId`, `secrets`, `mcpServers`, `workerHost`, and `computerUseModel`. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- `harness` is an object. Docs example: `harness: {type: oz, model: auto}`. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- Optional keys, per the docs table: `description`; `alias` (up to 60 characters, unique per workspace, used to @-mention the foreman); `credentialStrategy` (`EXECUTOR` default, or `CREATOR` on a paid plan); `restrictFollowupsToStarter` (default `false`); `allowServiceAccountFollowups` (default `false`); `automations.githubOnboardingNotices` (default `true`); `github.factoryConfigChecks` (`main` default, or `all`); `codeForges` (`GITHUB`, `GITLAB`, `AZURE_DEVOPS`); `benchmarkRepoSubstitutions`; `secrets`; `networkPolicy`; `mcpServers`; `cloudProviders` (`gcp`/`aws`); `integrations` (`slack`, `microsoft-teams`, `linear`, `jira`; at most one issue tracker); `scorerDefaults`; `selfImprovement` (`failedRunThreshold` 1–50, `reviewerType`, `reviewerEmails`). [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- Example file sets `schemaVersion: v1alpha1`, `name: github-assigned-issue`, `alias: Acme`, one repository (`acme/api-service`), and `agentDefaults: {model: auto, runner: linux-small}`. [example 12 factory.yaml](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/12-github-assigned-issue/factory.yaml)
- Layout: `factory.yaml` at the definition root, with `agents/`, `automations/`, `runners/`, `routers/`, `benchmarks/`, `scorers/`, `skills/`, and `webhooks/`. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- Naming: agents, automations, runners, routers, and webhooks take their name from the file or directory. Scorers use a `name` field. Benchmark suites use the directory slug. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- Renaming a resource means moving its file. [README](https://github.com/warpdotdev/warp-factory-examples/blob/main/README.md)

#### agents/<name>/agent.md
- The agent's name is its directory name, not a field. The body after the closing `---` is the agent's prompt. [agent schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/agent.schema.json)
- No keys are required. Top-level `additionalProperties: false`. [agent schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/agent.schema.json)
- Keys: `description`, `agentType`, `model` and `harness` (mutually exclusive), `runner`, `environmentId`, `secrets`, `mcpServers`, `workerHost`, `computerUseModel`, `idleTimeoutMinutes`, `required_repos`, `spawnableBy`, `networkPolicy`, `credentialStrategy`, `extends`, `params`, `prewarmedPool`. [agent schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/agent.schema.json) The meanings of `extends`, `params`, and `prewarmedPool` were not in what I read.
- `model` and `harness` cannot both be set. [agent schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/agent.schema.json); [README](https://github.com/warpdotdev/warp-factory-examples/blob/main/README.md)
- `runner` is the name of a `runners/<name>.yaml` file, or `null` to inherit. [agent schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/agent.schema.json)
- `spawnableBy` lists agent directory names that may spawn this agent. Omitted: only the foreman may spawn it. Empty list: no agent may. Non-empty list: an exact allowlist, so list the foreman to keep its access. Invalid when `factory.yaml` declares a blueprint. [agent schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/agent.schema.json)
- `secrets` and `mcpServers` declared on an agent replace the inherited list or map. They do not merge. [agent schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/agent.schema.json); [common schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/common.schema.json)
- An `mcpServers` entry must have exactly one of `warpId`, `command`, or `url`. `args` and `env` require `command`. `headers` requires `url`. [common schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/common.schema.json)
- Docs example: frontmatter `description: Checks docs pull requests for broken links` and `agentType: REVIEW`, with the body "Confirm every changed link resolves before approving." [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- Example foreman: frontmatter `description` and `agentType: FOREMAN`. The body is the prompt: scope check, restate the request, dispatch the implementer, comment on the issue. [example 12 foreman agent.md](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/12-github-assigned-issue/agents/foreman/agent.md) The fetched text showed a doubled opening `---` line. Verify against the raw file.
- Agent-local skills live in `agents/<name>/skills/` and are visible only to that agent. [README](https://github.com/warpdotdev/warp-factory-examples/blob/main/README.md)
- Each agent reaches only the repositories, secrets, and MCP servers in its own configuration. [docs: factory-agents](https://docs.warp.dev/factories/factory-agents.md)

#### automations/<name>/automation.md
- The automation's name is its directory name. The body after the closing fence is the run prompt. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json) The docs do not define the body formally. [docs: automations](https://docs.warp.dev/factories/automations.md)
- Required: `triggers` (array, at least one item). [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- Optional top-level keys: `displayName` (nullable), `enabled` (default `true`), `agent`, `model`, `harness`, `runner`, `environmentId`, `secrets`, `mcpServers`, `workerHost`, `computerUseModel`, `idleTimeoutMinutes`, `required_repos`. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- `agent` names a declared agent. It defaults to the MAIN/FOREMAN agent. It is not valid together with `stage`, which is not a property in the schema. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json) The docs example uses `agent: foreman`. [docs: automations](https://docs.warp.dev/factories/automations.md)
- `required_repos` lists extra repositories in the same factory, prepared for every run. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- No `networkPolicy` key exists on automations. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- Each trigger has required `provider` and `event`, plus optional `filter` (object) and `schedule` (`inlineSchedule`). Trigger objects set `additionalProperties: false`. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- Example automation `issue-assigned`: one `github` trigger with event `issue_assigned`. Per the fetch summary, the filters are repo `acme/api-service`, assignees `warp` or `warp-factory`, and label `factory:Acme`. The exact frontmatter was not confirmed. [example 12 automation.md](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/12-github-assigned-issue/automations/issue-assigned/automation.md)

#### runners/<name>.yaml
- Fields and semantics are in Q4.

#### skills
- `skills/<name>/SKILL.md` is available to every agent in the factory. [README](https://github.com/warpdotdev/warp-factory-examples/blob/main/README.md)
- Example skill files: [02 repository-conventions](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/02-sdlc-issue-to-pr/skills/repository-conventions/SKILL.md) (frontmatter includes a `description`), [02 implementer testing-standards](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/02-sdlc-issue-to-pr/agents/implementer/skills/testing-standards/SKILL.md), [24 monorepo-ownership](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/24-monorepo-product/skills/monorepo-ownership/SKILL.md), and [26 spec-format](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/26-product-change-implementation/agents/spec/skills/spec-format/SKILL.md). These paths come from the [repo tree](https://api.github.com/repos/warpdotdev/warp-factory-examples/git/trees/main?recursive=1).
- Every default agent includes GitHub skills. The foreman also gets a Slack skill. Choosing Linear or Jira adds that tracker's skill. [docs: factory-agents](https://docs.warp.dev/factories/factory-agents.md)
- The validator does not check skills. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)

#### policies
- The upstream layout has no `policies/` directory. Neither the docs layout nor the examples tree has one. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md); [repo tree](https://api.github.com/repos/warpdotdev/warp-factory-examples/git/trees/main?recursive=1)
- The closest upstream concept is `networkPolicy`, on `factory.yaml` and on agents. [agent schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/agent.schema.json); [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- `networkPolicy` keys: `allowedHosts` (literal hostnames or IPs; URLs, ports, CIDRs, and wildcards are invalid), `deniedHosts`, and `extends` (one Warp-managed policy or a list, e.g. `warp/package-registries@1.0.0`). [common schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/common.schema.json)
- Rules: an empty policy denies all egress. If no policy applies to an agent, all egress is allowed. Policies cannot block platform services. [common schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/common.schema.json)
- The local `policies/` folder described in this repo's AGENTS.md is the local core's own convention, not Warp's. [local AGENTS.md:20](/home/tiago/.t3/worktrees/factory/t3-c7f2cf28-788cd008a7b2a702/AGENTS.md)

#### Other layout types (names only)
- `routers/<name>.yaml`, `benchmarks/<suite-slug>/suite.yaml`, `benchmarks/<suite-slug>/tasks/<task-slug>.yaml`, `scorers/<name>/scorer.md`, and `webhooks/<name>.yaml`. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)

#### Validation and schemas
- Warp checks syntax, required fields, and resource access. It applies the definition as one unit. If validation fails, the last valid definition stays in effect. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- Warp-managed factories validate on save. GitHub-backed factories validate pull requests to `main` (default) through the `warp/factory-config` check. `github.factoryConfigChecks: all` extends this to all branches. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- Local validator: `python3 scripts/validate_factory_files.py FACTORY_ROOT`. It needs Python 3 and network access. It checks factory, agent, automation, runner, and scorer files. It does not check routers, benchmarks, webhooks, or skills. It cannot confirm runner references or team-owned secrets and environments. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md); [validator](https://github.com/warpdotdev/warp-factory-examples/blob/main/scripts/validate_factory_files.py)
- Schema index: `https://app.warp.dev/api/v1/factory-files/schemas`. Each document is at `.../schemas/v1alpha1/<document>`. Listed documents: `factory`, `agent`, `automation`, `scorer`, `runner`, `router`, `webhook`, and benchmark schemas. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- Setup from the README: copy an example directory into your repo, complete its "Customize the example" checklist, commit and push, then create a GitHub-backed factory that names the repo, branch, and the directory holding `factory.yaml`. [README](https://github.com/warpdotdev/warp-factory-examples/blob/main/README.md)

#### Discrepancies and unverified items
- `agentDefaults`: the docs say "must set exactly one of model or harness." The agent schema's `modelXorHarnessOptional` allows neither. I did not read `factory.schema.json`, so I cannot say which rule applies at factory level. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md); [common schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/common.schema.json)
- Runner `platform`: the schema says `os` defaults to `linux`, but its linux branch requires `platform`. Treat `platform` as required in practice. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)

### Inferences
- Because the agent, automation, and runner schemas are closed, a misspelled key should fail validation. I did not test this.
- Factory-level `secrets`, `mcpServers`, and `networkPolicy` act as defaults. Agent-level or automation-level declarations of `secrets` or `mcpServers` replace them rather than adding to them.

### Gaps
- Exact required keys and types for `factory.yaml` come only from the docs table. `factory.schema.json` was not read.
- Meanings of agent-level `extends`, `params`, `prewarmedPool`, `credentialStrategy`, `computerUseModel`, `idleTimeoutMinutes`, and `workerHost` are unverified.
- Skill frontmatter keys beyond `description`, and the skill body format, are unverified.
- Scorer, router, and webhook schemas were not read.
- Verbatim frontmatter of the example automation and foreman agent is unconfirmed (summary only).

## Q2. Which agentTypes exist and how does the platform choose which agent handles what?

### Takeaway
`agentType` is a fixed enum that labels an agent's role. The foreman is the single entry point that talks to the requester and delegates. The docs describe agents as "responsibilities, not a fixed pipeline," and no fetched source defines a rule that maps steps to agents. An automation picks its receiving agent with the `agent` field, which defaults to the foreman.

### Cited Findings
- Enum: `"CUSTOM"`, `"FOREMAN"`, `"IMPLEMENT"`, `"MAIN"`, `"REVIEW"`, `"SPEC"`, `"TRIAGE"`, `"VERIFY"`, or `null`. [common schema, `$defs/agentType`](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/common.schema.json)
- `MAIN` is an authoring alias for `FOREMAN`. Exactly one agent in the tree must declare `MAIN` or `FOREMAN`. Omitting `agentType` resolves to `CUSTOM`. [common schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/common.schema.json)
- The docs name five default agents: Foreman, Triage, Spec, Implement, Review. [docs: factory-agents](https://docs.warp.dev/factories/factory-agents.md)
  - Foreman: coordinates the work and is the only default agent that communicates directly with the requester. [docs: factory-agents](https://docs.warp.dev/factories/factory-agents.md)
  - Triage: examines the request and reports scope, complexity, and open questions, so the foreman can choose clarification, planning, or implementation. [docs: factory-agents](https://docs.warp.dev/factories/factory-agents.md)
  - Spec: works with the foreman to pin down requirements. Drafts product and technical specs with success checks in a draft pull request. By default the foreman waits for human approval before implementation. [docs: factory-agents](https://docs.warp.dev/factories/factory-agents.md)
  - Implement: builds on the spec's branch and draft pull request, adds tests, runs repo checks, and captures visual evidence when computer use is available. Does not merge. [docs: factory-agents](https://docs.warp.dev/factories/factory-agents.md)
  - Review: independently checks requirements, conventions, tests, security, and evidence. Recommends acceptance, revisions, or a human decision. Does not approve or merge. [docs: factory-agents](https://docs.warp.dev/factories/factory-agents.md)
- Flow rules from the docs: a small, well-understood change can skip planning. If review finds problems, the foreman sends the work back. The foreman continues existing agent conversations for revisions. [docs: factory-agents](https://docs.warp.dev/factories/factory-agents.md)
- Automation routing: the automation's `agent` field names the receiving agent. It defaults to the MAIN/FOREMAN agent. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- Agent-to-agent delegation is limited by `spawnableBy` in each agent file. [agent schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/agent.schema.json)
- Example foreman: `agentType: FOREMAN`. It checks scope, posts a restatement, dispatches the implementer, verifies the pull request, and never merges. [example 12 foreman](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/12-github-assigned-issue/agents/foreman/agent.md)
- Example implementer: the fetch summary says it "defines an IMPLEMENT agent." The `agentType` line was not confirmed. [example 12 implementer](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/12-github-assigned-issue/agents/implementer/agent.md)
- This repo's AGENTS.md maps steps to agentTypes as `FOREMAN = TRIAGE`, `SPEC = PLAN`, `IMPLEMENT = IMPLEMENT`, and `REVIEW = VERIFY`. [local AGENTS.md:16](/home/tiago/.t3/worktrees/factory/t3-c7f2cf28-788cd008a7b2a702/AGENTS.md) The upstream enum has `TRIAGE`, `SPEC`, `IMPLEMENT`, `REVIEW`, and `VERIFY`, but no `PLAN`. Upstream treats Triage as its own agent type, not as a foreman alias. [common schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/common.schema.json)

### Inferences
- The enum has three values beyond the five default roles: `CUSTOM`, `MAIN`, and `VERIFY`. `MAIN` is an alias for `FOREMAN`. `VERIFY` and `REVIEW` may be two names for one role, but I did not confirm this.
- Only one foreman exists per factory. Other agents are reached by delegation, and `spawnableBy` controls who may delegate to whom.
- Dispatch logic appears to live in the platform and in the foreman's prompt, not in a declarative file. This is an inference from the docs; the dispatch rules were not read.

### Gaps
- Foreman dispatch rules. The docs defer them to "Creating custom agents," which I did not read.
- Meanings of `VERIFY` and `CUSTOM`. The docs describe neither.
- Whether `PLAN` is a valid `agentType`. It is not in the enum. Whether the local `SPEC = PLAN` mapping is intended is unknown.

## Q3. Which trigger providers and events exist, and how do filters combine?

### Takeaway
Each trigger names a `provider` and an `event`, then adds a `filter`. For `github` `issue_assigned`, the schema accepts the filter keys `assignees`, `authors`, `labels`, `repos`, and `skip_bots`. Filter fields combine with AND. Values inside one list combine with OR. The schema accepts more providers than the docs list.

### Cited Findings
- Provider enum: `"azure_devops"`, `"factory"`, `"github"`, `"gitlab"`, `"jira"`, `"linear"`, `"schedule"`, `"slack"`, `"teams"`, `"webhook"`. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- The docs list Slack, Microsoft Teams, GitHub, GitLab, Azure DevOps, Linear, Jira, and custom webhooks. They do not list `factory` or `schedule`. [docs: automations](https://docs.warp.dev/factories/automations.md)
- `github` events in the schema include `issue_assigned`, `issue_commented`, `issue_created`, `issue_labeled`, `issue_mentioned`, `pull_request_opened`, `pull_request_review_requested`, `pull_request_review_submitted`, `push`, and `workflow_run_completed`, plus others. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- Filter keys for `github` `issue_assigned`: `assignees`, `authors`, `labels`, `repos`, `skip_bots`. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- Filter keys for `github` `pull_request_opened`: `assignees`, `authors`, `baseBranches`/`base_branches`, `keywords`, `labels`, `paths`, `prNumbers`/`pr_numbers`, `repos`, `skip_bots`. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- Matcher shape: a bare array means `in`. An object may have `in` and/or `not_in`. `null` or an empty list imposes no constraint. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- Combining rules from the docs: "Every filter must match" (AND across fields). "Any included value can match" (OR within a list). "Empty optional list filters don't restrict matching." `not_in` excludes values. [docs: automations](https://docs.warp.dev/factories/automations.md)
- "One event can match more than one automation, and each match starts its own run." [docs: automations](https://docs.warp.dev/factories/automations.md)
- "Filters decide when work starts, not what an integration or running agent can access." [docs: automations](https://docs.warp.dev/factories/automations.md)
- Docs example: `provider: github`, `event: pull_request_opened`, `filter: {repos: [acme/api-service], labels: {not_in: [wip]}}`. [docs: automations](https://docs.warp.dev/factories/automations.md)
- Schedule: provider `schedule`, event `cron_fired`. The inline `schedule` takes `cron` (required) and `name` (optional). `cron` is a five-field expression or a descriptor such as `@daily` or `@every 1h`. It is always UTC. `CRON_TZ=` and `TZ=` prefixes are rejected. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- Known schema defect: `schedule_ids` is defined for `cron_fired`, but a later `allOf` branch forbids it. As written, it can never validate. This is from reading the schema, not from running it. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- Webhook: provider `webhook`, event `received`. Filter keys `webhook_ids` (required) and `payload`. Payload operators are `in`, `not_in`, `exists`, and `contains`. A missing key fails `in` and passes `not_in`. A filter that cannot be evaluated never matches. [docs: automations](https://docs.warp.dev/factories/automations.md); [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- `botPolicy` is an enum: `"all"` (default), `"self"`, or `"none"`. It controls which bot-authored events are skipped. Its link to `skip_bots` is not confirmed. [automation schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/automation.schema.json)
- Example automation `issue-assigned` uses `github` `issue_assigned`. Per the fetch summary, it filters on repo, assignees, and label. [example 12 automation.md](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/12-github-assigned-issue/automations/issue-assigned/automation.md)

### Inferences
- Within `issue-assigned`, a list of assignees matches any listed login (OR). A list of labels matches any listed label (OR). The two keys must both match (AND). This matches this repo's AGENTS.md at [line 17](/home/tiago/.t3/worktrees/factory/t3-c7f2cf28-788cd008a7b2a702/AGENTS.md).
- If two automations match the same event, both start runs (per the docs rule above).

### Gaps
- The matcher type for each `issue_assigned` key (bare list or alias list) is not confirmed.
- Meaning of `skip_bots`, and whether `assignees` matches login names exactly. Not confirmed.
- Whether `issue_assigned` fires on reassignment or only on first assignment. Not confirmed.
- The "Events and filters" docs page was not read.
- The `schedule_ids` defect was not tested.

## Q4. How are runners defined (image, shape, setup commands, egress)?

### Takeaway
A runner is one file, `runners/<name>.yaml`. It defines a Linux Docker image or a macOS or Windows platform, a fixed CPU and memory size, optional setup commands, and how long a failed session is kept. Agents and automations select a runner by file name. The upstream runner schema has no `egress` field. Outbound network rules are set with `networkPolicy` on the factory or on an agent.

### Cited Findings
- Selection: "Agents and automations select one by file name through `runner`." [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- Factory default: `agentDefaults.runner` (example: `runner: linux-small`). [example 12 factory.yaml](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/12-github-assigned-issue/factory.yaml)
- Runner name is its file name. The runner schema has no name field. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- Top-level keys, `additionalProperties: false`, no required keys: `description` (optional text), `setupCommands` (array of strings, or null), `instanceShape`, `failureSessionRetentionMinutes`, `platform`. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- `setupCommands`: "Shell commands run while preparing the sandbox." The docs say they run in order. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json); [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- `instanceShape`: optional. Omit it to use the workspace default. If present, `vcpus` and `memoryGb` are both required, each an integer of at least 1. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- `instanceShape` on Linux and Windows: values must be powers of two. This is enforced by a custom keyword, `x-warp-power-of-two`, which standard JSON Schema validators ignore. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- `instanceShape` on macOS: only these (`memoryGb`, `vcpus`) pairs are allowed: (7, 4), (14, 6), (14, 8), (28, 12), (56, 12). [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- `failureSessionRetentionMinutes`: integer 1–60 or null. Keeps a failed run's session open for inspection. Omit it to use the environment's setting. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- `platform.os`: `"linux"` (default), `"macos"`, or `"windows"`. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- `platform.arch`: `"aarch64"` or `"x86_64"`. Supported pairs: linux/aarch64, linux/x86_64, macos/aarch64, windows/x86_64. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- `platform.linux.dockerImage`: required on Linux. "Container image the Linux sandbox boots." [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- `platform.linux.registryCredentialSecretName`: optional. Names a managed `docker_registry` secret for the image pull. The secret's registry host must match `dockerImage`'s host. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- `platform.mac.version`: `"14"`, `"15"`, `"26"`, or `"27"`. Quote the value so YAML keeps it a string. Defaults to 26 when the `mac` section is omitted. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- Conditional rules: on Linux, `platform` and `platform.linux` are required and `platform.mac` is forbidden. On macOS, `arch` must be `aarch64` and `platform.linux` is forbidden. On Windows, `arch` must be `x86_64`, and both `linux` and `mac` are forbidden. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json)
- Example `linux-small.yaml`: `description` (explains that `node:22-bookworm-slim` already includes Node and npm), `instanceShape` (`vcpus: 2`, `memoryGb: 4`), `platform` (`os: linux`, `arch: x86_64`, `linux.dockerImage: node:22-bookworm-slim`). It has no `setupCommands`. [example 12 linux-small.yaml](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/12-github-assigned-issue/runners/linux-small.yaml)
- Docs example runner: `instanceShape` (`vcpus: 2`, `memoryGb: 4`) and `dockerImage: ubuntu:24.04`. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)
- Egress: the runner schema has no egress key. Outbound rules are `networkPolicy` (`allowedHosts`, `deniedHosts`, `extends`), on `factory.yaml` and on agents. [runner schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/runner.schema.json); [common schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/common.schema.json)
- This repo's AGENTS.md says runners hold "extra `egress` hosts (toolchain registries)." That differs from upstream. [local AGENTS.md:18](/home/tiago/.t3/worktrees/factory/t3-c7f2cf28-788cd008a7b2a702/AGENTS.md)
- Self-hosted workers: example 07 uses `workerHost` to select a self-hosted worker and a runner that matches the worker's platform. `workerHost` is accepted on `agentDefaults`, agents, and automations. [README](https://github.com/warpdotdev/warp-factory-examples/blob/main/README.md); [agent schema](https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1/agent.schema.json)
- The validator cannot confirm runner references, so a broken `runner:` name is caught only by Warp's own validation. [docs: factory-as-code](https://docs.warp.dev/factories/factory-as-code.md)

### Inferences
- Toolchain setup can come from the image (as in `node:22-bookworm-slim`) or from `setupCommands`. The example's description suggests the image is the preferred place for the toolchain.
- Egress for package registries would need to go in `networkPolicy.allowedHosts`, or in `extends` a Warp-managed policy such as `warp/package-registries@1.0.0`. This is inferred from the schema, not from a worked example.

### Gaps
- Whether `setupCommands` run as root or as a normal user, and their time limits. Not documented in what I read.
- Full macOS and Windows runner behavior beyond the schema rules.
- Whether `workerHost` runners use the same runner schema. Not confirmed.
- Whether `x-warp-power-of-two` is enforced at save time. Not tested.
