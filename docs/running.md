# Running the factory

The factory turns a GitHub issue on a target repo into a verified pull request. A run starts when an
issue that carries the routing label is assigned to a login in the automation's `assignees`.
It runs on one host under Docker Compose. One deployment runs the factory of every registered repository.

## Core and definitions

The core (`apps/backend/`, `scripts/`) is the same for every organization.
A factory definition holds everything that belongs to one factory and everything plugged into it, in the `v1alpha2`
layout: `factory.yaml` (with its `blueprint`), `workers/`, `stages/`, `automations/`, `runners/`, `skills/` and `policies/`
(see `docs/layout.md`).
The definitions are the only input that names an organization, repo, person, model or runner image;
`scripts/check-core.sh` fails CI if the core does. Secrets come from `deploy/.env`.

Each factory's definition is the `.prumod-factory/` folder on its target repository's default branch. It runs once the owner registers the repository (see "Registering a repository"). The image holds no definition.

| Repository | Routing label |
|---|---|
| prumod/factory (this repo's `.prumod-factory/`) | `factory:Factory` |
| prumod/factory-test | `factory:Prumod` |
| prumod/cairn | `factory:Cairn` |

The `factory` process runs one engine per definition. Each engine polls its own repo and drives its own
runs; the engines share the database, the GitHub App, OpenSandbox, the Slack webhook and the dashboard.
Every run records the `name` of its factory (`factory.yaml`), so each definition needs a unique `name`,
and the App's installation must include every target repo.

To add a factory, add a `.prumod-factory/` folder to its repository and register the repository. Do not change the core.

- A definition change needs no rebuild: the registry poller picks up each push to the default branch.
- `scripts/validate.sh DIR` checks the definition in `DIR`, for example `scripts/validate.sh .prumod-factory`.

## What runs

| Service | Role |
|---|---|
| `init` | One-shot. Generates internal secrets (database password, sandbox API key, dashboard session secret) into the `secrets` volume. Runs before every start; existing secrets are kept. |
| `postgres` | Database `factory` (runs, states, steps, effects). |
| `opensandbox` | OpenSandbox server. Starts one fresh sandbox per step from the image of the Stage's Runner (`.prumod-factory/runners/*.yaml`: `dockerImage`, the target repo's toolchain), as `sandbox_user` (uid 1000), with deny-by-default egress: the core hosts in the definition's `policies/egress.yaml` plus the runner's `egress` list, enforced by name and by IP (`deploy/opensandbox.toml`: `mode = "dns+nft"`). The factory mounts its agent tools read-only at `/opt/factory-tools` (see below). |
| `factory` | The orchestrator: one engine per definition polls issues, interprets the blueprint, starts each step, runs Claude Code in sandboxes, pushes branches, opens the PR, writes run records. It also serves the dashboard. |

## Flow

The definition's `blueprint` is the flow; the engine follows the routes each stage's Worker chooses (see [layout.md](layout.md#how-the-core-runs-a-blueprint)). A typical blueprint, and the core's own phases after it:

```
RECEIVED → triage → plan → [AWAIT_PLAN_APPROVAL] → implement → verify → [GRADE] → OPEN_PR
              ↓                                        ↑  fail     ↓
          NEEDS_INFO                                    └──────────┘ (max_fix_attempts)
                                                                   → ESCALATED
```

- The stage IDs (`triage`, `plan`, `implement`, `verify`, or dot paths such as `work.verify`) come from the blueprint; `GRADE` and `OPEN_PR` are the core's phases and belong to no blueprint.
- A triage stage (the FOREMAN Worker) posts the restated deliverable on the issue before any coding, or asks a question (NEEDS_INFO) when the issue is unclear. The run resumes on the next comment from an Owner or Member (not from the factory or a bot).
- A Worker in any stage can ask a Question with options or for free text. The run waits in `AWAIT_ANSWER` with no sandbox running (a snapshot keeps the sandbox's files and the Worker's session), and its Run Thread shows the Question with a button per option and a reply box. The answer resumes the asking stage, whose Worker continues where it stopped. Set its limit with `timeouts_minutes.AWAIT_ANSWER`; the run escalates when it runs out.
- Each stage runs the Worker its blueprint entry, its `stages/<id>.md` or its `worker.md` names, with that stage's skills (repo-wide, the Worker's own and the ones the stage references). `GRADE` runs the definition's one GRADER Worker.
- Plans with a risk listed in `plan_approval.required_for_risk` (empty by default) wait for a `/factory approve` comment.
- Stake scheduling is tuned in the optional `scheduler` block of `factory.yaml` (snake_case keys such as `learning_steps_minutes` and `max_gap_days`; see `apps/backend/schemas/factory.schema.json`). A setting left out takes Anki's default.
- Each Worker runs on `workerDefaults.model`, or on `model` in its `worker.md` front matter. The IMPLEMENT and REVIEW Workers must run on different models; `scripts/validate.sh` enforces it. `effort` (`low` to `max`) works the same way and becomes Claude Code's `--effort`; without it, Claude Code uses its default. The reviewer gets the diff, the factory's own test run (`test_command`) and deterministic tamper findings; a red test run or any tamper finding fails the verdict.
- GRADE runs after VERIFY passes, only when the run has an unaided stake attachment. The factory first runs each command check in the grader's sandbox at the head commit; a non-zero exit is Again, whatever the grader answers. The grader grades each attachment Again, Hard, Good or Easy. The PR body lists each lapse (a grade of Again); a lapse does not block the PR. A failed GRADE step retries like any step, and an escalated or rejected run keeps no grades.
- After opening the PR, the factory waits for the GitHub Actions workflow runs on its head commit (`wait_for_ci_checks`, default true); CI from other services is not seen.
- TRIAGE writes the deliverable's `verification` as a command (`{"run": "..."}`) when one can show the result, otherwise as a criterion. With a command, an implement stage with `goal_rounds: true` is a goal loop: after each Claude Code session the factory runs the command in the sandbox and, while it fails, continues the session (`claude -p --continue`) with its output, up to `max_goal_rounds` sessions within the stage timeout. The verify stage runs the command again; a non-zero exit fails the verdict. A criterion is judged by the reviewer.
- A failing verdict or red CI goes back to the implement stage up to `max_fix_attempts` times, then the run is ESCALATED: a comment on the issue and a Slack notice. A red CI fix attempt gets each failed job's log, the last 200 lines and redacted, in its `feedback.json` (`checks[].log`); the core fetches it, because the coder's sandbox holds no GitHub token.
- The PR body holds the `run_id`, the plan, the verifier verdict and links to the evidence branch. The work branch is `factory/issue-<n>-<slug>-<run id>`, the run's own Workspace, so a second run for the issue starts on a branch of its own from the base branch; the evidence branch is the same name plus `-evidence`. To make new runs start on the branch of the run they follow instead, set `runs.new.workspace: current-checkout` in `factory.yaml` (default `new-worktree`); the dashboard's **New run on this branch** does it for one run. The PR body says `Closes #<n>`, and the factory comments the PR link on the issue.
- Closing the issue rejects its run, except in OPEN_PR: once the PR is open, the PR decides.
- When TRIAGE rejects an issue as out of scope, the factory comments the reason and leaves the issue open. To retry a REJECTED or ESCALATED run, fix the issue, then unassign and reassign the factory: the new assignment starts a new run. An issue that only stays assigned does not start another run.

## Set up

Prerequisites: Docker Engine with Compose 2.17 or later, `gh`, `jq`, Bun (`bun install` once).

### Quick path

`scripts/setup.sh` does the host steps below and checks each one. Run `scripts/setup.sh doctor` at any point: it prints what is done, what is not, and the next action.

1. Create the GitHub App: `scripts/setup.sh github-app create --public-url https://<dashboard hostname>` (see "Create the GitHub App from the setup page" below). Or create it by hand (next section) and generate its private key on the App's settings page (Private keys).
2. Install the App on the target repo only, then `scripts/setup.sh github-app --key deploy/github-app/private-key.pem` (after `github-app create`) or `scripts/setup.sh github-app --key ~/Downloads/<key>.pem --move` (an App made by hand). It finds the App and installation from the key, writes `deploy/github-app/`, sets `FACTORY_GITHUB_APP_DIR` and checks that the App can mint a token, reaches the target repo and has every permission it needs. Finding the installation lists the organization's installations with `gh`, so it needs an organization owner; otherwise pass `--app-id N --installation-id N` (the installation ID ends the URL `.../settings/installations/<id>`).
3. `claude setup-token`, then `scripts/setup.sh env` (it asks for the token without echoing it; or `--claude-token-file PATH`) writes `deploy/.env`.
4. `scripts/setup.sh prepare` pulls the container images. With `FACTORY_DEFINITIONS_DIR` set to a checkout of a factory folder, for example `FACTORY_DEFINITIONS_DIR=$PWD/.prumod-factory scripts/setup.sh prepare`, it also creates that factory's routing labels.
5. `scripts/setup.sh doctor`, then start the stack (step 3 of the manual path below).

The manual path follows.

### Create the GitHub App from the setup page

`scripts/setup.sh github-app create` creates the App through GitHub's
[App manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest),
so you fill in no forms:

1. Run `scripts/setup.sh github-app create --public-url https://factory.example.com` with the dashboard's
   public address (or set `FACTORY_PUBLIC_URL` in `deploy/.env` first). `--name NAME` sets the App's name
   (default: the definition's `name`; GitHub lets you change it before you create the App).
2. Open the `http://127.0.0.1:<port>/` address it prints, in a browser on the same machine, and click
   **Create GitHub App**. The page posts a manifest to GitHub: the permissions below, the callback URL
   `<public URL>/auth/callback`, no webhook, installable only on the owner's account. The App is created
   on the target repo's owner (the organization's settings when the owner is an organization).
3. On GitHub, check the name and click **Create GitHub App**. GitHub sends the browser back to the local page.
   The command exchanges GitHub's code for the App's settings, writes `app-id`, `private-key.pem`,
   `client-id` and `client-secret` into the App settings directory (`FACTORY_GITHUB_APP_DIR` in `deploy/.env` when set,
   otherwise `deploy/github-app/`; directory mode 700, files mode 600), sets `FACTORY_GITHUB_APP_DIR` in
   `deploy/.env`, and exits. It prints no secret.
4. Follow the page's **install the App** link, install it on the target repo only, then run the command it
   prints: `scripts/setup.sh github-app --key <dir>/private-key.pem`. It records `installation-id`.

The local server listens on `127.0.0.1` only, accepts only GitHub's redirect that carries the random `state`
it sent, answers only requests addressed to `127.0.0.1`, and stops after one App is created or one failed
exchange. It refuses to replace an existing App's files; `--force` replaces them (and removes the old
`installation-id`).

