# Running the factory

The factory turns a GitHub issue on the target repo into a verified pull request. A run starts when an
issue that carries the routing label is assigned to a login in the automation's `assignees`.
It runs on one host under Docker Compose. One deployment serves one organization.

## Core and definition

The core (`apps/backend/`, `scripts/`) is the same for every organization.
The factory definition, in `config/`, holds everything that belongs to one organization and everything plugged into the factory, in the Warp Factories
`v1alpha1` layout: `factory.yaml`, `agents/`, `automations/`, `runners/`, `skills/` and `policies/`,
plus our `messages/` and `prompts/` JSX templates (see `AGENTS.md`). This repo's definition is prumod's, for prumod/factory-test.
The definition is the only input that names an organization, repo, person, model or runner image;
`scripts/check-core.sh` fails CI if the core does. Secrets come from `deploy/.env`.

`FACTORY_DEFINITION_DIR` names the definition directory. The default is `config/`.
To run the factory for another organization, write a definition directory and set
`FACTORY_DEFINITION_DIR` to its absolute path in `deploy/.env` before you build. Do not change the core.

- `docker compose ... up --build` copies the definition into the image (`/app/definition`), so a definition change needs a rebuild.
- `scripts/validate.sh` checks `FACTORY_DEFINITION_DIR` by default, or the directory you pass it.

## What runs

| Service | Role |
|---|---|
| `init` | One-shot. Generates internal secrets (database, broker, SuperPlane keys, sandbox API key, step token) into the `secrets` volume. Runs before every start; existing secrets are kept. |
| `postgres` | Databases `superplane` (SuperPlane) and `factory` (runs, states, steps, effects). |
| `rabbitmq` | SuperPlane's message broker. |
| `superplane` | SuperPlane Community Edition v1.0.0. Holds the factory, its lines (one per step), one work order per run, comments, artifacts and the PR link. UI: http://localhost:8000. |
| `opensandbox` | OpenSandbox server. Starts one fresh sandbox per agent step from the image of the agent's runner (`config/runners/linux-small.yaml`: `dockerImage`, the target repo's toolchain), as `sandbox_user` (uid 1000), with deny-by-default egress: the core hosts in `config/policies/egress.yaml` plus the runner's `egress` list, enforced by name and by IP (`deploy/opensandbox.toml`: `mode = "dns+nft"`). The factory mounts its agent tools read-only at `/opt/factory-tools` (see below). |
| `factory` | The orchestrator: polls issues, owns the state machine, dispatches each step through SuperPlane, runs Claude Code in sandboxes, pushes branches, opens the PR, writes run records. |

## Flow

```
RECEIVED → TRIAGE → PLAN → [AWAIT_PLAN_APPROVAL] → IMPLEMENT → VERIFY → OPEN_PR
              ↓                                        ↑  fail     ↓
          NEEDS_INFO                                    └──────────┘ (max_fix_attempts)
                                                                   → ESCALATED
```

- TRIAGE runs the FOREMAN agent. It posts the restated deliverable on the issue before any coding, or asks a question (NEEDS_INFO) when the issue is unclear. The run resumes on the next comment that is not from the factory.
- PLAN runs the SPEC agent, or the FOREMAN when the definition has no SPEC agent. IMPLEMENT runs the IMPLEMENT agent, VERIFY the REVIEW agent (`agents/`). Each step also follows its repo-wide skill (`skills/triage`, `plan`, `implement`, `verify`).
- Plans with a risk listed in `plan_approval.required_for_risk` (empty by default) wait for a `/factory approve` comment.
- Each agent runs on `agentDefaults.model`, or on `model` in its front matter. The IMPLEMENT and REVIEW agents must run on different models; `scripts/validate.sh` enforces it. `effort` (`low` to `max`) works the same way and becomes Claude Code's `--effort`; without it, Claude Code uses its default. The reviewer gets the diff, the factory's own test run (`test_command`) and deterministic tamper findings; a red test run or any tamper finding fails the verdict.
- After opening the PR, the factory waits for the GitHub Actions workflow runs on its head commit (`wait_for_ci_checks`, default true); CI from other services is not seen.
- A failing verdict or red CI goes back to IMPLEMENT up to `max_fix_attempts` times, then the run is ESCALATED: a comment on the issue and a Slack notice.
- The PR body holds the `run_id`, the plan, the verifier verdict and links to the evidence branch. The work branch is `factory/issue-<n>-<slug>`, the evidence branch the same name plus `-evidence`. The PR body says `Closes #<n>`, and the factory comments the PR link on the issue.
- Closing the issue rejects its run, except in OPEN_PR: once the PR is open, the PR decides.
- When TRIAGE rejects an issue as out of scope, the factory comments the reason and leaves the issue open. To retry a REJECTED or ESCALATED run, fix the issue, then unassign and reassign the factory: the new assignment starts a new run. An issue that only stays assigned does not start another run.

## Set up

