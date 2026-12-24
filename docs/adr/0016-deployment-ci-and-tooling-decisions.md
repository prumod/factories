---
status: accepted
---

# Deployment, CI and tooling decisions

These decisions about deployment, the image, CI workflows and repository scripts were recorded as code comments and moved here when comments were banned ([code comments](../reference/code-comments.md)). Each section names the file the decisions were written in. A decision stands until a later ADR supersedes it; when code under a section changes one, update or remove its line here in the same change.

## `.github/actionlint.yaml`

- actionlint is configured with the repository's self-hosted runner labels (factory-host) because it rejects any runner label it does not know; add new self-hosted labels here when docs/running.md adds runners.

## `.github/dependabot.yml`

- Dependabot opens weekly grouped update pull requests and waits until a release is 14 days old (cooldown) before proposing it, to avoid freshly published compromised releases; security updates are not delayed.
- Dependabot does not cover gitleaks, actionlint and zizmor: scripts/secret-scan.sh and scripts/lint-workflows.sh pin those tools by version and SHA-256, so their updates are manual.

## `.github/workflows/codeql.yml`

- The codeql workflow scans TypeScript and workflow files only when the repository is public, because code scanning on a private repository needs a paid plan. CodeQL default setup must stay disabled in repository settings: it cannot run alongside this advanced workflow.

## `.github/workflows/deploy-cloudflare.yml`

- deploy-cloudflare applies only the dashboard's Cloudflare edge (deploy/cloudflare/alchemy.run.ts); the factory application itself is deployed on the host by deploy and deploy-staging.
- deploy-cloudflare is manual-only (workflow_dispatch) on purpose: it changes who can reach the dashboard and which tunnel a hostname uses, so an operator runs plan, reads it, then runs deploy.
- deploy-cloudflare needs the GitHub environment production with secret CLOUDFLARE_API_TOKEN (scoped to the account and zone: edit on Tunnel, Access apps and policies, DNS, Workers scripts, Secrets Store) and variable FACTORY_OPERATOR_EMAIL, the single email Access admits, kept out of git.
- The Cloudflare account id and the dashboard hostnames are not secret, so the deploy workflows keep them inline in env rather than in secrets or variables.
- After a Cloudflare deploy, the workflow verifies every dashboard hostname still answers with a redirect to the Cloudflare Access login rather than an error or open page, failing the job if any hostname is no longer behind Access.

## `.github/workflows/deploy-reconcile.yml`

- deploy-reconcile is a safety net for deploy: GitHub once sent no workflow_run event for a successful validate on main, leaving production behind main. Every 5 minutes it dispatches deploy when main is validated but not running.
- deploy-reconcile dispatches deploy only if main's tip passed validate at least GRACE_SECONDS ago (giving deploy's own trigger time), no deploy is queued or running, and no deploy finished for that commit since validate passed.
- deploy-reconcile never retries a commit whose deploy already finished, whatever its conclusion: a failed deploy stays rolled back and a commit an operator rolled back is not redeployed.
- Which commit production runs is read from the running container's org.opencontainers.image.revision label set by deploy, not from the host's git checkout, because a git pull on the host moves the checkout without deploying. A container lacking the label counts as not running the tip.
- deploy-reconcile may dispatch deploy redundantly without harm: deploy shares the deploy-factory concurrency group and redeploying the same commit changes nothing.
- deploy-reconcile's token has only contents: read (to read main) and actions: write (to dispatch deploy); grant nothing else.

## `.github/workflows/deploy-staging.yml`

- deploy-staging skips draft pull requests because there is one staging stack and a stack of drafts would each replace the last deploy; marking a draft ready deploys it.
- deploy-staging never deploys fork pull requests: the job runs on the self-hosted factory host, so a fork's code must never reach it.
- deploy-staging skips Dependabot pull requests: their token cannot push the image to ghcr.io, and each would occupy the factory-deploy runner that production deploys wait for.
- Images are built with build-arg FACTORY_REVISION set to the deployed commit so the factory process knows its revision: a run waiting for its incident's fix resumes once the running commit contains that fix.

