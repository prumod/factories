# Verification

How an agent proves the factory works, with no human in the loop. The single entry point is `scripts/acceptance.sh`. It drives the real factory the way a user does: it files issues on the test repo, labels them and assigns them to the factory's login and observes the PRs, comments, run records and notifications that come back.

Each check maps to one acceptance criterion of [issue #1](https://github.com/prumod/factory/issues/1). See [features/README.md](features/README.md).

## Interfaces the factory must provide

The acceptance script relies only on these. Everything behind them is free to change.

| Interface | Contract |
|---|---|
| `deploy/docker-compose.yml` | `docker compose -f deploy/docker-compose.yml up -d --wait` starts every service with a healthcheck and exits 0 only when all are healthy. Reads its settings from the environment variables below (or `deploy/.env`). |
| `scripts/validate.sh [DIR]` | Schema-checks every factory file under `DIR` (default: every definition under `definitions/`; a `DIR` without `factory.yaml` means each subdirectory that holds one). Exit 0 = valid, non-zero = invalid with the reason on stderr. A GitHub Actions workflow runs it on every PR. |
| `scripts/run-record.sh --issue OWNER/REPO#N` | Prints the latest run record for that issue as JSON that validates against `apps/backend/schemas/run-record.schema.json`. Exit 3 when no run exists yet. A run record carries `factory`, the `name` of the definition that ran it. Its `transcripts` and `evidence` paths are readable from the host. |
| `scripts/sandbox-exec.sh -- CMD...` | Runs `CMD` in a fresh sandbox with the same image, user and egress policy as agent steps; prints its stdout/stderr and exits with its exit code. Destroys the sandbox afterwards. |

Environment variables the factory reads:

| Variable | Meaning |
|---|---|
| `FACTORY_TARGET_REPO` | Target repo, `OWNER/NAME`. Acceptance uses `prumod/factory-test`. |
| `FACTORY_TRIGGER_LABEL` | Acceptance only: the routing label it puts on issues. Default `factory:Prumod`. Must match the target definition's `definitions/<name>/automations/*/automation.md` `labels` filter. |
| `FACTORY_ASSIGNEE` | Acceptance only: the login it assigns issues to. Default: the gh login. Must be in the automation's `assignees` filter. |
| `FACTORY_GITHUB_APP_DIR` | Host directory with the GitHub App's `app-id`, `installation-id` and `private-key.pem`. The factory mints its own installation tokens from them. |
| `CLAUDE_CODE_OAUTH_TOKEN` | Subscription token from `claude setup-token`. Never an API key. |
| `FACTORY_SLACK_WEBHOOK_URL` | Incoming-webhook URL for the Slack notifier. Acceptance points it at a local capture server. |
| `FACTORY_PUBLIC_URL`, `FACTORY_DASHBOARD_LOGIN` | Optional. The dashboard's public address and the one GitHub login allowed to sign in ([running.md](../../running.md), "Dashboard"). Without them the dashboard is off; acceptance does not need it. |

## Launch

```sh
docker compose -f deploy/docker-compose.yml up -d --wait
```

Usable means every service reports `healthy`. Acceptance drives the default compose project (`factory`, prumod/factory-test). A second factory on the same host runs as its own project ([running.md](../../running.md), "More than one factory").

## Doctor

```sh
docs/agents/verification/scripts/acceptance.sh doctor
```

Read-only. Checks the tools (`docker`, `gh`, `jq`, `python3`, `curl`), the required environment variables, GitHub access to the target repo, the Docker socket, and that every compose service is healthy. Run it before the first drive and after any surprising result.

## Drive

```sh
docs/agents/verification/scripts/acceptance.sh            # every check, in order
docs/agents/verification/scripts/acceptance.sh compose validate   # named checks only
```

Checks: `doctor`, `compose`, `validate`, `happy`, `needs_info`, `intake_filter`, `escalate`, `tamper`, `resume`, `sandbox`, `redaction`, `runtime_config`. `redaction` reads the transcripts of the runs that `happy` and `escalate` produced, so run it after them.

Agent runs take time and subscription usage. Run single checks while iterating; run the full set before claiming completion. Per-check timeouts are set by `ACCEPT_RUN_TIMEOUT_MIN` (default 60). `intake_filter` waits `ACCEPT_INTAKE_WAIT_S` (default 180) for a run that must not start.

Each run files real issues on the target repo, titled `[acceptance <stamp>] …`, and closes them at cleanup.

### `runtime_config`

Proves [issue #99](https://github.com/prumod/factory/issues/99) on the real stack: the factory boots from a definitions repo, a pushed config change is fetched and validated, the factory restarts and reports the new commit.

```sh
set -a; . deploy/.env; set +a; docs/agents/verification/scripts/acceptance.sh runtime_config
```

- **Needs:** the `doctor` environment, plus a signed-in `gh` with push access to `prumod/factory-test` (branch `main`; the GitHub App is read-only, so the push uses the `gh` token) and the App installed on that repo.
- **What it does:** copies `definitions/factory-test` into the repo's `.acceptance-definitions/` folder (the only path it touches) and pushes. It recreates the `factory` service with `FACTORY_DEFINITIONS_REPO`, `_BRANCH`, `_PATH` and `_POLL_SECONDS` set, then pushes a comment-only change to `factory.yaml`. It passes when the factory log shows `definitions prumod/factory-test@main commit <new sha>` and a `factory factory-test <version>@<sha12>` line, the container's restart count rose and the factory is healthy.
- **Settings:** `ACCEPT_RUNTIME_CONFIG_TIMEOUT_S` (default 300) is the limit for the first boot and for push-to-new-version; the check fails when the factory does not report the commit in time. `ACCEPT_RUNTIME_CONFIG_POLL_S` (default 10) is the factory's poll interval during the check.
- **Cleanup:** on exit, also on failure or Ctrl-C, it recreates the factory with its own settings and removes `.acceptance-definitions/` with a final commit; `main` keeps the three commits. If that fails, the log says to remove the folder by hand. A leftover folder makes the next run refuse to start.
- **Caveat:** the factory follows the branch head, so any other push to `factory-test` `main` during the check (for example the factory merging its own PR) can make it fail. Run it when nothing else is pushing.

## Evidence

Saved outside the repo at `~/.agents/projects/factory/goals/factory-base/evidence/<stamp>/`:

- `summary.txt`: one `PASS|FAIL <check> <reason>` line per check.
- `<check>/`: issue and PR JSON, run records, compose logs, captured Slack payloads, sandbox output.

A check passes only when it observed the real side effect (a PR, a comment, a run-record field, a webhook payload).

## Cleanup

At exit, the script closes the issues it filed and the open PRs the factory opened for them (branches `factory/issue-<n>-*`), and stops its webhook capture server. The issue numbers are in `filed-issues` in the run's evidence directory. It leaves the factory running and never deletes evidence. To stop the factory: `docker compose -f deploy/docker-compose.yml down`.
