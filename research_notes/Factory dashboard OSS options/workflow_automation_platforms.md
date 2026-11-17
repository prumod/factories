# Workflow and agent platforms as candidate factory dashboards

Research date: 2026-11-17. Scope: free and open-source platforms for one self-hosted AI coding factory with one dashboard.

Star, fork, issue and push data come from the GitHub REST API, fetched 2026-11-17 (example: https://api.github.com/repos/superplanehq/superplane). Several SuperPlane facts come from unofficial pages.dev mirrors, because docs.superplane.com returned 404. Those sources are labelled "mirror" below.

## Key Question 1: Does SuperPlane's own UI give Runs, Automations, Secrets and Inbox (approvals) for free, and what is missing?

### Takeaway
SuperPlane's UI gives per-node run history and logs, organization secrets, and approval points described as a product feature. I found no verified cross-app runs list, no inbox list, and no agent or MCP configuration screen. Most of the doc evidence comes from unofficial mirrors.

### Cited Findings
- A canvas is "a visual graph of nodes connected by subscriptions." Multiple runs can execute at once. Clicking a node opens its run history, and each node has a Payload tab and "Execution logs for each run." — [Canvas docs (mirror)](https://d83afa52.docs-e1p.pages.dev/concepts/canvas/)
- Canvases are versioned: you edit a draft, then publish. The CLI has `superplane canvases get <name>` and `superplane canvases update -f`. The same page says "Changes are saved automatically," which conflicts with the draft and publish model. — [Canvas docs (mirror)](https://d83afa52.docs-e1p.pages.dev/concepts/canvas/)
- The canvas page has no approvals or inbox section, and it does not say whether canvases live in git. — [Canvas docs (mirror)](https://d83afa52.docs-e1p.pages.dev/concepts/canvas/)
- Secrets are created in Organization Settings > Secrets. Each secret holds named key-value pairs. Four permissions apply: secrets.read, create, update and delete. By default only Admin and Owner have them. secrets.read shows a secret but not its values. "Secret data is encrypted before storage." Components reference secrets by name and key. — [Secrets docs (mirror)](https://9e818e18.docs-e1p.pages.dev/security/secrets/)
- The same secrets page names the SSH Command component as a user of secrets. It does not mention external backends such as Vault or AWS Secrets Manager, or MCP and agent credentials. A search excerpt from another mirror says only SSH Command can use secrets today. The fetched page does not say that, so the two sources conflict. — [Secrets docs (mirror)](https://9e818e18.docs-e1p.pages.dev/security/secrets/)
- The homepage says "Guardrails define approval points and escalation paths" and "Human judgment pauses and escalates." The board has Backlog, Implement, Verify and Done columns. Cards show agent status, assignees and linked PRs. The homepage shows no approvals screen. — [SuperPlane homepage](https://superplane.com)
- The 0.22.0 release post (26 May 2026) says "The biggest visible change is the rename from 'canvases' to Apps across the product UI." It also adds agent working modes, YAML and visual diffs before publishing, run records that carry the originating version ID, structured runner logs, a first version of "Console" ("a dashboard-style surface"), and push-trigger path filters. It does not mention secrets, approvals, RBAC or git storage. — [0.22.0 post](https://superplane-website.pages.dev/blog/superplane-0-22-0/)
- The 1.0.0 release (27 Oct 2026) says "Implement runs the agent," "Verify addresses PR comments and status checks," and the task reaches Done when the PR merges. — [Releases](https://github.com/superplanehq/superplane/releases)
- RBAC lives under `ee/rbac`. The core registers a Community version that refuses licensed operations (custom roles and groups). Billing is always installed. — [ee directory](https://github.com/superplanehq/superplane/tree/main/ee)

### Inferences
- Runs: per-node history and logs cover inspecting one node. A list of all runs across apps is not verified. Runs is PARTIAL.
- Secrets: organization secrets are native and encrypted. Whether they can hold MCP or agent credentials is unknown, and sources conflict on which components can use them. Secrets is PARTIAL for our use.
- Inbox: approval points appear as a product concept, but no inbox list appears on any fetched page. Inbox is PARTIAL at most.
- Automations: triggers are canvas nodes, and push triggers now support path filters (0.22.0). Whether the GitHub trigger can match `issue_assigned` plus labels, as `automations/*/automation.md` requires, is unchecked.
- Recommendation (my inference, not tested): keep SuperPlane as the engine. Use its per-node runs and organization secrets. Build the missing screens (cross-app runs, inbox, MCP and agent settings) as one thin layer. Replacing the engine would cost more than building those screens, if the gaps hold on our instance.

### Gaps
- docs.superplane.com returned 404. Every SuperPlane doc fact above comes from a mirror. Confirm against the official docs or on our installed version.
- The CLI change-request commands (`canvases change-requests` with list, approve, unapprove, reject and resolve) come from a search excerpt. The page I tried returned 404, and I kept no URL for the excerpt. Confirm with `superplane --help`.
- SuperPlane's GitHub trigger filters on assignee and label: unchecked.
- Self-host SSO and user auth: no source found.
- Agent configuration, Settings and user menu screens: no source found.
- Scorers, benchmarks and self-improvement: no evidence gathered for SuperPlane.
- A third-party claim that 0.24.0 added "Git-backed apps" appeared only in a search aggregator snippet. Unconfirmed.
- The raw GitHub README returned text that looked like homepage marketing. I did not use it as a source.

## Key Question 2: Which platforms keep configuration in git and let people edit it in a UI?

### Takeaway
Windmill has the most complete documented two-way git sync. Its free tier limits git sync to 2 users. Kestra makes git the source of truth through NamespaceSync, but the core/enterprise split is unsettled. n8n's git sync is paid. SuperPlane exports and applies YAML through its CLI, and I found no evidence that it stores definitions in git.

### Cited Findings
- Windmill commits workspace changes to git on each deploy. Git-to-workspace sync is optional, by webhook or polling, and runs in both directions. Commits from Windmill carry a `[WM]` prefix and sync skips them. UI edits commit when deployed, not on every save. — [Windmill git sync](https://www.windmill.dev/docs/advanced/git_sync)
- Windmill's synced types include scripts, flows, apps, folders, resources, variables (secrets optional), schedules, triggers, workspace settings and users. The default synced path is `f/**`. — [Windmill git sync](https://www.windmill.dev/docs/advanced/git_sync)
- Windmill's git sync is "available on Cloud and Enterprise Self-Hosted, and on Community Edition for workspaces with up to 2 users." Automatic sync from Git is "Enterprise Edition only." — [Windmill git sync](https://www.windmill.dev/docs/advanced/git_sync); the 2-user limit is repeated on [Windmill pricing](https://www.windmill.dev/pricing)
- Windmill's CI alternative is `wmill sync push`, and the docs say not to run both. — [Windmill git sync](https://www.windmill.dev/docs/advanced/git_sync)
- Kestra: with `NamespaceSync` or `TenantSync`, git is the source of truth. Enterprise adds apps and unit tests to NamespaceSync, blueprints and dashboards to TenantSync, PushBlueprints, SyncBlueprints and a UI Promote action. — [Kestra Git docs](https://kestra.io/docs/version-control-cicd/git)
- Kestra conflict: a secondary source (the pricing page) says Git and CI/CD integrations are in the core OSS edition. The docs page does not say which NamespaceSync features are core. — [Kestra pricing](https://www.kestra.io/pricing)
- n8n's source control docs conflict. The Classic Environments overview lists Business and Enterprise plans. The Public API page labels Environments as Enterprise and says the status and push endpoints need n8n 2.39.0 or later. New Environments (Preview) is Enterprise only. — [n8n source control](https://docs.n8n.io/administer/use-source-control-and-environments)
- SuperPlane canvases are YAML through the CLI, versioned, with drafts and publish. The mirror does not say where they are stored. — [Canvas docs (mirror)](https://d83afa52.docs-e1p.pages.dev/concepts/canvas/)

### Inferences
- Windmill is the only candidate read so far that matches "definitions in git, editable in the UI" with a documented round trip. On the free tier, git sync stops at 2 users. A team bigger than that needs the paid tier, or CI-only push if that works on Community Edition (unverified).
- Kestra fits "git as source" in the core edition only if the secondary pricing claim holds. Confirm before relying on it.
- Code-first tools (Trigger.dev, Hatchet, Temporal, Inngest) keep definitions in code, so the UI cannot edit them. This is my general reading, not checked per tool.

### Gaps
- Windmill: whether CI push works on Community Edition with more than 2 users.
- Kestra: whether NamespaceSync is core or Enterprise. The sources conflict.
- SuperPlane: whether canvases can be git-backed. The 0.24.0 claim is unconfirmed (see Key Question 1).
- Activepieces: Git Sync tier unresolved. One aggregator says it is not in Community Edition, and its editions table is garbled.
- Langflow, Dify, Hatchet: export and git support not checked.

## Key Question 3: Which platforms give secrets and MCP management that we could reuse?

### Takeaway
Windmill, Langflow and SuperPlane have the clearest secrets stores in the sources. Windmill's external Vault is Enterprise only. n8n, Langflow, Windmill, Trigger.dev and SuperPlane all have some MCP support, but none of the sources showed an MCP connection manager we could reuse as is.

### Cited Findings
Secrets:
- Windmill: variables, resources, scripts, apps and flows are unlimited on Community Edition. Secrets with custom encryption are included. External secret backends such as HashiCorp Vault are Enterprise only. — [Windmill pricing](https://www.windmill.dev/pricing)
- SuperPlane: organization secrets, encrypted before storage and gated by four permissions. See Key Question 1. — [Secrets docs (mirror)](https://9e818e18.docs-e1p.pages.dev/security/secrets/)
- Langflow: component API keys can be stored as global variables in Settings or imported from the runtime environment. Stored values are encrypted or referenced. — [Langflow API keys (1.9.0 docs)](https://docs.langflow.org/1.9.0/api-keys-and-authentication)
- Kestra: secrets are namespace-scoped and encrypted. The OSS encryption and namespace scope come from a Cloud IT guide, so treat them as indicative. Secret Manager integrations are Enterprise. — [Kestra Cloud IT guide](https://kestra.io/docs/enterprise/cloud/setup-for-it); [Kestra Enterprise features](https://kestra.io/features/enterprise)
- Trigger.dev: environment variables are managed per project and per environment, with bulk paste of `.env` files. — [Trigger.dev env vars](https://trigger.dev/docs/deploy-environment-variables)

MCP:
- n8n: the MCP Client Tool attaches to an AI Agent as a tool. The MCP Server Trigger exposes n8n workflows as MCP tools over SSE or streamable HTTP. Persistent connections need one server instance, so queue mode with several webhook replicas needs care. — [MCP Client Tool](https://docs.n8n.io/integrations/builtin/cluster-nodes/sub-nodes/n8n-nodes-langchain.toolmcp/); [MCP Server Trigger](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-langchain.mcptrigger.md)
- Langflow runs as an MCP server and as an MCP client. In server mode the `env` object applies only to the mcp-proxy process, so the docs say API keys go in `args`. — [Langflow MCP server](https://docs.langflow.org/mcp-server); [Langflow MCP client](https://docs.langflow.org/mcp-client)
- Windmill exposes scripts and flows through an MCP gateway at `/api/mcp/gateway` over streamable HTTP. Claude Code connects with `claude mcp add --transport http windmill`. Source is a search excerpt. — [Windmill MCP (search excerpt)](https://www.windmill.dev/docs/core_concepts/mcp)
- Trigger.dev runs an MCP server with `npx trigger.dev@latest mcp`, with a dev-only mode. It serves developer assistants, not as a secrets or MCP manager. — [Trigger.dev MCP](https://trigger.dev/docs/mcp-introduction)
- SuperPlane: a SuperPlane MCP server is listed in a directory. I found no official MCP docs. — [mcpservers.org listing](https://mcpservers.org/servers/superplanehq/superplane)

### Inferences
- Our agents need MCP servers. Langflow and n8n document both directions (server and client), but neither source showed a screen that manages connections. A thin layer on our side would cover this.
- The Langflow env-var question matters. If global variables cannot fill MCP stdio `env`, API keys must go in `args`, which the docs describe. Keys in `args` may show up in process listings. This is a general concern, not checked for Langflow.

### Gaps
- n8n credentials UI: not fetched.
- Windmill: whether an MCP tool can approve a suspended flow is unverified.
- Langflow: whether global variables resolve inside MCP stdio `env`. An Astra guide suggests they do not work in server commands. I kept no URL for it, so this is unresolved.
- Dify: MCP support found only as third-party plugins. I kept no URL for the listings.
- Activepieces: pieces as MCP servers, and a built-in MCP server (OAuth). Tier unclear. Secondary sources only, no URL kept.
- SuperPlane: whether its secrets can reach MCP or agent credentials is unverified, and the scope conflicts between sources.
- Hatchet: secrets, MCP and approvals not checked.

## Key Question 4: Which of the target screens does each candidate cover?

Legend: NATIVE = the platform UI does it. PARTIAL = some is native and the rest must be built. PLUGGABLE = plugin, extension, embed or API. BUILD = we build it on the platform's API. N/A = the concept does not apply. ? = not verified in this pass. A "?" is not evidence that the feature is missing. Scorers, Self-improve and Benchmarks have no evidence for any candidate. BUILD is my default there, not a finding.

### Takeaway
SuperPlane has the most verified cells across our screens. No candidate is fully native on the screens we need. Most other cells are unverified, so the matrix shows coverage in the sources read, not a complete comparison.

### Cited Findings

| Candidate | New Chat | Inbox | Runs | MCPs & apps | Secrets | Agents | Automations | Scorers | Self-improve | Benchmarks | Factory defn | Settings | Current user |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| SuperPlane | ? | PARTIAL | PARTIAL | PARTIAL | PARTIAL | PARTIAL | PARTIAL | ? | BUILD | BUILD | PARTIAL | NATIVE | ? |
| n8n | ? | ? | ? | PARTIAL | ? | ? | ? | ? | BUILD | BUILD | BUILD | ? | ? |
| Windmill | ? | PARTIAL | ? | PARTIAL | NATIVE | ? | NATIVE | ? | BUILD | BUILD | NATIVE (CE: 2 users) | ? | ? |
| Activepieces | ? | PARTIAL | ? | PARTIAL | ? | ? | ? | ? | BUILD | BUILD | ? | ? | ? |
| Dify | ? | PARTIAL | ? | PLUGGABLE | ? | ? | ? | ? | BUILD | BUILD | ? | ? | ? |
| Langflow | ? | ? | ? | PARTIAL | NATIVE | ? | ? | ? | BUILD | BUILD | ? | ? | ? |
| Kestra | ? | PARTIAL | ? | ? | PARTIAL | ? | ? | ? | BUILD | BUILD | PARTIAL | ? | ? |
| Trigger.dev | BUILD | PARTIAL | ? | PLUGGABLE | PARTIAL | BUILD | ? | BUILD | BUILD | BUILD | BUILD | ? | ? |
| Hatchet | ? | ? | NATIVE (secondary) | ? | ? | ? | NATIVE (secondary: cron) | BUILD | BUILD | BUILD | BUILD | ? | ? |
| Temporal UI | BUILD | BUILD | NATIVE | BUILD | BUILD | BUILD | ? | BUILD | BUILD | BUILD | BUILD | ? | N/A (no login, secondary) |

Evidence per cell:
- SuperPlane Inbox, Runs, Automations, Secrets, Factory defn: see Key Question 1. SuperPlane Settings: Organization Settings exists, per the [secrets docs (mirror)](https://9e818e18.docs-e1p.pages.dev/security/secrets/). SuperPlane Agents: agent working modes ([0.22.0 post](https://superplane-website.pages.dev/blog/superplane-0-22-0/)) and the Implement and Verify stages ([Releases](https://github.com/superplanehq/superplane/releases)).
- Kestra Inbox: a Pause task holds an execution until someone resumes it. The UI Resume button asks for an approval status and a reason, which become task outputs. The PAUSED state is stored in the database, and with no timeout the run waits. — [Kestra pause and resume](https://kestra.io/docs/how-to-guides/pause-resume). Approver assignment by user or RBAC group is the Enterprise HumanTask. — [HumanTask](https://kestra.io/plugins/core/flow-ee/io.kestra.plugin.ee.flow.humantask)
- Windmill Inbox: approvals are suspend-and-resume steps. Each approver gets a secret URL. Customising approval permissions and adding a form to the approval page are Cloud and Enterprise Self-Hosted only. — [Windmill flow approval (search excerpt)](https://www.windmill.dev/docs/flows/flow_approval)
- Windmill Automations: schedules and triggers are synced item types, so they exist. Their UI was not seen. — [Windmill git sync](https://www.windmill.dev/docs/advanced/git_sync)
- Dify Inbox: the Human Input node pauses a workflow for a form response, with a default 3-day timeout branch. This is an Enterprise docs page (v3.10), so Community availability is unverified. — [Dify Human Input (search excerpt)](https://enterprise-docs.dify.ai/en/3.10.x/use/nodes/human-input)
- Dify MCPs: PLUGGABLE, because only third-party MCP plugins were found. No official support verified.
- Trigger.dev Inbox: a waitpoint token pauses a run until someone completes it through a token URL or the API. — [Trigger.dev wait for token](https://trigger.dev/docs/wait-for-token). A dashboard approval button is unverified.
- Trigger.dev MCPs: the developer MCP server. — [Trigger.dev MCP](https://trigger.dev/docs/mcp-introduction)
- Langflow Secrets: global variables. — [Langflow API keys](https://docs.langflow.org/1.9.0/api-keys-and-authentication). Langflow MCPs: server and client docs. — [server](https://docs.langflow.org/mcp-server); [client](https://docs.langflow.org/mcp-client)
- Hatchet Runs and cron: a web dashboard exists in the self-hosted stack. A third-party listing says it shows runs, workers, cron jobs and rate limits (no URL kept). — [Hatchet self-hosting](https://docs.hatchet.run/self-hosting)
- Temporal UI Runs: shows workflow execution state and history, and history can be downloaded as JSON. — [Temporal Web UI](https://docs.temporal.io/web-ui)
- n8n MCPs: built-in MCP Client Tool and MCP Server Trigger nodes. These are workflow nodes, not a management screen. — see Key Question 3.

### Inferences
- SuperPlane is the only candidate with verified coverage across Runs, Secrets, Inbox and Factory defn. This reflects which sources I read, not a full comparison.
- Code-first tools mark most UI screens BUILD. They offer little as a dashboard, but they could back a custom dashboard.

### Gaps
- Most "?" cells, especially New Chat, Settings and Current user for most candidates.
- Dify Agents, Langflow Agents and Kestra Executions UI: not verified.
- Hatchet secrets, MCP and approvals: not checked.
- Temporal UI "no login" is from a secondary Control Plane template doc. I kept no URL for it.

## Key Question 5: What are the licence, self-host footprint, auth and SSO, and activity of each candidate?

### Takeaway
n8n's licence allows internal business use but not distribution or client-facing hosting, and it is not OSI open source. Inngest's SSPL is not OSI either. Flowise is archived. Dify's licence bars multi-tenant operation. For a single internal factory, SSO is Enterprise-only or unverified for most candidates, and SuperPlane's self-host SSO is not documented.

### Cited Findings

| Candidate | Licence (checked) | Stars / forks | Last push | Self-host footprint | Free auth and SSO |
|---|---|---|---|---|---|
| SuperPlane | Apache 2.0 core. `ee/` under the SuperPlane Enterprise Edition licence ([LICENSE](https://raw.githubusercontent.com/superplanehq/superplane/main/LICENSE); [ee](https://github.com/superplanehq/superplane/tree/main/ee)) | 10,072 / 710 ([API](https://api.github.com/repos/superplanehq/superplane)); 272 open issues | 2026-11-17 | Docker Compose on one Linux machine, or Kubernetes on AWS, Azure or GCP ([homepage](https://superplane.com)) | Not found. RBAC is Enterprise ([ee](https://github.com/superplanehq/superplane/tree/main/ee)) |
| n8n | Sustainable Use License v1.0. Not OSI open source ([LICENSE.md](https://raw.githubusercontent.com/n8n-io/n8n/master/LICENSE.md)) | 210,727 / 61,543 ([API](https://api.github.com/repos/n8n-io/n8n)) | 2026-11-17 | Not checked | SSO is Enterprise according to secondary sources. Not verified |
| Windmill | AGPLv3 for the build without the enterprise feature flag, per a search summary (not verified; see Gaps). GitHub reports NOASSERTION ([API](https://api.github.com/repos/windmill-labs/windmill)) | 18,618 / 1,165 | 2026-11-17 | Not checked | SSO on Community Edition capped at 10 users. Custom OAuth and SAML/SCIM group sync are Enterprise ([pricing](https://www.windmill.dev/pricing)) |
| Activepieces | MIT for most files. `packages/ee` under the Activepieces Enterprise licence; production use needs paid seats ([LICENSE](https://raw.githubusercontent.com/activepieces/activepieces/main/LICENSE); [ee](https://raw.githubusercontent.com/activepieces/activepieces/main/packages/ee/LICENSE)) | 25,581 / 4,476 ([API](https://api.github.com/repos/activepieces/activepieces)) | 2026-11-17 | Not checked | SSO, RBAC and audit logs are Enterprise according to secondary sources. Not verified |
| Dify | Modified Apache 2.0. No multi-tenant operation without written permission. The LOGO and copyright must stay ([LICENSE](https://raw.githubusercontent.com/langgenius/dify/main/LICENSE)) | 161,348 / 25,516 ([API](https://api.github.com/repos/langgenius/dify)) | 2026-11-17 | Not checked | Not verified |
| Langflow | MIT ([LICENSE](https://raw.githubusercontent.com/langflow-ai/langflow/main/LICENSE)) | 156,720 / 10,423 ([API](https://api.github.com/repos/langflow-ai/langflow)) | 2026-11-17 | Not checked | Not verified |
| Kestra | Apache 2.0 for core ([API](https://api.github.com/repos/kestra-io/kestra)). Enterprise features are commercial | 30,249 / 3,536 | 2026-11-17 | Not checked | SSO, OIDC and SCIM are Enterprise ([features](https://kestra.io/features/enterprise)) |
| Trigger.dev | Apache 2.0 by GitHub detection ([API](https://api.github.com/repos/triggerdotdev/trigger.dev)). Enterprise directories not checked | 16,776 / 1,534 | 2026-11-17 | Docker Compose with webapp, worker and supervisor; needs its own Postgres and Redis; Helm chart for Kubernetes ([docs](https://trigger.dev/docs/self-hosting/docker)) | Not verified |
| Inngest (excluded) | SSPL 1.0. Not OSI ([LICENSE.md](https://raw.githubusercontent.com/inngest/inngest/main/LICENSE.md)) | 6,048 / 393 ([API](https://api.github.com/repos/inngest/inngest)) | 2026-11-17 | Not checked | Not checked |
| Hatchet | MIT ([API](https://api.github.com/repos/hatchet-dev/hatchet)) | 8,301 / 539 ([API](https://api.github.com/repos/hatchet-dev/hatchet)) | 2026-11-17 | Engine, REST API and web dashboard. Workers connect on gRPC port 7077. The all-in-one image needs only a Postgres connection string ([docs](https://docs.hatchet.run/self-hosting)) | Not checked |
| Temporal UI | MIT for `temporalio/ui` ([API](https://api.github.com/repos/temporalio/ui)). Temporal server MIT per a secondary source, no URL kept | 449 / 204 | 2026-11-17 | Not checked in depth | No login in the UI, per a secondary source (no URL kept) |
| Flowise (excluded) | Apache 2.0 except `packages/server/src/enterprise`, under a commercial licence ([LICENSE.md](https://raw.githubusercontent.com/FlowiseAI/Flowise/main/LICENSE.md)) | 55,574 / 25,094 ([API](https://api.github.com/repos/FlowiseAI/Flowise)) | 2026-08-13; `archived: true` | Not checked | Not checked |

Other facts:
- n8n licence terms: use is allowed "only for your own internal business purposes or for non-commercial or personal use." Distribution is allowed only if free and non-commercial. `.ee.` files need an n8n Enterprise License. — [LICENSE.md](https://raw.githubusercontent.com/n8n-io/n8n/master/LICENSE.md)
- n8n FAQ: internal use is free, and consulting is allowed. Hosting n8n as a service where clients build workflows is not allowed. A managed service on your own instance is allowed if clients do not access the instance directly. — [n8n licence FAQ](https://docs.n8n.io/n8n-community-license/community-license/license-faq)
- Inngest SSPL: Section 13 requires releasing the service's source if it is offered to third parties as a service. Section 10 forbids further restrictions. The licence converts to Apache 2.0 after a third anniversary. — [LICENSE.md](https://raw.githubusercontent.com/inngest/inngest/main/LICENSE.md)
- Windmill Community Edition limits: 3 workspaces, 50 users, job-run detail kept 30 days or less, no audit logs, community support on Discord. — [Windmill pricing](https://www.windmill.dev/pricing)
- Flowise is archived. Its latest release was flowise@3.1.4, published 2026-07-29. — [GitHub release data](https://api.github.com/repos/FlowiseAI/Flowise/releases/latest)
- SuperPlane activity: repo created 2025-05-07. v0.22.0 on 2026-05-26; v1.0.0 on 2026-10-27. — [Releases](https://github.com/superplanehq/superplane/releases); [0.22.0 post](https://superplane-website.pages.dev/blog/superplane-0-22-0/)
- The Hatchet v1 repo was archived on 28 Oct 2025 and should not be used. Use the main repo. — [hatchet-v1](https://github.com/hatchet-dev/hatchet-v1)
- Re-checked on 2026-11-17 by API: SuperPlane 272 open issues; Inngest 393 forks (an earlier fetch summary said 539, which was wrong); Hatchet 539 forks and 115 open issues.

### Inferences
- For a single internal factory, n8n's licence permits the use we need. Its terms are not OSI open source, though, so call it source-available if the requirement is open source.
- Inngest's SSPL is not OSI-approved. This is my general knowledge; the fetched licence page does not say it.
- Windmill's free tier (2-user git sync, 10-user SSO, 30-day run retention) is tight for a team. A one-operator factory may fit.
- Excluded: Flowise (archived), Inngest (SSPL, not OSI), and the Hatchet v1 repo (archived). Temporal UI is a debugging tool, so it stays in the matrix for comparison only.

### Gaps
- Windmill AGPLv3 claim: from a search summary with no URL kept. Check the LICENSE file at https://github.com/windmill-labs/windmill.
- Inngest OSI status: general knowledge.
- n8n footprint and SSO tier: not fetched, and the source-control tier conflicts.
- SuperPlane self-host auth and SSO: none found.
- Activepieces editions table: unverified. Check the official editions page.
- Dify, Langflow, Kestra and Trigger.dev footprint: not checked in depth.
- Hatchet auth: not checked.
