# Running the factory

The factory turns a labelled GitHub issue on the target repo into a verified pull request.
It runs on one host under Docker Compose. One deployment serves one organization.

## Core and definition

The core (`orchestrator/`, `adapters/`, `schemas/`, `scripts/`) is the same for every organization.
The factory definition holds everything that belongs to one organization, in the Warp Factories
`v1alpha1` layout: `factory.yaml`, `agents/`, `automations/`, `runners/`, `skills/` and `policies/`
(see `AGENTS.md`). This repo's definition is prumod's, for prumod/factory-test.

`FACTORY_DEFINITION_DIR` names the definition directory. The default is the repo root.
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
| `opensandbox` | OpenSandbox server. Starts one fresh sandbox per agent step, from the image of the agent's runner (`runners/linux-agent.yaml`: `factory-agent:local`), as `sandbox_user` (uid 1000), with deny-by-default egress (`policies/egress.yaml`). |
| `factory` | The orchestrator: polls issues, owns the state machine, dispatches each step through SuperPlane, runs Claude Code in sandboxes, pushes branches, opens the PR, writes run records. |

## Flow

```
RECEIVED → TRIAGE → PLAN → [AWAIT_PLAN_APPROVAL] → IMPLEMENT → VERIFY → OPEN_PR
              ↓                                        ↑  fail     ↓
          NEEDS_INFO                                    └──────────┘ (max_fix_attempts)
                                                                   → ESCALATED
```

- TRIAGE runs the FOREMAN agent. It posts the restated deliverable on the issue before any coding, or asks a question (NEEDS_INFO) when the issue is unclear. The run waits for the issue author's reply.
- PLAN runs the SPEC agent, IMPLEMENT the IMPLEMENT agent, VERIFY the REVIEW agent (`agents/`).
- Plans with a risk listed in `plan_approval.required_for_risk` (empty by default) wait for a `/factory approve` comment.
- The IMPLEMENT and REVIEW agents run on different models (`agentDefaults.model`, or `model` in an agent's front matter); `scripts/validate.sh` enforces it. The reviewer gets the diff, the factory's own test run (`test_command`) and deterministic tamper findings; a red test run or any tamper finding fails the verdict.
- A failing verdict or red CI goes back to IMPLEMENT up to `max_fix_attempts` times, then the run is ESCALATED: a comment on the issue and a Slack notice.
- The PR body holds the `run_id`, the plan, the verifier verdict and links to the evidence branch. The work branch is `factory/issue-<n>-<slug>`, the evidence branch the same name plus `-evidence`. The PR body says `Closes #<n>`, and the factory comments the PR link on the issue.
- Closing the issue rejects its run.

## Set up

Prerequisites: Docker Engine with Compose v2, `gh`, `jq`.

1. Create `deploy/.env` (it is gitignored; never commit it):

   ```sh
   CLAUDE_CODE_OAUTH_TOKEN=...      # from `claude setup-token` (subscription). Never an API key.
   FACTORY_GITHUB_TOKEN=...         # token with contents, issues, pull requests and checks access to the target repo
   FACTORY_TARGET_REPO=prumod/factory-test   # optional; overrides the first factory.yaml repository
   FACTORY_SLACK_WEBHOOK_URL=...    # optional; Slack incoming webhook
   ```

   Optional: `FACTORY_DEFINITION_DIR` (absolute path of the factory definition; default the repo root),
   `FACTORY_TRIGGER_LABEL` (overrides the automation's label, `factory` here), `SUPERPLANE_PORT` (default 8000),
   `FACTORY_DATA_DIR` (host directory for run data, default `deploy/data`),
   `FACTORY_SUBNET` (compose network, default `10.213.47.0/24`; change it if it overlaps a network on the host),
   `FACTORY_STEP_DRIVER=direct` (run steps without SuperPlane; for debugging only).

2. Create the trigger label on the target repo once:
   `gh label create factory -R prumod/factory-test --description "Factory picks this up"`.

3. Start everything and wait until all services are healthy:

   ```sh
   docker compose -f deploy/docker-compose.yml up -d --build --wait
   ```

   The first start builds `factory-agent:local` (Node 22, Claude Code, Playwright with Chromium).
   OpenSandbox pulls its `execd` and `egress` images on the first sandbox; pull them once beforehand so the first step does not time out:
   `docker pull opensandbox/execd:release-1.2.0 && docker pull opensandbox/egress:release-1.2.0`.

## Use

- Start a run: open an issue on the target repo and add the `factory` label.
- Answer a question: reply on the issue as its author.
- Approve a high-risk plan: comment `/factory approve`.
- Inspect a run: `scripts/run-record.sh --issue prumod/factory-test#12` prints its record as JSON (`schemas/run-record.schema.json`). Transcripts and evidence are under `deploy/data/runs/<run_id>/`. Stored transcripts are redacted (`policies/redaction.yaml`).
- Try the sandbox: `scripts/sandbox-exec.sh -- id -u`.
- SuperPlane UI: http://localhost:8000. User `factory-owner@example.com`; password:
  `docker compose -f deploy/docker-compose.yml exec factory cat /run/factory-secrets/superplane-owner-password`.
- Logs: `docker compose -f deploy/docker-compose.yml logs -f factory`.

## Stop, restart, reset

- Stop: `docker compose -f deploy/docker-compose.yml down`. Runs resume on the next start: an interrupted step is retried without counting as a fix attempt, and its sandbox is removed. Comments, pushes and the PR are not duplicated.
- Reset all state: `docker compose -f deploy/docker-compose.yml down -v` and remove `deploy/data/`.

## Security

- The GitHub token stays in the `factory` service. Sandboxes return their work as a git bundle; the factory checks it, refuses changes to `protected_paths`, and pushes only to `factory/` branches.
- Claude receives `CLAUDE_CODE_OAUTH_TOKEN` only in the environment of the one command that runs it. `ANTHROPIC_API_KEY` is unset; the factory refuses to start if it is set.
- Sandboxes run as uid 1000 and reach only the hosts in `policies/egress.yaml`. Each sandbox is destroyed after its step.

## Verify

`docs/agents/verification/README.md` describes the acceptance check. Run one check with
`set -a; . deploy/.env; set +a; docs/agents/verification/scripts/acceptance.sh <check>`.