## `.github/workflows/deploy.yml`

- The deploy run name carries the commit it deploys because a workflow_run run records main's tip as head_sha, which can be later than the validated commit; deploy-reconcile matches deploys by this run name.
- deploy triggers on workflow_run after validate on main, and both jobs require the validated run to have succeeded and come from this repository, so fork code never reaches the host; zizmor's dangerous-triggers finding is ignored for this guarded use.
- deploy checks the validated run's head repository, not just the branch name, because a fork branch can also be named main.
- Which commit production runs is read from the running container's org.opencontainers.image.revision label set by deploy, not from the host's git checkout, because a git pull on the host moves the checkout without deploying. A container lacking the label counts as not running the tip.
- Images are built with build-arg FACTORY_REVISION set to the deployed commit so the factory process knows its revision: a run waiting for its incident's fix resumes once the running commit contains that fix.
- A production deploy that fails to start or fails its health check rolls back to the previous image and checkout, then fails the job; deploy-reconcile does not retry failed deploys so the rollback holds.
- Deploy rollback does not undo database migrations run by the new image, so every migration must leave the schema usable by the previous image (backward-compatible migrations).

## `.github/workflows/projections.yml`

- The projections workflow projects each pull request and push to main with .github/projections/ definitions: uploads extractions for projections compare --ci, comments PNG snapshots on pull requests, commits main's snapshots to .github/projections/snapshots, and attests the artifact.
- Projections runs as its own workflow, separate from validate, because it needs write permissions the code-testing jobs must not get; it uses a GitHub-hosted runner for the Chrome its snapshots need, and no projection runs repository code, so no trust is granted.
- The projections job's write permissions each serve one feature: contents for snapshot commits and branches, pull-requests for the summary comment, id-token and attestations for artifact attestation.
- The projections checkout does not persist credentials so extractors never see the write-scoped token.
- The projections workflow installs Node and the repository dependencies because the TypeScript public API projection reads the repository's own installed TypeScript.

## `.github/workflows/secret-scan.yml`

- The secret-scan workflow is the merge gate against added secrets; it runs only on GitHub-hosted runners so fork pull requests are safe. The same scan runs locally before each commit and push via lefthook.
- CI secret scanning scans only the commit range a change adds, so already-audited history cannot fail the gate; scripts/secret-scan.sh pins and checksum-verifies the gitleaks release.

## `.github/workflows/validate.yml`

- validate jobs check out and test code but push nothing, so the workflow token is read-only (contents: read).
- validate cancels a pull request's superseded runs on a newer push but never cancels a run for a push to main, so every main commit gets a validate result (which triggers deploy).
- Four factory-host runners share one 36-thread host with the factory, so validate caps each job at 12 vitest workers and 6 Playwright workers (measured fastest); uncapped, each tool sizes itself to the whole host and tests time out.
- Self-hosted runner jobs run only for pushes and this repository's own pull requests, never fork pull requests, so a fork's code never executes on the factory host.
- CI installs only the Playwright Chromium shell, not system dependencies: the runner host already has the libraries, and two jobs installing them concurrently collide on the apt lock.

## `.github/workflows/workflow-lint.yml`

- workflow-lint runs actionlint and zizmor (scripts/lint-workflows.sh) on GitHub-hosted runners so it is safe for fork pull requests.
- workflow-lint passes GH_TOKEN because zizmor's online audits read the GitHub API.

## `deploy/cloudflare/alchemy.run.ts`