Prerequisites: Docker Engine with Compose 2.17 or later, `gh`, `jq`, Node 22 or later, Bun (`bun install` once).

### Quick path

`scripts/setup.sh` does the host steps below and checks each one. Run `scripts/setup.sh doctor` at any point: it prints what is done, what is not, and the next action.

1. Create the GitHub App and install it (next section), and generate its private key on the App's settings page (Private keys).
2. `scripts/setup.sh github-app --key ~/Downloads/<key>.pem --move` finds the App and installation from the key, writes `deploy/github-app/`, sets `FACTORY_GITHUB_APP_DIR` and checks that the App can mint a token, reaches the target repo and has every permission it needs.
3. `claude setup-token`, then `scripts/setup.sh env` (it asks for the token without echoing it; or `--claude-token-file PATH`) writes `deploy/.env`.
4. `scripts/setup.sh prepare` creates the routing labels and pulls the container images.
5. `scripts/setup.sh doctor`, then start the stack (step 3 of the manual path below).

The manual path follows.

### GitHub App (create once)

The factory acts on GitHub as a GitHub App, not as a user. The `factory` service mints a
short-lived installation token (valid one hour, renewed automatically) for every API call and git push.

Create the App in the owner's settings. For `prumod`: Organization settings → Developer settings → GitHub Apps → New GitHub App.

1. Repository permissions: Contents: Read and write; Issues: Read and write; Pull requests: Read and write; Actions: Read-only (the CI wait reads workflow runs); Checks: Read-only. GitHub adds Metadata: Read-only itself.
2. Uncheck "Webhook → Active". The factory polls GitHub; it receives no webhooks.
3. Under "Where can this GitHub App be installed?", choose "Only on this account".
4. Create the App. Its App ID is on the App's settings page: this goes into `app-id` (step 7).
5. Under "Private keys", generate a key. GitHub downloads a `.pem` file: this becomes `private-key.pem` (step 7).
6. Install the App on the owner's account and select only the target repo. The installation ID is the number at the end of the URL `.../settings/installations/<id>`: this goes into `installation-id` (step 7).
7. On the Dell, create the directory `deploy/github-app/` (gitignored) and put three files in it, with no trailing spaces:
   - `app-id`: the App ID, for example `123456`
   - `installation-id`: the installation ID, for example `78901234`
   - `private-key.pem`: the downloaded key, unchanged

   Then set `FACTORY_GITHUB_APP_DIR` in `deploy/.env` to the absolute path of that directory (see step 1 of Set up).

The App's permissions reach only the repos it is installed on. The key stays in the `factory` service, mounted read-only at `/run/factory-github-app`; no sandbox gets it.

1. Create `deploy/.env` (it is gitignored; never commit it):

   ```sh
   CLAUDE_CODE_OAUTH_TOKEN=...                      # from `claude setup-token` (subscription). Never an API key.
   FACTORY_GITHUB_APP_DIR=/abs/path/to/deploy/github-app  # the GitHub App's three files (see "GitHub App (create once)")
   FACTORY_SLACK_WEBHOOK_URL=...                    # optional; Slack incoming webhook
   ```

   Optional: `FACTORY_DEFINITION_DIR` (absolute path of the factory definition; default the repo's `config/`),
   `SUPERPLANE_PORT` (default 8000),
   `FACTORY_DATA_DIR` (host directory for run data, default `deploy/data`),
   `FACTORY_SUBNET` (compose network, default `10.213.47.0/24`; change it if it overlaps a network on the host).
   The target repo, routing label and assignees come only from the definition, never from the environment.

2. Create the routing label on the target repo once:
   `gh label create factory:Prumod -R prumod/factory-test --description "Factory picks this up"`.

3. Start everything and wait until all services are healthy:

   ```sh
   docker compose -f deploy/docker-compose.yml up -d --build --wait
   ```

   The first start builds `factory:local`. Its build also assembles the agent tools bundle
   (`docker/bundle-tools.sh`: Claude Code, Node, git, curl, Playwright with Chromium and the
   `factory-screenshot` helper, with the libraries they need). The `init` service copies the bundle into
   the `factory-agent-tools` volume, and every sandbox mounts it read-only at `/opt/factory-tools` and
   has `/opt/factory-tools/bin` on its `PATH`. So the runner image only needs the target repo's
   toolchain and glibc; the factory adds its tools to any such image.
   Pull the runner image once beforehand: `docker pull node:22-bookworm-slim`.
   OpenSandbox pulls its `execd` and `egress` images on the first sandbox; pull them once beforehand so the first step does not time out:
   `docker pull opensandbox/execd:release-1.2.0 && docker pull opensandbox/egress:release-1.2.0`.

### Dashboard (optional)

The `factory` service also serves a read-only web dashboard (`apps/browser`, built into the image) on its
own listener (port 8081 in the container), published on the host at `127.0.0.1:8780` (`FACTORY_DASHBOARD_PORT`).
That port serves only the dashboard: the step API that SuperPlane calls and the health check stay on port
8080, which is reachable only on the compose network, so a tunnel to the dashboard's port exposes nothing else.
Sign-in uses the factory's GitHub App (its user authorization)
and lets in exactly one GitHub login. Until every setting below is present the dashboard stays off and the
`factory` log says which settings are missing; the rest of the factory runs as before.

1. On the GitHub App's settings page:
   - Under "Identifying and authorizing users", set the Callback URL to the dashboard's public address followed
     by `/auth/callback`, for example `https://factory.example.com/auth/callback`.
   - Under "Client secrets", generate a client secret.
2. In the App's settings directory (`deploy/github-app/`), add two files, with no trailing spaces:
   - `client-id`: the App's Client ID (shown on the App's settings page, starts with `Iv`)
   - `client-secret`: the client secret from step 1