### GitHub App (create once)

The factory acts on GitHub as a GitHub App, not as a user. The `factory` service mints a
short-lived installation token (valid one hour, renewed automatically) for every API call and git push.

Create the App in the owner's settings. For `prumod`: Organization settings → Developer settings → GitHub Apps → New GitHub App.

1. Repository permissions: Contents: Read and write (git fetch and push); Issues: Read and write (intake, comments, labels); Pull requests: Read and write (open and update the PR); Actions: Read-only (the CI wait reads workflow runs). GitHub adds Metadata: Read-only itself.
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

#### The `installation-id` file and Code host connections

The factory takes its GitHub token from a stored Code host connection ([ADR 0001](adr/0001-registry-lives-in-the-database.md)). `app-id` and `private-key.pem` are required. `installation-id` is optional.

- **First start with the file:** when the database holds no connection, the factory stores the file's installation as the first connection. It asks GitHub for the account name with the App's credentials. If that lookup fails, the connection is stored with no name and the start continues.
- **Later starts:** the factory uses the stored connection and does not read the file again. Changing or removing the file has no effect. After you move to another App or installation, update `installation_id` in the `code_host_connections` table and restart.
- **Start without the file and with no connection:** the factory starts and imports nothing, but every GitHub call fails with `no GitHub connection` until a connection exists.
`scripts/setup.sh doctor` still reports a missing `installation-id`. The owner can now connect a GitHub account from the dashboard instead ("Connecting a GitHub account" below), so a deployment without the file is complete once an account is connected.