- The dashboard's Cloudflare edge is declared in one Alchemy stack: a tunnel routes each public hostname only to its factory's dashboard port, a proxied CNAME points at the tunnel, and Access admits only the operator email; Postgres, OpenSandbox and the engine stay on the host.
- Optional stack settings treat an empty string as absent because an unset GitHub Actions variable arrives as an empty string.
- The Cloudflare zone defaults to the production hostname's last two labels; CLOUDFLARE_ZONE overrides it for hostnames under multi-label suffixes such as example.co.uk.
- The operator Access policy and application were created by hand before this stack existed, so the stack declares them with adopt to take them over instead of creating duplicates.
- One Cloudflare Access application covers every dashboard hostname and is declared before the tunnel and DNS so a hostname is never reachable without Access; allowedIdps is omitted to keep the Zero Trust organization's login methods.
- The factory gets its own Cloudflare tunnel, never touching the shared tunnel that carries ssh, rdp and other hosts; it has one ingress rule per dashboard port and its connector runs as a second cloudflared service.
- DNS records are what move traffic to a tunnel and Alchemy deletes records it stops declaring, so every dashboard record is always declared; migrating a hostname from another tunnel uses FACTORY_DNS_HOLD temporarily, then releases one id at a time, with --adopt for existing records.
- The stack only outputs the tunnel token; the operator installs the connector on the host manually with sudo cloudflared service install <token>.

## `deploy/docker-compose.yml`

- deploy/docker-compose.yml runs the whole factory on one host: OpenSandbox, Postgres and the orchestrator, which runs one engine per factory definition; settings come from the environment or deploy/.env.
- The factory image contains only the generic core; factory definitions come from the registered repositories via FACTORY_DEFINITIONS_PATH, never from the image.
- The one-shot init service generates internal secrets into the secrets volume, fixes volume ownership and copies the agent tools bundle, and must stay idempotent because it runs on every compose up.
- The factory service gets a 60 s stop grace before SIGKILL; the orchestrator uses at most 25 s to let an in-progress push finish and does not wait for running agents, which the next orchestrator re-attaches (ADR 0005).
- An optional Anthropic-compatible Claude gateway (FACTORY_CLAUDE_GATEWAY_URL and _TOKEN, both required) replaces CLAUDE_CODE_OAUTH_TOKEN for Claude Code in sandboxes; the sandbox egress policy must allow the gateway host.
- The agent tools bundle lives in a named volume (FACTORY_TOOLS_VOLUME) that every agent sandbox mounts read-only.
- FACTORY_ENVIRONMENT is unset in production; in other environments such as staging, automation labels gain an @<environment> suffix so environments sharing a repository do not pick up each other's work.
- FACTORY_REATTACH=0 is the kill switch for re-attach: an orchestrator restart then interrupts every running step and retries it instead of re-attaching to its sandbox.
- FACTORY_DEFINITIONS_PATH names the folder (default .prumod-factory) in each registered repository that holds its factory definition, read by the registry poller.
- With FACTORY_DEFINITIONS_BRANCH unset, every factory folder is read from its repository's default branch; when set, from that branch wherever a repository has it.
- The dashboard stays off unless FACTORY_PUBLIC_URL, the allowed login and the GitHub App's client-id and client-secret are all configured.
- VERIFY's code_review uses the agy CLI, whose OAuth token file is optional and mounted read-only from the host's ~/.gemini/antigravity-cli into the container at FACTORY_AGY_AUTH_FILE.
- The dashboard's own listener (container port 8081) is published only on the host's loopback, to sit behind a tunnel or proxy; /healthz on 8080 stays on the compose network and is never published.
- The GitHub App directory is mounted read-only with app-id, private-key.pem, an optional installation-id imported once as the first Code host connection, and client-id/client-secret for dashboard sign-in.
- The agent tools volume has a fixed name, without underscores, because OpenSandbox mounts it into sandboxes by name; another environment on the same host sets its own FACTORY_TOOLS_VOLUME.

## `deploy/init.sh`

- deploy/init.sh runs as root before every start of the compose project: it generates internal secrets only once into the secrets volume and prepares directories and the agent tools volume for non-root services, so it must stay idempotent.
- init.sh copies the agent tools bundle (docker/bundle-tools.sh) into the tools volume only when the image's .bundle-id differs; every sandbox mounts it read-only at /opt/factory-tools.