3. In `deploy/.env`, set:

   ```sh
   FACTORY_PUBLIC_URL=https://factory.example.com   # the dashboard's public address (origin only)
   FACTORY_DASHBOARD_LOGIN=octocat                  # the one GitHub login allowed to sign in
   ```

   Optional: `FACTORY_DASHBOARD_PORT` (host port on 127.0.0.1, default 8780), `FACTORY_GITHUB_WEB_URL` and
   `FACTORY_GITHUB_API_URL` (default `https://github.com` and `https://api.github.com`; set both for GitHub
   Enterprise Server).
4. Restart: `docker compose -f deploy/docker-compose.yml up -d --build --wait`.

The `init` service generates the session cookie's signing secret (`dashboard-session-secret` in the secrets
volume). Sessions last 7 days or until sign-out. To end every session at once, delete that file from the
secrets volume and restart: `init` makes a new one.

The session cookie is `Secure`, so browsers send it only over HTTPS (or to `localhost`). Put the dashboard
behind HTTPS (for example a Cloudflare Tunnel to `127.0.0.1:8780`) and use that address as `FACTORY_PUBLIC_URL`.

## Use

- Start a run: open an issue on the target repo, add the `factory:Prumod` label, then assign the issue
  to a login in `automations/issue-assigned/automation.md` `assignees`. Assigning before labelling
  does not start a run; remove and re-add the assignee after labelling.
- Handle different labels differently: add one `automations/<name>/automation.md` per label, each with its own
  `labels` filter and its own instruction for the foreman. An issue goes to the first automation (by name) it
  matches, and that automation's name is stored on the run.
- Answer a question: reply on the issue.
- Approve a high-risk plan: comment `/factory approve`.
- Inspect a run: `scripts/run-record.sh --issue prumod/factory-test#12` prints its record as JSON (`apps/backend/schemas/run-record.schema.json`). Transcripts and evidence are under `deploy/data/runs/<run_id>/`. Stored transcripts are redacted (`config/policies/redaction.yaml`).
- Try the sandbox: `scripts/sandbox-exec.sh -- id -u`.
- SuperPlane UI: http://localhost:8000. User `factory-owner@example.com`; password:
  `docker compose -f deploy/docker-compose.yml exec factory cat /run/factory-secrets/superplane-owner-password`.
- Logs: `docker compose -f deploy/docker-compose.yml logs -f factory`.

## Stop, restart, reset

- Stop: `docker compose -f deploy/docker-compose.yml down`. Runs resume on the next start: an interrupted step is retried without counting as a fix attempt, and its sandbox is removed. Comments, pushes and the PR are not duplicated.
- Reset all state: `docker compose -f deploy/docker-compose.yml down -v` and remove `deploy/data/`.

## Security

- The GitHub App's key stays in the `factory` service. Sandboxes return their work as a git bundle; the factory checks it, refuses changes to `protected_paths`, and pushes only to `factory/` branches.
- Claude receives `CLAUDE_CODE_OAUTH_TOKEN` only in the environment of the one command that runs it. `ANTHROPIC_API_KEY` is unset; the factory refuses to start if it is set.
- Sandboxes run as uid 1000 and reach only the core hosts in `config/policies/egress.yaml` and their runner's `egress` hosts. Each sandbox is destroyed after its step.
- The dashboard is read-only. Every dashboard page and API request needs a session: a cookie signed with a deployment secret, `HttpOnly`, `Secure` and `SameSite`, issued only to `FACTORY_DASHBOARD_LOGIN`. Sign-in checks the OAuth `state`, returns only to paths on the dashboard, and keeps no GitHub user token. The App's client secret and the session secret never reach the browser or the logs.
- Docker publishes each sandbox's ports (its command API among them) only on the Docker host gateway address, never on the host's other interfaces (`deploy/opensandbox-start.sh`). Other containers on the host can still reach that address.

## Verify

`docs/agents/verification/README.md` describes the acceptance check. Run one check with
`set -a; . deploy/.env; set +a; docs/agents/verification/scripts/acceptance.sh <check>`.
