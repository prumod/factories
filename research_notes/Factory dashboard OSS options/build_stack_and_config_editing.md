# Factory dashboard: build stack and config editing

Date of research: 2026-11-17. Scope: Part A (dashboard building blocks) and Part B (editing git-stored config, and secrets).

How to read this file:
- "Verified" means I read the primary page this session (official repo, pricing page, or docs).
- "Search snippet" means the claim came from a search result or a third-party page, not a page I fetched. Treat it as unconfirmed.
- "Not checked" means no source this session. Those items are gaps.
- Cells in the per-screen matrix are my assessments, based on each tool's known scope. Only the cited licence, SSO and Postgres facts were checked.

## Key question 1: Least-effort stack for about six screens reading Postgres and GitHub

### Takeaway
Build one small TypeScript app (Next.js, or Vite with shadcn/ui) that reads Postgres through a read-only role and writes config through the GitHub API. Do not use an app builder, NocoDB (not free software since 2026), or Backstage for this job. Add Grafana only if you want ad hoc charts over Postgres.

### Cited Findings

#### Tool facts

| Tool | Licence | Free-tier SSO / OIDC | Postgres | Status |
|---|---|---|---|---|
| Backstage | Apache-2.0 (not checked) | Not checked | Not checked | Scaffolder action `publish:github:pull-request` exists ([docs](https://backstage.io/docs/reference/plugin-scaffolder-backend-module-github.createpublishgithubpullrequestaction), search snippet) |
| Refine | MIT ([repo](https://github.com/refinedev/refine), search snippet) | Auth is your code (inference) | Via your own data provider (inference) | Headless React framework |
| React Admin | MIT ([repo](https://github.com/marmelab/react-admin), verified). Commercial Enterprise Edition exists for support ([repo](https://github.com/marmelab/react-admin), verified) | Auth is your code (inference) | Via your own data provider (inference) | Headless React framework |
| Appsmith | Apache-2.0 ([repo](https://github.com/appsmithorg/appsmith), verified). Root listing shows no `ee` folder; page was truncated | Free and Business: Google and GitHub sign-in only. OIDC and SAML are Enterprise-only ([pricing](https://www.appsmith.com/pricing), verified) | Not checked | App builder |
| ToolJet | AGPL-3.0 ([repo](https://github.com/ToolJet/ToolJet), verified) | Conflicting. Search snippets put SAML under the paid Team tier. Official pricing page not fetched | Not checked | App builder |
| Budibase | GPLv3 core per [Budibase blog](https://budibase.com/blog/updates/supporting-eu-digital-sovereignty/) (search snippet). Enterprise code under BSL | Free tier: "Standard SSO", unlimited users, one workspace. PKCE OIDC is Enterprise-only ([pricing](https://budibase.com/pricing/), verified). Integration page says OIDC is free ([page](https://budibase.com/integrations/auth/oidc), search snippet only). Conflict unresolved | Not checked | App builder |
| NocoDB | Sustainable Use License since 2026-01-09 (v0.301.0 onward). Not OSI-approved. Earlier builds were AGPL-3.0 ([licence doc](https://nocodb.com/docs/self-hosting/license), verified) | OIDC on self-host is paid per search snippet ([auth docs](https://nocodb.com/docs/product-docs/account-settings/authentication), not fetched) | Not checked | Excluded: fails the free and open-source constraint |
| Grafana | AGPL-3.0 (not checked) | Generic OAuth (OIDC-capable) works on OSS, per [MojoAuth guide](https://docs.mojoauth.com/applications/integrations/grafana/) and [archived v8.0 docs](https://archive.grafana.com/docs/grafana/v8.0/auth/generic-oauth/) (secondary). Team sync is Enterprise-only ([auth overview](https://grafana.com/docs/auth/overview/), search snippet) | Built-in PostgreSQL data source, read-focused, PostgreSQL 9.0+. Standalone plugin from Grafana v13.2 ([docs](https://grafana.com/docs/grafana/latest/datasources/postgres/), verified) | Metrics and charts. No write-back |
| Metabase | AGPL ([pricing](https://www.metabase.com/pricing.md), verified) | Google sign-in on Open Source. SAML, OIDC and JWT are Pro and Enterprise only. LDAP is basic on Open Source ([pricing](https://www.metabase.com/pricing.md), verified) | Not checked | BI, read-only for your purposes |
| Evidence | MIT ([repo](https://github.com/evidence-dev/evidence), verified) | No auth of its own (inference: static output) | Not listed on repo page. Not checked | Builds pages from SQL at build time (inference). Repo says reports are written "using SQL and markdown" |
| Next.js or Vite + shadcn/ui | Not checked (MIT expected) | Your code (inference) | Your code, e.g. `pg` (inference) | Build from scratch |

Footprint (general knowledge, not checked): Backstage needs its own backend, database and frontend build. Each app builder brings its own database and services. Grafana and Metabase each add one service. Shadcn needs one container.

#### Per-screen fit

Legend: N = NATIVE (the tool does this job out of the box). P = PLUGGABLE (a plugin, panel or connector covers most of it). B = BUILDABLE-ONLY (custom code). X = N/A (the tool does not fit this job).

| Screen | Backstage | Refine | React Admin | Appsmith | ToolJet | Budibase | NocoDB | Grafana | Metabase | Evidence | Shadcn app |
|---|---|---|---|---|---|---|---|---|---|---|---|
| New Chat | B | B | B | B | B | B | X | X | X | X | B |
| Inbox | B | B | B | N | N | N | P | P | P | X | B |
| Runs | B | B | B | N | N | N | P | P | P | X | B |
| MCPs | B | B | B | B | B | B | X | X | X | X | B |
| Secrets (names only) | B | B | B | B | B | B | X | X | X | X | B |
| Agents | B | B | B | B | B | B | X | X | X | X | B |
| Automations | B | B | B | B | B | B | X | X | X | X | B |
| Scorers | B | B | B | P | P | P | P | N | N | N (static) | B |
| Self-improvement | P | B | B | B | B | B | X | X | X | X | B |
| Benchmarks | B | B | B | P | P | P | P | N | N | N (static) | B |
| Factory definition | P | B | B | B | B | B | X | X | X | X | B |
| Settings | P | B | B | N (own admin) | N (own admin) | N (own admin) | N (own admin) | N (own admin) | N (own admin) | X | B |

Notes on the matrix:
- "Settings" as N means the tool's own admin screens (users, login). It does not mean factory settings.
- "New Chat" means creating a run. In practice that is a GitHub issue assigned to the factory's login, which triggers the automation. Every tool needs custom code for that.
- Any screen that edits git-stored config is B for code-based tools and X for BI tools. See Key question 2.

#### Repo facts (observed)

- Postgres is already in the stack: `postgres:17.5` at [deploy/docker-compose.yml:41](../../deploy/docker-compose.yml). A dashboard can reuse it with a read-only role.
- Validator: [scripts/validate.sh:26](../../scripts/validate.sh) runs `apps/backend/dist/src/validate.js` on the definition directory. It needs Node 22.
- 12 JSON Schemas are in `apps/backend/schemas/` (agent, automation, factory, policy, runner, skill, ticket, run-record, and the triage, plan, implement and verify results).
- `config/` holds `agents/` (foreman, implementer, reviewer), `automations/issue-assigned`, 9 files in `messages/`, 4 in `prompts/`, 3 in `policies/`, 1 runner, and 4 skill folders.
- A recent commit mentions a fine-grained GitHub token (commit `1735638`, "Read CI from Actions workflow runs so a fine-grained token works"). This shows the factory already uses one.

### Inferences
- The six-screen dashboard is mostly live lists plus one git-config editor. A BI tool can cover the read screens. No tool here covers the git editor without custom code.
- App builders keep their app definitions in their own database, not in git. That conflicts with the git-stored config model.
- For one user, SSO is optional. A GitHub login restricted to one account, or a reverse proxy in front of the app, is enough (inference, not checked).
- Effort (my estimates, not measured):
  - Option A, Next.js or Vite + shadcn/ui: about 2 to 3 weeks part-time for the read screens, the config editor, and validation. Recommended.
  - Option B, app builder: about 1 to 2 weeks for read screens. The config editor is still custom code, and it adds a service with its own database.
  - Option C, Backstage: several weeks to set up. Not recommended for one factory.
  - Option D, Grafana added to A: about 1 to 2 days for charts. Adds one AGPL service.
  - Option E, Metabase added to A: about 1 to 2 days for questions and dashboards. Adds one AGPL service. OIDC needs a paid tier.
- Recommended stack: Option A, with Grafana added only if you want ad hoc metric exploration.

### Gaps
- Not checked: Backstage licence, Refine and React Admin auth and data-provider details, Evidence Postgres support, footprint numbers for any tool, the Appsmith and Budibase Postgres support.
- Unresolved conflicts: ToolJet free-tier SSO (official pricing page not fetched). Budibase OIDC (pricing page says PKCE OIDC is Enterprise, integration page says free). NocoDB self-host OIDC (search snippet only).
- The owner's sidebar lists 12 screens. This matrix covers all 12. The owner should confirm which screens are needed in v1.
- Grafana's current generic-OAuth page was not fetched. The claim rests on a third-party guide and an archived page.

## Key question 2: Recommended pattern to edit git-stored config with validation and review

### Takeaway
Use the pull request pattern. The dashboard edits a branch, runs `scripts/validate.sh`, and opens a PR. Merging the PR is the review gate. Use rjsf (react-jsonschema-form) for structured files and a plain code editor for prompt bodies and templates. Do not make the database the source of truth.

### Cited Findings

#### Prior art for the PR pattern
- Decap CMS editorial workflow: each draft is a commit on a branch, with a PR. Publishing merges the PR. Enable with `publish_mode: editorial_workflow` ([docs](https://decapcms.org/docs/editorial-workflows/), verified via search snippet). Licence MIT ([site](https://decapcms.org/), search snippet). Decap supports GitHub ([docs](https://decapcms.org/docs/editorial-workflows/), search snippet).
- Backstage scaffolder action `publish:github:pull-request` publishes a PR with changes, reviewers and a draft option ([docs](https://backstage.io/docs/reference/plugin-scaffolder-backend-module-github.createpublishgithubpullrequestaction), search snippet).

#### Form generation from schemas
- rjsf (react-jsonschema-form) is Apache-2.0. Its README says it uses JSON Schema to build web forms ([repo](https://github.com/rjsf-team/react-jsonschema-form), verified). The README does not name supported JSON Schema drafts.

#### Validation
- `scripts/validate.sh` runs the same validator the core uses ([scripts/validate.sh:26](../../scripts/validate.sh)).
- Per the project AGENTS.md, validation also catches template handler errors. An unknown or repeated event, or one without a handler, fails `scripts/validate.sh` ([AGENTS.md](../../AGENTS.md), "Layout" section).
- The project AGENTS.md says the core loads the definition from `FACTORY_DEFINITION_DIR`. It does not say whether the factory reloads on change.

### Pattern comparison

| Pattern | Fit for one user | Pros | Cons | Verdict |
|---|---|---|---|---|
| 1. UI writes files, opens PR (Decap, Backstage style) | High | Git stays the source of truth. PR gives diff, review, rollback. No new state | Needs a reload step after merge. Needs a GitHub token | Use |
| 2. Forms from existing JSON Schemas (rjsf) | High for YAML and JSON | Reuses the 12 schemas. Same rules on server and client | Draft support not checked. Prompt bodies and TSX are not form-shaped | Use for `factory.yaml`, runners, policies, automation frontmatter |
| 3. Code editor with schema validation (Monaco or CodeMirror with a YAML schema plugin) | Medium | Edits any file exactly as on disk, including TSX and Markdown | Raw YAML is error-prone. Monaco is heavy. Licences of monaco-yaml and CodeMirror not checked | Use as the editor for `agent.md` bodies and `messages/*.tsx` |
| 4. Database is the source, git is an export | Low | Easy queries and runtime toggles | Two sources of truth. Breaks the git-stored model. Needs an export step | Do not use |
| 5. GitOps reconcile (Argo CD, Flux) | Low for one Compose host | Automatic sync from git | Built for Kubernetes (knowledge, not checked). Adds controllers. Argo CD is Apache-2.0 ([repo](https://github.com/argoproj/argo-cd), verified). Flux not checked | Do not use. A merge hook that pulls, validates and restarts is enough |

### Inferences
- Proposed flow for pattern 1:
  1. The dashboard reads the files from the default branch.
  2. The owner edits in a form (rjsf) or a code editor.
  3. The server writes to a branch such as `dashboard/<slug>-<timestamp>` and runs `scripts/validate.sh`. It stops if validation fails.
  4. The server opens a PR with the GitHub API, and puts the validation output in the PR body.
  5. A GitHub Actions workflow runs `scripts/validate.sh` and `bun run typecheck` on the PR. Make it a required check in branch protection.
  6. The owner merges. The factory then picks up the change (see Gaps).
- Keep one validator. The app and CI both call `scripts/validate.sh`. Do not write a second schema check.
- Token: a fine-grained GitHub token limited to this repo, with contents and pull-requests write access. Keep it in `deploy/.env`, which is gitignored (per the project AGENTS.md).
- Collisions: if the factory or another edit changes the same file, the PR shows a conflict. One owner makes this rare.

### Gaps
- Does the factory reload its definition after a merge, or does it need a restart? Check `docs/running.md` before designing the merge step.
- Not checked: rjsf JSON Schema draft support. Test it by reading the `$schema` line in `apps/backend/schemas/*.json`.
- Not checked: licences and features of monaco-yaml, CodeMirror, JSON Forms, uniforms, and TinaCMS. Octokit licence also not checked.
- Decap's validation depth was not checked. It is probably widget-level, not JSON Schema (inference).

## Key question 3: How secrets should be edited, and which open-source secret managers have a usable UI

### Takeaway
Keep secret values out of the dashboard and out of git. Show names and status only. Keep `deploy/.env` for now. If you want a UI for values, self-host Infisical with its MIT core and a local admin login. Use OpenBao only if you need its Vault-compatible API, because it is heavier.

### Cited Findings
- Infisical: the core is MIT. The `ee` directory is proprietary and needs a licence ([repo](https://github.com/Infisical/infisical), search snippet). Self-hosted SAML and OIDC, and SCIM, are paid ([pricing](https://infisical.com/pricing.md), search snippet). Third-party sources conflict on whether Google and GitHub SSO are free on self-host.
- OpenBao: MPL-2.0. The repo includes the web UI in a `ui` subtree ([repo](https://github.com/openbao/openbao), verified).
- HashiCorp Vault: moved from MPL-2.0 to BUSL 1.1 in August 2023 ([OpenLogic](https://www.openlogic.com/blog/hashicorp-vault-alternatives-openbao-vs-vault), search snippet). Not free software, so excluded.
- SOPS: MPL-2.0. The README calls it "an editor of encrypted files" and does not describe a GUI ([repo](https://github.com/getsops/sops), verified).
- Current store: `deploy/.env` holds secrets and is gitignored (project AGENTS.md).
- Local observation: `deploy/docker-compose.yml` has a key named `secrets` at line 178 ([file](../../deploy/docker-compose.yml)). I did not read it, so I do not know if it is the Compose secrets feature.

### Inferences
- SOPS keeps values encrypted in git. That may not match your rule "never in git". Use it only if encrypted-in-git is acceptable.
- A write-only field in the dashboard that edits `deploy/.env` gives the app write access to every secret. Not recommended for v1.
- A usable Secrets screen for v1: a list of secret names, which service uses each one, and when it last changed. Never show values.
- If a UI for values is needed later, Infisical (self-hosted, local admin login, no SSO) is the lightest option with a UI. OpenBao is the choice if you need a Vault-compatible API.

### Gaps
- Docker secrets behaviour in this stack was not checked.
- The OpenBao UI licence was confirmed only at repo level, not file level.
- Infisical's SSO conflict is unresolved. It does not matter for one local user.
- Infisical and OpenBao operating cost (unlock, backups, upgrades) was not checked.