## `deploy/opensandbox-start.sh`

- OpenSandbox publishes sandbox ports, including execd's unauthenticated command API, only on the Docker host gateway; Docker needs an IPv4 literal there, so opensandbox-start.sh resolves host.docker.internal at start and fills the config's @HOST_GATEWAY_IPV4@ placeholder.

## `deploy/opensandbox.toml`

- Sandboxes run on Docker's default bridge network and the OpenSandbox server reaches them through ports published on the host gateway, so internal name resolution is turned off.
- OpenSandbox's Docker API timeout is raised to 600 s because a wait snapshots its sandbox with docker commit, and a checkout with dependencies is gigabytes; the default 180 s failed under load (run c45ea9).
- Sandbox ports are published only on the host gateway address, not OpenSandbox's default 0.0.0.0, which would expose each sandbox's unauthenticated command API to every network the host is on.
- The egress sidecar runs in dns+nft mode so only IPs its DNS proxy resolved for allowed hosts are reachable, blocking requests to raw IP addresses that dns mode alone would let through.

## `deploy/staging.env`

- Staging is a second factory on the production host, loaded with deploy/.env (shared secrets) then deploy/staging.env, whose values separate its containers, image, network, ports, data, tools volume and routing labels (<label>@staging).
- Staging reads each registered repository's factory folder from the factory-staging branch where it exists, else the default branch; merging that branch into the default branch is what promotes a definition to production, which leaves the setting unset.

## `deploy/with-secret-env.sh`

- Generated secrets are passed to services through with-secret-env.sh, which exports them from the secrets volume at exec time, so they never appear in compose files or docker inspect output.

## `docker/bundle-tools.sh`

- The agent tools bundle (Claude Code, ocr, agy, Node, Playwright Chromium, screenshot helper, git, curl) is built independent of the runner image and mounted read-only at /opt/factory-tools in every sandbox, so it needs only glibc, sh and tar from the image.
- The tools bundle copies Open Code Review's native Go binary (from @alibaba-group/ocr-linux-*/bin/opencodereview), not the npm bin/ocr.js, because that wrapper is a Node script requiring ../scripts/platform and would not run standalone.
- The tools bundle copies the shared libraries of every bundled binary except glibc's own libraries, because every sandbox image provides glibc and mixing glibc versions breaks loading.
- When collecting bundle libraries, ldd's exit status is ignored because ldd exits 1 for any batch containing a non-dynamic file, which is expected among bundled files.
- The tools bundle copies NSS crypto modules explicitly because NSS loads them at runtime and ldd does not list them.
- Claude Code, ocr and agy must depend on nothing beyond glibc: they run without LD_LIBRARY_PATH so the agent's own commands never load the bundle's libraries; the build fails if one needs more.

## `docker/factory-screenshot.cjs`

- Screenshots are taken inside the sandbox by a bundled Playwright helper (factory-screenshot) because OpenSandbox offers no screenshot call.

## `packages/api/index.d.ts`