1. Create `deploy/.env` (it is gitignored; never commit it):

   ```sh
   CLAUDE_CODE_OAUTH_TOKEN=...                      # from `claude setup-token` (subscription). Never an API key.
   FACTORY_GITHUB_APP_DIR=/abs/path/to/deploy/github-app  # the GitHub App's three files (see "GitHub App (create once)")
   FACTORY_SLACK_WEBHOOK_URL=...                    # optional; Slack incoming webhook
   ```

   Optional: `FACTORY_CLAUDE_GATEWAY_URL` and `FACTORY_CLAUDE_GATEWAY_TOKEN` (the base URL and the key of an Anthropic-compatible proxy such as CLIProxyAPI). When both are set, Claude Code in an agent sandbox sends its requests to that URL with that key, and the sandbox gets no `CLAUDE_CODE_OAUTH_TOKEN`; with only one set, the subscription token is used. The URL must be reachable from a sandbox, and its host must be in the definition's `policies/egress.yaml`. The dashboard chat still runs on `CLAUDE_CODE_OAUTH_TOKEN`. Add `FACTORY_CLAUDE_GATEWAY_TOKEN` to the definition's `policies/redaction.yaml` `env_values`.
   Optional: `FACTORY_DATA_DIR` (host directory for run data, default `deploy/data`),
   `FACTORY_SUBNET` (compose network, default `10.213.47.0/24`; change it if it overlaps a network on the host).
   Optional: `FACTORY_REATTACH=0` turns re-attach off: an Orchestrator restart then interrupts every running step (see [Stop, restart, reset](#stop-restart-reset)).
   The target repos, routing labels and assignees come only from the definitions, never from the environment.

2. Create each factory's routing label on its target repo once:
   `gh label create factory:Factory -R prumod/factory --description "Factory picks this up"`,
   `gh label create factory:Prumod -R prumod/factory-test --description "Factory picks this up"` and
   `gh label create factory:Cairn -R prumod/cairn --description "Factory picks this up"`.
   A new factory needs its label created the same way: Alchemy no longer manages labels.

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
   Pull the runner images once beforehand: `docker pull oven/bun:1.4.4-debian`.
   OpenSandbox pulls its `execd` and `egress` images on the first sandbox; pull them once beforehand so the first step does not time out:
   `docker pull opensandbox/execd:release-1.2.0 && docker pull opensandbox/egress:release-1.2.0`.

### Dashboard (optional)

The `factory` service also serves a web dashboard (`apps/browser`, built into the image) on its
own listener (port 8081 in the container), published on the host at `127.0.0.1:8780` (`FACTORY_DASHBOARD_PORT`).
That port serves only the dashboard: the health check stays on port 8080, which is reachable only on the
compose network, so a tunnel to the dashboard's port exposes nothing else.
The dashboard lists every factory: the sidebar has one group per definition, and the Runs list shows each run's factory.
Sign-in uses the factory's GitHub App (its user authorization)
and lets in exactly one GitHub login. Until every setting below is present the dashboard stays off and the
`factory` log says which settings are missing; the rest of the factory runs as before.

`scripts/setup.sh doctor` lists each dashboard setting that is missing and its next step. An App made by
`scripts/setup.sh github-app create` already has the callback URL, `client-id` and `client-secret`: skip
steps 1 and 2.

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

#### Connecting a GitHub account

The owner connects a GitHub account from the same dialog, so no host edit is needed to give the factory access to more repositories. With no connection, the dialog offers **Connect GitHub**; with one or more, it lists their repositories and offers **Connect another GitHub account** (factories can live under several accounts or organizations).

1. **Connect GitHub** sends the owner to the App's install page on GitHub. The factory keeps a draft (who started the connect, and when it expires after 15 minutes) in its database and sends only the draft's opaque id as `state`: no login, name or other value is in the URL.
2. On GitHub the owner chooses the account and which repositories the App may see: all of them, or a selection.
3. GitHub sends the owner to the App's Setup URL (`<dashboard address>/auth/github-app/setup`). The factory finds the draft, then signs the owner in with GitHub again (a silent redirect when the owner has already authorized the App) and asks GitHub which installations that user can access (`GET /user/installations`). Only if the installation named in the return is among them does it store the connection. The draft is deleted either way, so a return cannot be replayed. A forged `installation_id` for an installation the signed-in user cannot access is refused and stores nothing.
4. The dashboard opens with the dialog reopened. It then lists exactly the repositories the owner allowed, across every connected account.

If the App is **already installed** on a GitHub account (for example, on an account set up before connecting from the dashboard, or when GitHub redirects the install page straight to an existing installation's settings page and drops `state`), choose **Sync from GitHub** in the dialog. It signs the owner in with GitHub (silent when already authorized), reads `GET /user/installations`, and stores every installation of the App the owner can access, then reopens the dialog with their repositories.

An expired or unknown draft, an installation GitHub does not list for the owner, no existing installation on sync, and a GitHub outage while checking each show a clear message in the reopened dialog; nothing is stored. A GitHub outage while listing shows the error in the dialog without breaking the sidebar.

**The owner's one-time setup of the App on GitHub** (the factory cannot do this for them). On the App's settings page:

1. Under "Post installation", set the **Setup URL** to the dashboard's setup callback, `https://factory.example.com/auth/github-app/setup` (the dashboard's public address followed by `/auth/github-app/setup`). Do not tick "Redirect on update".
2. Under "Identifying and authorizing users", **turn off "Request user authorization (OAuth) during installation"**. While it is on, GitHub ignores the Setup URL and sends the owner to the Callback URL instead.
3. Under "Permissions", confirm **Metadata: Read-only** (GitHub adds it itself). Listing an installation's repositories and finding its account name need no more.
4. Under "Advanced", if you want to connect **more than one** GitHub account or organization, make the App public ("Any account"). An App set to "Only on this account" can only be installed on its own account.
5. `scripts/setup.sh github-app create` sets neither the Setup URL nor the OAuth option and creates the App as "Only on this account": do steps 1, 2 and (if connecting several accounts) 4 on an App made that way too.

**Live check against the real App** (manual, once per change to the connect flow, after a staging deploy: the E2E suite covers the flow against a fake and cannot show what GitHub really answers). On staging, with the App's settings from above on the staging App:

- [ ] **The setup-URL redirect with `state`.** Start from **Connect GitHub** on an account that does not have the App installed yet. The browser reaches `https://github.com/apps/<slug>/installations/new?state=<id>` with `state` as the only query parameter (check the address bar, and that the `<slug>` is the App's). After choosing an account, GitHub redirects to `<staging address>/auth/github-app/setup` with `installation_id`, `setup_action=install` and the same `state`. If it goes to `/auth/callback` instead, "Request user authorization during installation" is still on.
- [ ] **Syncing an already-installed account.** Choose **Sync from GitHub** in the dialog. The hop through GitHub's authorize page is silent when already authorized, `GET /user/installations` finds the existing installation(s), and the dialog reopens with "GitHub is connected." and the allowed repositories.
- [ ] **The sign-in on return.** The hop through GitHub's authorize page is silent when the App is already authorized. The dialog reopens with "GitHub is connected." If GitHub shows an authorize page, accept it and check the dialog still reopens.
- [ ] **The user's installation list.** `GET /user/installations` with the user token lists the installation just made, including one on an organization the user owns or belongs to. A connect of an installation on an account the signed-in user cannot access is refused with "The GitHub account that signed in cannot connect this factory, so nothing was connected." (try the setup URL with another account's `installation_id` and a fresh `state`).
- [ ] **The account-name lookup.** The new row in `code_host_connections` has `account_name` set to the account's login (the App's own credentials, `GET /app/installations/{id}`); a user account, an organization and, if available, an enterprise each give a name. The dialog's listing error names this account.
- [ ] **The App's slug.** `GET /app` with the App's credentials returns the slug the install URL uses (the staging address bar above shows it).
- [ ] **The installation's repository list.** The picker lists exactly the repositories allowed on GitHub: allow all and check all appear; change the installation to two repositories on GitHub, reopen the dialog and check only those two appear. With two accounts connected, check both accounts' repositories appear.
- [ ] **Single use.** Press Back to the setup URL in the browser and reload it: the dashboard reopens the dialog with "expired or is unknown" and stores nothing.

Record the date, the staging commit and the result of each item in the pull request.

#### Registering a repository

The owner (the allowed login) registers a repository from the dashboard. In the sidebar, point at the "Factories" heading and click the **+** button at its right (it is always shown on touch screens and when it has keyboard focus). The dialog lists the repositories that the stored Code host connections let the factory see. It reads them from GitHub each time it opens. A repository that is already registered is greyed out and marked "registered". Choosing one registers it: the factory records the repository and its connection in the database, and writes nothing to the repository. If GitHub cannot list the repositories, the dialog shows the error and the rest of the dashboard keeps working.

The sidebar lists each registered repository with the state of its factory folder on its default branch. The folder is the one `FACTORY_DEFINITIONS_PATH` names (`deploy/docker-compose.yml` defaults it to `.prumod-factory`); without it the registry is off and its routes answer 404.
**The registry poller.** Every `FACTORY_DEFINITIONS_POLL_SECONDS`, and once right after each registration, the factory reads the registrations, oldest first, and fetches and validates each default branch's folder with the same fetcher and checks as a registered repository. A valid folder starts that factory's engine inside the running process, with the token of the connection that holds the repository. No other factory stops or restarts, and no step in progress is interrupted. A repository that shows "no configuration" and then gains a valid folder starts at the next poll, with no click. The dashboard's factory list and the chat's settings follow the factories that run, with no page reload (the sidebar asks every 3 seconds).
**Renaming a repository.** A registration holds GitHub's id for the repository, so the poller follows a rename: the registration takes the new name, the factory keeps running, and a new repository that takes the old name is a different, unregistered repository. The factory also keeps working on its target repository after a rename, with no duplicate run for an issue that has one. It finds the target by the id it had when it first read it, and it uses GitHub's current name for it. Update `repositories` in `factory.yaml` and `filter.repos` in its automations to the new name; the factory logs a warning until you do. Runs stored before the factory kept repository ids are matched to their repository the first time the factory polls, by asking GitHub what repository their ref's name is; deploy the factory before renaming a repository that has such runs, because a name that another repository has already taken answers for that repository. While an older registration still has no id, registering answers 409 for a minute. A factory needs GitHub to find its target repository on every poll: while GitHub cannot answer, it starts no run and advances none. After a rename the factory forgets its last good definitions folder for the repository (it is stored under the repository's name), so a broken definitions commit then stops the factory instead of falling back. To point a factory at a different repository that now has the old name, delete the factory's row for that name from the `factory_targets` table by hand; the factory then reads the name again.