- packages/api types describe apps/backend/src/dashboard.ts responses as apps/browser reads them; every endpoint lives under /api/dashboard and answers 401 with ApiError without a session.
- Operator actions (answer, reply, retry) run through the engine and return the run as it is afterwards, the resumed run or the new run a retry started; refusals are ApiError with 404 no such run, 409 wrong state, 400 bad body.
- Run milestones are not stored: they are derived from the run's recorded states and PR every time its thread is read.
- A Run Thread's prompt (Gate, Worker Question or escalation reason) is derived from the run's records every time the thread is read, and all its text is redacted before it reaches the browser.
- A run has at most one Run Thread (0..1) within its factory; creating a thread for a run that has one returns the existing thread.
- A run's stake attachment stores the stake's rule and check as they were when the run took the stake, redacted, so later edits to the stake do not rewrite a run's history.
- The backend computes a try's tool calls for the timeline so drawing ticks never needs the whole transcript; positions are transcript line numbers because Claude Code's assistant lines carry no timestamps.
- A resumed step's transcript file holds one finish event per Claude Code session, so a transcript can contain several TranscriptFinish events.
- Try transcripts are written only when the try ends and stored already redacted; the dashboard's size limit applies to the stored file, and the endpoint returns the raw lines plus the events the backend parsed.
- An answer to a Worker's Question must carry the run's stateSeq as the operator saw it; if the run has moved since, the factory refuses the answer with 409 instead of applying it to a newer question.
- A new run's Workspace is either new-worktree (a fresh branch from the base branch) or current-checkout (the branch of the run it follows), set per factory by runs.new.workspace in factory.yaml.
- Rewind moves the run to STOPPED with the chosen reached step as its resume target, while Rerun starts that step at once; both accept stateSeq as an optimistic concurrency guard.
- Rewind and Rerun can optionally revert: when the run has a branch, the factory/ branch is reset and force-pushed to the step's baseline commit; this is off by default because it discards later commits.
- Factory-wide skills under skills/ apply to every Worker; a Worker's own skill under workers/<name>/skills replaces the factory skill of the same name for that Worker only.
- The Worker detail API sends only the names of the secrets that enter a Worker's sandbox, never their values.
- The definition's version is the factory_version that runs record: a hash of both the definition and the core code, so a run can be traced to the exact code and definition it ran with.
- Factory settings report only whether the notifier's webhook URL is configured, never the URL itself, since the webhook URL is a secret.
- Factory settings expose only the GitHub App id (null when the deployment has none), never its private key or client secret.

## `packages/api/run-states.d.ts`

- Each RunAction name is also the path segment of the operator endpoint POST /api/dashboard/runs/:id/<action>, so renaming an action changes the public dashboard route.

## `packages/api/run-states.js`

- GRADE and OPEN_PR are core phases that run after the blueprint's stages, one step each; they are uppercase so they can never match STAGE_NAME_PATTERN and a route cannot name them as a stage.
- AWAIT_ANSWER and AWAIT_GATE are human waits inside a Stage: the run's sandbox is snapshotted and released while waiting, and restored from the snapshot when the reply arrives, so waits hold no live sandbox.
- Terminal states include ESCALATED: runs in them are excluded from open runs, and reassigning the issue after a terminal run starts a new run instead of continuing the old one.
- Entering a Gate, Question or ESCALATED state opens the run's Run Thread so a person is notified; the engine also back-fills threads for runs already in these states without one.

## `scripts/check-core.sh`