A registered repository's factory folder runs code in the factory process, because templates are compiled and run in-process. Whoever can push to the repository's default branch can run that code, so grant push access accordingly.

**Changes to a running factory.** While a registered factory runs, each poll checks its default branch for a new commit:

- **Same commit:** nothing happens. There is no download and no validation.
- **New commit that validates and loads:** the factory records it, keeps only that folder and the previous one of that repo, and exits with code 75. Docker restarts the container, which runs the new config. This is an Orchestrator restart: each step in progress is re-attached to its sandbox and finishes as the same try, as after a deploy (see [Stop, restart, reset](#stop-restart-reset)).
- **New commit that fails validation or fails to load:** the factory logs `commit <sha> rejected` with the reason, keeps running the old config and does not restart. It does not try that commit again until the factory next starts. Push a fix to apply a new commit.
- **GitHub error (network, rate limit, auth):** the factory logs a warning, keeps the old config and retries on the next poll.

The factory may start with nothing registered, and with no definition in the image: it then runs only the dashboard, with an empty "Factories" list and the **+** button, and the chat is off until the first factory starts. (Without the registry, an image with no definition still refuses to start.)

A new factory is refused, and its repository shows "invalid configuration" naming the clash, when its `name` equals a running factory's name, or when it sets `chat: true` while a running factory already does (and when the several factories would leave the chat's factory undecided). The factory already running keeps its name and chat role. Registration order decides: the image's definitions first, then registrations oldest first. A running registered factory keeps today's restart rule: a changed definition that validates restarts the process (exit code 75) on the new commit; a later broken push is rejected and the last good configuration keeps running; after a restart a broken latest commit starts the last good commit the factory recorded. Nothing stops a factory whose registration is deleted from the database until the process restarts.

| Sidebar | Meaning |
|---|---|
| checking | The factory has not looked at the repository yet (a registration made by hand in the database). |
| no configuration | The default branch has no `factory.yaml` in the factory folder. |
| invalid configuration | The folder fails validation (same checks as `scripts/validate.sh`), loads badly, or clashes with a running factory's name or `chat: true`. The first problem is shown under it. |
| running | The factory runs in the process. |
| unreachable | GitHub could not be asked (the repository is gone from the App's access, or GitHub failed). The reason is shown under it. Other factories are not affected. |

Registering needs a Code host connection: connect one from the dialog ("Connecting a GitHub account" above) or import the `installation-id` file ("The `installation-id` file and Code host connections"). Validating a folder compiles its templates inside the factory process, so register only repositories you trust. Another login cannot sign in, so every registry route answers 401 without the owner's session. A registered repository's templates run with the factory's secrets once its factory starts. Nothing removes a registration yet: delete its row from the `registrations` table by hand.

**Registering without the browser.** `register-repo` makes the same registration from the factory container: the same
checks as the dashboard's route, and the same row. It runs only where the container's `FACTORY_ENVIRONMENT` is `staging`: `deploy/staging.env` sets that, and production leaves it unset. On the staging stack, from the repo root:

```
docker compose -f deploy/docker-compose.yml --env-file deploy/.env --env-file deploy/staging.env exec factory bun dist/src/cli.js register-repo --repo prumod/factory-test
```

Expected: `registered prumod/factory-test` on stdout and exit code 0. The exit codes are: 4 when the registry refuses (the
message says whether no connection can see the repository, it is already registered, or a registration is still
pending an id), 1 when GitHub cannot list the repositories, and 2 when `FACTORY_ENVIRONMENT` is not `staging` or the arguments are wrong. The
command writes no file to the repository. The poller starts the factory at its next poll (`FACTORY_DEFINITIONS_POLL_SECONDS`).

The `init` service generates the session cookie's signing secret (`dashboard-session-secret` in the secrets
volume). Sessions last 7 days or until sign-out. To end every session at once, delete that file from the
secrets volume and restart: `init` makes a new one.

The session cookie is `Secure`, so browsers send it only over HTTPS (or to `localhost`). Put the dashboard
behind HTTPS (the Cloudflare Tunnel below) and use that address as `FACTORY_PUBLIC_URL`.

A script reads the dashboard API with a GitHub user token instead of the cookie. Send `Authorization: Bearer <token>`
(for example `gh auth token`) on a `GET`. The factory asks GitHub whose token it is and applies the same rule as
sign-in: the allowed login, or a member the owner approved, gets 200; anyone else gets 401. The token is not stored.
A token authorizes only `GET`: every operator action still needs the browser session.
Example, the labels that trigger a factory (`automations[].filter.labels`):
`curl -H "Authorization: Bearer $(gh auth token)" $FACTORY_PUBLIC_URL/api/dashboard/factories/<name>/automations`.

The dashboard's chat (`/api/dashboard/chat`, issue #48) runs Claude in the `factory` service through the
Claude Agent SDK. One chat serves every factory: it runs on `CLAUDE_CODE_OAUTH_TOKEN` and the
`workerDefaults.model` of the definition that sets `chat: true` in `factory.yaml` (or the only
definition when one is loaded), and the core's `chat-prompt` template (`apps/backend/src/core-templates.tsx`) writes its system prompt,
which names every factory. It has no Claude Code built-in tools:
it reads the runs of every factory through its own read tools, each run redacted through its own factory's
policy, and an action that changes a run runs only after the operator approves it in the chat; the approval
calls the operator action routes, which go to the engine of the run's factory, need the dashboard session
and refuse a request from another origin:
`POST /api/dashboard/runs/:id/answer` (body `{"answer": "…", "stateSeq": N}`, for a NEEDS_INFO run, or an AWAIT_ANSWER run's Question: a choice or free text),
`POST /api/dashboard/runs/:id/approve` (an AWAIT_PLAN_APPROVAL run) and
`POST /api/dashboard/runs/:id/retry` (an ESCALATED or REJECTED run; body `{"note": "…"}`, optional).
An answer to NEEDS_INFO or a note is also posted on the issue; the response's `recorded` says whether that post worked. An answer to a Question is not posted: the Run Thread is where it is asked and answered.
Without `CLAUDE_CODE_OAUTH_TOKEN` the chat stays off and the `factory` log says so. Its Claude Code keeps
session transcripts in its own `CLAUDE_CONFIG_DIR`, `$FACTORY_DATA_DIR/chat/claude`, so a paused approval
survives a restart. The chat's history and paused approvals are in Postgres. The factory turns CopilotKit's
telemetry off.

The chat has one conversation per browser: the dashboard keeps its id in the browser's local storage. Another
browser, a private window, or this browser after its site data is cleared starts an empty conversation; the
earlier one stays in Postgres, but the dashboard has no way to open it again. Tabs of one browser show the
same conversation: when one tab stores a message or decides an approval card, the others load the conversation
again, so a card decided in one tab shows decided in the others. A draft in the composer stays. A tab waits to
load while its own reply runs, while a card's Approve request is on its way, and while a card holds an edited
answer or note; it loads once that ends. Pressing Approve or Reject in a tab that is behind changes nothing yet:
the tab loads first, keeps the edit, and the card asks the operator to check it and decide again. One reply runs
at a time: a message sent from another tab meanwhile fails with "Thread already running"; send it again once the
reply ends.

Sending a message cancels the cards still waiting, so Send is off while a decision is on its way in any tab and
while the tab is behind. Send also stays off when the chat is reopened during a decision, until the card has the
factory's response. An Approve request that hangs keeps Send off in every tab until the request ends or the tab
that sent it closes. A tab that an edit keeps behind offers **Load latest**, which keeps the edit and the
draft. While one tab's Approve is on its way, the other tabs lock that card; a tab that closes gives the card
back. A card left and reopened during its request shows it deciding and then shows the factory's response. The
backend keeps an action's stored result: an old copy from another tab cannot replace it, and the factory's `done`
replaces a stored Reject or cancel. Browsers offer the lock (Web Locks) only on a secure origin: on plain http to
another host the chat works, but tabs do not lock each other's cards or wait for each other's decisions.

A full page load or a closed tab during Approve still loses the response. The card can then show waiting although
the factory acted, and Reject would record "Nothing changed" even though the action ran. Check before deciding.
After an answer or a plan approval, the card shows the run's new state, and a second Approve is refused. A retry
leaves its run in its old state: look for a newer run of the issue on the Runs page, or press Approve, which the
factory refuses if a newer run exists. If a tab sends or rejects in the moment before it hears of another tab's
decision, the model can be told the action did not happen, while the stored card shows what the factory did.

The factory redacts the output of the chat's read tools at the source, and what it stores in Postgres (the chat history, the operator's answers and notes).
It does not redact those session transcripts: they hold the operator's chat messages as typed. This is accepted
for a single-operator dashboard on the factory host. Do not paste secrets into the chat.

#### Check the chat with the real model

`bun run e2e:live` runs the chat on the real model, with GitHub faked, seeded runs and a throwaway Postgres. It
needs a subscription token, spends its usage (six conversations), and is not part of `bun run e2e` or CI:

```sh
CLAUDE_CODE_OAUTH_TOKEN="$(cat <file holding the token>)" bun run e2e:live
```

It checks the answers about runs, the card each action reaches, Reject, the read tools after a decision resumes
the session, and a backend restart with one card decided and one waiting
(`apps/browser/e2e-live/chat-live.spec.ts`). The backend's log is `apps/browser/test-results/live-server.log`;
its `chat session init` lines name each session's tools and MCP server status. To debug the spec without a token, run it on the scripted agent:
`LIVE_CHAT_SCRIPTED=1 apps/backend/test/with-postgres.sh bun run --cwd apps/browser e2e:live`.

### Expose the dashboard: Cloudflare Tunnel and Access

**Declarative alternative (Alchemy v2).** `deploy/cloudflare/alchemy.run.ts` manages, for production
(`127.0.0.1:8780`) and, if set, staging (`127.0.0.1:8782`): one tunnel of its own (`factory-dashboard`, remotely
managed ingress), the proxied DNS records, the `factory operator` Access policy, one Access application that
covers every dashboard hostname. It does not manage the routing labels: create them as in "Setup" and "Staging".
It replaces steps 2 to 6 below. Its state lives in a Cloudflare Worker
(`factory-state`, Alchemy's `Cloudflare.state()`); all of it fits the Cloudflare free plan.

Sign in once with all OAuth scopes (the default scopes cannot manage tunnels, Access or DNS). In a terminal
(Alchemy refuses interactive prompts under an agent): `cd deploy/cloudflare && bun install &&
bunx alchemy profile edit --reconfigure Cloudflare`, choose **All Scopes**, approve the printed URL. Then:

```sh
cd deploy/cloudflare
export FACTORY_OPERATOR_EMAIL=you@example.com FACTORY_HOSTNAME=factory.example.com \
  FACTORY_STAGING_HOSTNAME=factory-staging.example.com  # staging optional; the zone is example.com
export GITHUB_TOKEN="$(gh auth token)"      # `repo` scope: until the retained labels leave the state (#263)
bunx alchemy plan   --stage prod --adopt    # review
bunx alchemy deploy --stage prod --adopt    # --adopt takes over an existing policy, Access app or DNS record
```

`--adopt` makes a hand-made setup (steps 2 to 6) the stack's own instead of failing on it. DNS is the switch that
moves traffic, and a record the stack stops declaring is deleted, so the stack always declares each
hostname's record. To migrate hostnames that are on another tunnel, hold their records back with
`FACTORY_DNS_HOLD`, then release one id at a time after the new tunnel's connector runs:

1. Deploy with `FACTORY_DNS_HOLD=Prod,Staging` (creates the tunnel, adopts Access).
2. Run the connector as a second service next to any existing one: put the tunnel's token (Cloudflare dashboard →
   Zero Trust → Networks → Connectors, or `GET /accounts/<id>/cfd_tunnel/<id>/token`) in `/etc/cloudflared/factory-token`
   (mode 0600), and run `cloudflared --no-autoupdate tunnel run --token-file /etc/cloudflared/factory-token` as a
   systemd unit (copy `/etc/systemd/system/cloudflared.service`).
3. Deploy with `FACTORY_DNS_HOLD=Prod`, open the staging dashboard, then deploy with no hold and open production.
   Never hold a record the stack already manages: it would be deleted. `Prod` and `Staging` are the ids in `environments` of `alchemy.run.ts`.
4. If the hostnames were on another tunnel (for example one shared with ssh), delete their ingress rules there.
   Rollback before that step: point the DNS record back at the old tunnel.

**Continuous delivery.** The `deploy-cloudflare` workflow runs the stack from GitHub Actions (manual: Actions →
deploy-cloudflare → Run workflow, on `main`). Run it with `mode: plan` first, read the output, then run it again
with `mode: deploy`; it then checks that every hostname still redirects to Cloudflare Access. It does not deploy
the factory application: `deploy` and `deploy-staging` do that on the host. It needs the GitHub environment
`production` with the secrets `CLOUDFLARE_API_TOKEN` and `LABELS_TOKEN` and the variable
`FACTORY_OPERATOR_EMAIL`; the workflow's header lists the token scopes, and the account id and hostnames sit in the
workflow (change them there for another account). Do the first migration from a hand-made setup from a terminal (above), not from CI.

The manual steps below stay valid if you do not use Alchemy. Why the dashboard is not moved onto Workers: issue #103.

A [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)
carries one public hostname to the dashboard's port, `127.0.0.1:8780`, and to nothing else.
[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
in front lets only the operator's email through; the dashboard's GitHub sign-in then lets only
`FACTORY_DASHBOARD_LOGIN` in. You need a Cloudflare account with a domain (zone) on it.
Below, `factory.example.com` is the dashboard's hostname, `you@example.com` the operator's email and
`<user>` your login on the host. Create Access (step 6) before the tunnel runs (step 7), so the hostname is
never reachable without it.

1. Install `cloudflared` (Debian or Ubuntu; [Cloudflare: create a locally-managed tunnel, step 1](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/create-local-tunnel/)):

   ```sh
   sudo mkdir -p --mode=0755 /usr/share/keyrings
   curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
   echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" \
     | sudo tee /etc/apt/sources.list.d/cloudflared.list
   sudo apt-get update && sudo apt-get install cloudflared
   ```

2. Log in: `cloudflared tunnel login`. It prints a URL; open it, sign in to Cloudflare and choose the domain.
   It saves a certificate in `~/.cloudflared/`.
3. Create the tunnel: `cloudflared tunnel create factory-dashboard`. Note the tunnel UUID and the credentials
   file (`~/.cloudflared/<UUID>.json`) it prints; `cloudflared tunnel list` shows them again.
4. Write `/home/<user>/.cloudflared/config.yml` with one ingress rule for the dashboard and the required
   catch-all rule last ([Cloudflare: configuration file](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/)):

   ```yaml
   tunnel: <UUID>
   credentials-file: /home/<user>/.cloudflared/<UUID>.json
   ingress:
     - hostname: factory.example.com
       service: http://127.0.0.1:8780
     - service: http_status:404
   ```

   Do not add other rules: port 8780 is the dashboard's own listener, and nothing else on the host belongs
   behind this hostname. Check the file:
   `cloudflared tunnel --config /home/<user>/.cloudflared/config.yml ingress validate`, then
   `cloudflared tunnel --config /home/<user>/.cloudflared/config.yml ingress rule https://factory.example.com`
   (it shows the rule that matches: `http://127.0.0.1:8780`).
5. Point the hostname at the tunnel: `cloudflared tunnel route dns factory-dashboard factory.example.com`.
6. In the [Cloudflare dashboard](https://dash.cloudflare.com/), protect the hostname with Access:
   1. If your Zero Trust organization has no identity provider for you yet: Zero Trust → Integrations →
      Identity providers → add **One-time PIN** ([Cloudflare: One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/)).
   2. Create the policy: Zero Trust → Access controls → Policies → **Add a policy**
      ([Cloudflare: manage policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/policy-management/)).
      **Policy name** `factory operator`, **Action** Allow, one **Include** rule with the selector **Emails**
      and the value `you@example.com`, and no other rule
      ([Cloudflare: Access policies, selectors](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/#selectors)).
      Select **Save**. Access denies everyone that no Allow policy matches.
   3. Create the application: Zero Trust → Access controls → Applications → **Create new application** →
      **Self-hosted and private** ([Cloudflare: self-hosted application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)).
   4. Select **Add public hostname**, choose `example.com` in the **Domain** dropdown and enter `factory` as
      the subdomain, with no path, so the whole hostname `factory.example.com` is covered.
   5. Under **Access policies**, add the `factory operator` policy.
   6. Select the identity provider you use (for example One-time PIN), set **Session Duration**, and select **Create**.
7. Run the tunnel as a service ([Cloudflare: run as a Linux service](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/as-a-service/linux/)):

   ```sh
   sudo cloudflared --config /home/<user>/.cloudflared/config.yml service install
   sudo systemctl start cloudflared
   systemctl status cloudflared
   ```

   After a change to `config.yml`: `sudo systemctl restart cloudflared`.
8. Match the factory to the hostname:
   - In `deploy/.env`: `FACTORY_PUBLIC_URL=https://factory.example.com`, then
     `docker compose -f deploy/docker-compose.yml up -d --build --wait`.
   - The App's callback URL must be `https://factory.example.com/auth/callback`. `scripts/setup.sh github-app create --public-url https://factory.example.com`
     sets it; otherwise set it on the App's settings page, under "Identifying and authorizing users".
9. Check the exposure:
   - A visitor without Access: in a private browser window, open `https://factory.example.com/`. Cloudflare's
     Access login page appears; signing in with an email other than `you@example.com` is refused. From a shell,
     `curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' https://factory.example.com/` prints `302` and
     a `cloudflareaccess.com` login address, never `200`. It prints `401` instead when
     [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
     is on for the application; either answer means Access stopped the request.
   - The health check is not behind the tunnel. The tunnel's only origin is the dashboard's listener, which does
     not serve it: `curl -sS http://127.0.0.1:8780/healthz` prints `{"error":"not found"}`. The health check's port
     is not published on the host: `curl -sS --max-time 5 http://127.0.0.1:8080/healthz` fails to connect, and
     `docker compose -f deploy/docker-compose.yml port factory 8080` prints no address.
   - Through the tunnel: signed in through Access as `you@example.com`, open
     `https://factory.example.com/healthz`. It shows `{"error":"not found"}` (the dashboard's answer), never the health check's. Then sign in with GitHub as
     `FACTORY_DASHBOARD_LOGIN`: the dashboard opens.

## Use

- Start a run: open an issue on a factory's target repo, add its routing label (`factory:Prumod` on
  prumod/factory-test, `factory:Cairn` on prumod/cairn), then assign the issue to a login in that
  definition's `automations/issue-assigned/automation.md` `assignees`. Assigning before labelling
  does not start a run; remove and re-add the assignee after labelling.
- Handle different labels differently: add one `automations/<name>/automation.md` per label, each with its own
  `labels` filter and its own instruction for the foreman. An issue goes to the first automation (by name) it
  matches, and that automation's name is stored on the run.
- Answer a question: reply on the issue (Owner or Member).
- Approve a high-risk plan: comment `/factory approve` (Owner or Member).
- Inspect a run: `scripts/run-record.sh --issue prumod/factory-test#12` prints its record as JSON (`apps/backend/schemas/run-record.schema.json`). Transcripts and evidence are under `deploy/data/runs/<run_id>/`. Stored transcripts are redacted (the definition's `policies/redaction.yaml`).
- Try the sandbox: `scripts/sandbox-exec.sh -- id -u` (the first factory's runner), or `scripts/sandbox-exec.sh --factory cairn -- id -u`.
- Logs: `docker compose -f deploy/docker-compose.yml logs -f factory`.

## Deploying the v1alpha2 cutover (paired `prumod/cairn` change)

The core accepts only `schemaVersion: v1alpha2` definitions. A v1alpha1 definition fails validation and its factory does not start. prumod/factory-test's and this repo's `.prumod-factory/` are already migrated. The `prumod/cairn` definition is not migrated by this change: make the paired change there first, then deploy the core.

Do this in `prumod/cairn`'s `.prumod-factory/`, in one pull request:

1. In `factory.yaml`, set `schemaVersion: v1alpha2`. Rename `agentDefaults` to `workerDefaults` (same keys: `model`, `runner`, optional `provider` and `effort`). Add a `blueprint` with an `entry` stage ID and `stages`. Copy the four stages of this repo's `.prumod-factory/factory.yaml` (`triage`, `plan`, `implement`, `verify`) as the starting point; each stage names a `worker`, its `skills` and its `routes`. The `plan` stage names `worker: planner`, and a v1alpha1 definition has no planner worker: copy this repo's `.prumod-factory/workers/planner/worker.md` to `workers/planner/worker.md` in cairn's `.prumod-factory/`. A worker's name is its folder name: the copied file must sit in a folder named `planner`, because the `plan` stage's `worker: planner` looks it up by that name, and a stage that names a worker the definition does not have fails validation. In `timeouts_minutes`, rename the keys `TRIAGE`, `PLAN`, `IMPLEMENT` and `VERIFY` to the lowercase stage IDs `triage`, `plan`, `implement` and `verify`, and leave the other keys as they are: the core looks up each stage's limit by its lowercase ID, and an uppercase key is ignored, so the stage gets the 60-minute default. If cairn defines any `gate` stages, put their wait timeouts under `gate_timeouts_minutes` (keyed by gate stage ID), not under `timeouts_minutes` (validation rejects gate IDs under `timeouts_minutes` and step IDs under `gate_timeouts_minutes`). Any other key is rejected: remove `scorers`, `benchmarks`, `hooks`, `mcp`.
2. Rename each `agents/<name>/agent.md` to `workers/<name>/worker.md`. Replace `agentType` with `workerRole` (`FOREMAN`, `TRIAGE`, `SPEC`, `IMPLEMENT`, `REVIEW`, `GRADER` or `CUSTOM`). The tree under each agent directory (for example `skills/`) moves with it.
3. Move each step's instructions that were in `prompts/*.tsx` to `stages/<stage id>.md`, as Markdown. Keep the instructions only; the core now adds the Worker prompt, the run context and the routes.
4. Delete `messages/` and `prompts/`. Validation rejects both: the core owns those templates (`apps/backend/src/core-templates.tsx`). Text the old templates carried that cairn still needs goes into a stage's instructions or a Worker's prompt.
5. Delete any `tsconfig.definition.json` or other `.tsx` tooling left for the templates.
6. Run `scripts/validate.sh <path to cairn's .prumod-factory>` from this repo. It must print 0 problems.

Deploy order: merge the cairn pull request, then deploy this core. Then run `docker compose -f deploy/docker-compose.yml logs -f factory` and open the dashboard's Workers page for cairn to confirm it lists the migrated Workers. A v1alpha1 cairn definition under the new core fails validation, so land the two changes together.

Runs in flight: their stored states (`TRIAGE`, `PLAN`, `IMPLEMENT`, `VERIFY`) are not migrated, and blueprint stage IDs are lowercase. Finish or Cancel open cairn runs before the deploy, then Restart them after it. This is unverified against a live cairn deployment.

## Staging

Staging is a second factory on the same host, with production's secrets but its own
containers (`factory-staging`), image (`factory:staging`), network, ports (dashboard `127.0.0.1:8782`), data
(`deploy/data-staging/`) and agent tools volume. [`deploy/staging.env`](../deploy/staging.env) sets them.
Its database is its own, so it runs only the repositories registered on the staging dashboard, from their default branches.
Both factories watch the same target repos; staging takes only issues whose label ends in `@staging`
(`FACTORY_ENVIRONMENT=staging` turns each automation label `L` into `L@staging`), so it never picks up
production's issues and production never picks up its issues.

1. Once, create the staging labels:
   `gh label create 'factory:Factory@staging' -R prumod/factory --description "Staging factory picks this up"`,
   `gh label create 'factory:Prumod@staging' -R prumod/factory-test --description "Staging factory picks this up"` and
   `gh label create 'factory:Cairn@staging' -R prumod/cairn --description "Staging factory picks this up"`.
2. Deploy a branch: check it out, then, from the repo root,
   `docker compose -f deploy/docker-compose.yml --env-file deploy/.env --env-file deploy/staging.env up -d --build --wait`.
   Production keeps running; `docker compose -f deploy/docker-compose.yml ps` (no staging env file) still lists only production.
   In CI, `.github/workflows/deploy-staging.yml` deploys PR commits (and manual `workflow_dispatch` refs) from `/home/tiago/Desktop/repos/factory-staging` to `factory-staging.prumod.eu` (`127.0.0.1:8782`).
3. Start a run: label an issue `factory:Prumod@staging` (or `factory:Cairn@staging`), then assign it as in "Use".
4. Expose the dashboard as in "Expose the dashboard", with the staging hostname (`factory-staging.prumod.eu`), `127.0.0.1:8782` as the
   tunnel's service, and a Cloudflare Access application for that hostname. Add
   `<staging URL>/auth/callback` to the GitHub App's callback URLs (an App has up to 10).
5. Stop: the step 2 command with `down` instead of `up -d --build --wait`.

## Stop, restart, reset

- Stop: `docker compose -f deploy/docker-compose.yml down`. Runs go on at the next start. Comments, pushes and the PR are not duplicated.
- Orchestrator restart (a deploy, a crash, an OOM kill, the exit after a definition change), with re-attach on (see Deploys): the agent of a running step goes on in its sandbox. At startup the new Orchestrator re-attaches each running step whose own sandbox is still there: it waits for the agent, or collects the result the agent left while the Orchestrator was down, and the step finishes as the same step and try. The step's Summary on the dashboard shows one "Orchestrator restart at <time>; re-attached" line per re-attach. A step is interrupted instead, and retried without counting as a fix attempt, when its sandbox is gone (a Docker host or daemon restart), when its run moved on (a Stop, Cancel, Rewind or Rerun wins), when it runs on `agy`, in GRADE or OPEN_PR, when the Orchestrator died between starting its agent and recording the agent's command id, or when 3 Orchestrator restarts have already re-attached it. The log has one line per step with the reason. A re-attached step whose agent command the sandbox's server no longer knows fails and is retried in a clean sandbox. Every other sandbox of the factory is removed. The step timeout counts wall time since the Stage was entered, less any outage longer than 120 s.
- Deploys: a deploy recreates the Orchestrator without waiting for running steps; they are re-attached. To go back to interrupting them, set `FACTORY_REATTACH=0` in `deploy/.env` and recreate the `factory` service; the setting applies from the next start. The Orchestrator gets 60 s to stop (`stop_grace_period: 60s` on the `factory` service), only so that a push in progress can finish: on SIGTERM or SIGINT it stops its loops, waits, up to 25 s, until no push holds a lock and no pushed step is still recording its end, closes the database pool and exits. It does not wait for running agents, and there is no drain step. After 60 s Docker sends SIGKILL; the re-attach is the same. Upgrading from a version that ran the agent as turn files: a step that version started and that still runs has no recorded agent command, so the new Orchestrator launches a second agent beside it. On a deployment with `FACTORY_REATTACH=1`, wait for running steps to end (or accept an interrupt) before this upgrade.
- Reset all state: `docker compose -f deploy/docker-compose.yml down -v` and remove `deploy/data/`.
- Continuous delivery: `.github/workflows/deploy.yml` builds and pushes the image on the deploy runner (`[self-hosted, Linux, X64, factory-deploy]`; see [CI runner host](#ci-runner-host)) to `ghcr.io` after `validate` succeeds on `main` (or on `workflow_dispatch`), then the deploy runner pulls the image, updates `/home/tiago/Desktop/repos/factory` to the validated commit, runs `docker compose -f deploy/docker-compose.yml up -d --no-build --wait --remove-orphans`, and checks the dashboard listener on `127.0.0.1:8780` (`factory.prumod.eu`). `.github/workflows/deploy-staging.yml` builds and pushes pull requests (or a chosen ref via `workflow_dispatch`) on the deploy runner to `ghcr.io`, then the deploy runner pulls the image, updates `/home/tiago/Desktop/repos/factory-staging`, runs `docker compose -f deploy/docker-compose.yml --env-file deploy/.env --env-file deploy/staging.env up -d --no-build --wait --remove-orphans`, and checks `127.0.0.1:8782` (`factory-staging.prumod.eu`).
- Safety net: `.github/workflows/deploy-reconcile.yml` runs every 5 minutes on the deploy runner. It dispatches `deploy` when the tip of `main` passed `validate` at least 2 minutes ago, no `deploy` run is queued or running, no `deploy` run for that commit has finished since (a run is named `deploy <sha>`; a failed deploy is not retried by itself, and a rolled-back commit is not deployed again), and the running `factory-factory-1` container is not built from that commit (it reads the image label `org.opencontainers.image.revision`, which `deploy` sets; the host checkout cannot say, because a `git pull` there moves it without a deploy). It exists because GitHub once sent no `workflow_run` event for a successful `validate` run (`b6fecf3`, 2026-12-02). When you want to deploy such a commit anyway, dispatch `deploy` by hand. Check the safety net with Actions → deploy-reconcile → Run workflow.

## CI runner host

CI (`validate`) and the deploys run on self-hosted GitHub Actions runners on the same machine as the factory. `validate` runs on the label `factory-host`; `deploy`, `deploy-staging` and `deploy-cloudflare` run on `factory-deploy`, so a deploy never waits behind tests. Each runner is a systemd service (`actions.runner.*`) in its own directory under `~/.local/share/`.

| Runner | Label | Directory | `.env` | State |
| --- | --- | --- | --- | --- |
| `dell-precision-5810-factory` | `factory-host` | `actions-runner` | `TMPDIR=/mnt/ci-tmp-1` | enabled |
| `dell-precision-5810-factory-2` | `factory-host` | `actions-runner-2` | `TMPDIR=/mnt/ci-tmp-2`, `E2E_PORT=4273` | enabled |
| `dell-precision-5810-factory-3` | `factory-deploy` | `actions-runner-3` | `TMPDIR=/mnt/nvme/ci-tmp-3` | enabled |
| `dell-precision-5810-factory-4` | `factory-host` | `actions-runner-4` | `TMPDIR=/mnt/ci-tmp-4`, `E2E_PORT=4373` | enabled |
| `dell-precision-5810-factory-5` | `factory-host` | `actions-runner-5` | `TMPDIR=/mnt/ci-tmp-5`, `E2E_PORT=4473` | enabled |

- A runner's `.env` reaches the job processes (the Worker), not the Listener. Restart the service after you edit it.
- Each `factory-host` runner's `TMPDIR` is its own 2 GiB tmpfs (`/mnt/ci-tmp-N`, in `/etc/fstab`; runner 3 keeps a directory on the NVMe). Not the NVMe disk: the fake sandboxes in the tests copy a snapshot per sandbox, about 330 MiB written per test file, and the NVMe sustains about 75 MB/s. With four jobs at once, `afterAll(removeTmpDirs)` (`apps/backend/test/remove-tmp-dirs.ts`) waited behind the writes past its 10 s hook limit, while the CPU was idle. On tmpfs the same load passed with the hook at 1 s. One `typescript` job peaks at about 560 MiB of `TMPDIR`, an `e2e` job at about 70 MiB. Not `/tmp` either: it is one 16 GB tmpfs shared by everything, and a full run filled it (`ENOSPC`).
- Make test temp directories with `tmp()` or `tmpPath()` (`apps/backend/test/fakes.ts`, `helpers.ts`): each test file removes what it made. The e2e servers keep their temp files under `SERVER_TMP` (`apps/browser/e2e/world.ts`), which the suite removes with its data directories; Node's compile cache and Playwright's transform cache live in `node_modules/.cache`, not in `TMPDIR`.
- Each job is capped to 12 vitest workers and 6 Playwright workers (`VITEST_MAX_WORKERS`, `E2E_WORKERS` in `.github/workflows/validate.yml`), the fastest of four settings tried with two pushes at once and four runners: 4/2, 8/4, 12/6 and 16/8 (two rounds each, `typescript` / `e2e` run step, median): 164 s / 422 s, 135 s / 251 s, 110 s / 208 s, 176 s / 262 s; only 8/4 failed a job. Uncapped, with `TMPDIR` already on tmpfs, `typescript` and `e2e` jobs ran 400-490 s instead of 140-200 s and tests that wait on a server or a database timed out at 30 s: `stakes*` and `engine-db` in vitest, the specs that start their own backend in Playwright.
- Under `CI`, vitest gives each test 30 s, not 5 s (`apps/backend/vitest.config.ts`), and Playwright gives each `expect` 15 s, not 5 s (`apps/browser/playwright.config.ts`), because the runners share the host with each other and with the factory.
- The host has Chromium's system libraries installed once (`sudo bunx --cwd apps/browser playwright install-deps chromium`). The `e2e` job installs only the browser: two jobs installing the libraries at once collide on the apt lock.
- One push to a pull request runs two `factory-host` jobs at once (`typescript` and `e2e`), so four `factory-host` runners let two pushes start without waiting.
- Each `factory-host` runner after the first has its own `E2E_PORT`, 100 above the last, so its e2e servers stay off the other runners' ports (`apps/browser/e2e/world.ts`). A test server that needs its URL before it listens binds port 0 first (`listenFirst` in `apps/backend/test/helpers.ts`), or retries on a new port when it loses one (`apps/browser/e2e/deployment.ts`); see #238.
- Every runner also has the labels `self-hosted, Linux, X64`. Give a runner only one of `factory-host` and `factory-deploy`: a runner with both lets tests hold up a deploy.
- To stop a runner: `sudo systemctl disable --now` with the name of its `actions.runner.*` service. With the deploy runner stopped, deploys wait in the queue until it is back.
- `validate` cancels the older run of the same pull request when you push again. A pull request that is a draft does not build a staging image.

## Security

- The GitHub App's key stays in the `factory` service. Sandboxes return their work as a git bundle; the factory checks it, refuses changes to `protected_paths`, and pushes only to `factory/` branches.
- Claude receives `CLAUDE_CODE_OAUTH_TOKEN` (or, with a gateway set, `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`) only in the environment of the one command that runs it. `ANTHROPIC_API_KEY` is unset; the factory refuses to start if it is set.
- Sandboxes run as uid 1000 and reach only the core hosts in their definition's `policies/egress.yaml` and their runner's `egress` hosts. Each sandbox is destroyed after its step.
- The dashboard is reached only through the Cloudflare Tunnel to `127.0.0.1:8780`, behind Cloudflare Access that allows one email. The health check (port 8080) is never published.
- The dashboard changes runs only through the operator actions (answer, approve, retry: `POST /api/dashboard/runs/:id/…`), which the chat calls after the operator approves them; each goes to the engine of the run's factory. Every dashboard page and API request needs a session: a cookie signed with a deployment secret, `HttpOnly`, `Secure` and `SameSite`, issued only to `FACTORY_DASHBOARD_LOGIN`. Sign-in checks the OAuth `state`, returns only to paths on the dashboard, and keeps no GitHub user token (the connect flow uses it once, to ask GitHub which installations the user can access, and drops it). The App's client secret and the session secret never reach the browser or the logs.
- Docker publishes each sandbox's ports (its command API among them) only on the Docker host gateway address, never on the host's other interfaces (`deploy/opensandbox-start.sh`). Other containers on the host can still reach that address.