- check-core fails CI when core code holds data belonging to one organization or person, or reads such data from the environment, keeping the core generic.
- Organization data may live only in a definition folder (.prumod-factory/: factory.yaml, workers, stages, automations, runners, skills, policies, stakes); deployment secrets are the only other input to the core.
- Besides the definition, deployment secrets are the only input the core may take organization-specific values from.
- check-core skips itself (it holds the forbidden patterns) and the apps' and packages' tests, which deliberately plant sample organization data to prove the core handles it.
- FACTORY_TARGET_REPO and FACTORY_TRIGGER_LABEL environment overrides were removed and are banned in code, because the target repository and trigger label must come from the definition.
- check-core derives forbidden literals from every value a definition sets that names an organization, person or image, so the banned list follows the definition rather than being hard-coded.
- The Dockerfile's FROM lines may name images because they are the factory's own build base (Node runtime, tools bundle), not organization data; agent steps never run in it but in the runner definition's dockerImage.
- The .prumod-factory default for FACTORY_DEFINITIONS_PATH lives only in deploy/docker-compose.yml, overridable by deploy/.env; the core code holds no default folder name.
- Core code may read only deployment secrets and deployment paths from FACTORY_* environment variables; any other FACTORY_* variable would be a way to bypass the definition.
- Allowed environment reads are secrets (GITHUB_TOKEN, SLACK_WEBHOOK_URL), deployment paths (HOME, DATA_DIR, DEFINITIONS_DIR, DATABASE_URL, SECRETS_DIR, TOOLS_VOLUME) and SUBNET, a host network setting.
- Dashboard deployment settings (PUBLIC_URL, DASHBOARD_LOGIN, GITHUB_WEB_URL, GITHUB_API_URL) are allowed env reads: DASHBOARD_LOGIN decides who may see the deployment, not what the factory does.
- FACTORY_ENVIRONMENT (e.g. staging) is an allowed env read because it only suffixes the definition's labels per deployment, not changing factory behaviour.
- FACTORY_AGY_AUTH_FILE is an allowed env read: a deployment path to the mounted agy OAuth token used by the code_review check.
- FACTORY_CLAUDE_GATEWAY_URL and _TOKEN are allowed env reads: the address and key of an Anthropic-compatible proxy agent sandboxes use instead of the subscription token, i.e. a deployment address and secret.
- Registry settings are allowed env reads: DEFINITIONS_PATH (folder per repository; setting it turns the registry on), DEFINITIONS_POLL_SECONDS (poll interval) and DEFINITIONS_BRANCH (rollout branch to read the folder from, else the default branch).
- FACTORY_REATTACH is an allowed env read: the kill switch for re-attach after an Orchestrator restart (0 turns it off) is an operator's choice for the whole deployment, not a factory's.
- FACTORY_REVISION is an allowed env read: the commit the image was built from, set as a deploy-workflow build argument, tells the engine whether an incident's fix is deployed before continuing fixed runs.
- deploy/docker-compose.yml is not scanned for env reads because its job is to pass the allowed secrets and paths into containers and interpolate its own deployment settings (FACTORY_SUBNET, ports).

## `scripts/oxlint/martinfowler/rules/mysterious-name.ts`

- When resolving what a name refers to, mysterious-name checks the scope definition kind before the definition node, because in the scope manager a parameter's definition node is its enclosing function and would be mistaken for a function declaration.
- mysterious-name checks pure function aliases in every scope, not only top level, because a local alias such as const executeMutation = refreshAuthentication hides behavior as much as a top-level one; generic-verb names are checked only at top level.

## `scripts/oxlint/martinfowler/shared.ts`

- The martinfowler code-smell lint rules skip test files by default (ignoreTests defaults to true) because tests follow different size and setup conventions; set ignoreTests: false to include them.

## `scripts/oxlint/rules/no-disabled-type-assertion-rules.ts`

- Inline disable comments for any type-assertion rule (the anti-slop, effecttsgo and typescript assertion rules) are banned by a dedicated lint rule, because a single inline disable lets an unchecked cast through.

## `scripts/oxlint/rules/no-module-mocking.ts`

- Test-framework module mocking (vi.mock and similar) is banned by lint in favor of real dependency seams that tests inject explicitly.

## `scripts/oxlint/rules/no-statements-between-expects.ts`

- A lint rule keeps a test's assertions contiguous: all setup runs before the first expect, so every assertion reads against the same state.

## `scripts/oxlint/shared/report-location.ts`

- Custom oxlint rules report a location cut to its first line, because oxlint prints every source line a diagnostic spans and a report on a whole function, loop or call would print its entire body.

## `scripts/pinned-tool.sh`

- pinned_tool wraps the download, checksum and extraction in one guarded block that removes its temp directory on any failure, because callers run with set -e and an unguarded failure would exit before cleanup.

## `scripts/sandbox-exec.sh`

- scripts/sandbox-exec.sh runs a command in a fresh OpenSandbox sandbox with the same agent image, user and egress policy as the chosen factory (default: first definition), returns its output and exit code, then destroys the sandbox, so debugging matches agents' environment.

## `scripts/setup.sh`

- setup.sh sets NODE_USE_ENV_PROXY=1 because Node's built-in fetch ignores HTTP(S)_PROXY unless asked, and the setup commands' GitHub calls must work behind a proxy.

## `scripts/validate.sh`

- validate.sh sends the core's rebuild output to stderr so stdout carries only the validator's own output, which callers read.
