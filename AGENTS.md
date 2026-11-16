# AGENTS.md

- Build spec: https://claude.ai/artifact/LbZyNoSqFewV899GNg9dpa. Work items: https://github.com/prumod/factory/issues.
- Verification: read `docs/agents/verification/README.md` before claiming any change works. `docs/agents/verification/scripts/acceptance.sh` is the acceptance check; do not weaken, skip or edit its checks to make them pass.
- Run and set up the factory: `docs/running.md`. Code rules: `CODING_STANDARDS.md`.

## Layout

The repo holds a generic core and prumod's factory definition. The core holds nothing that belongs to one organization; `scripts/check-core.sh` fails CI if it does. The core loads the definition from `FACTORY_DEFINITION_DIR` (default: the repo root).

Definition, in the Warp Factories `v1alpha1` layout ([warp-factory-examples](https://github.com/warpdotdev/warp-factory-examples), MIT, notice in `LICENSES/`):

| Path | Holds |
|---|---|
| `factory.yaml` | `schemaVersion`, `name`, `description`, `alias`, `repositories` (the first is the target), `agentDefaults`; plus our own settings for fix attempts, concurrency and retries, protected paths, test command, timeouts, git author, sandbox user, notifications. |
| `agents/<name>/agent.md` | One agent per step, chosen by `agentType`: FOREMAN = TRIAGE, SPEC = PLAN (optional; the FOREMAN plans without one), IMPLEMENT = IMPLEMENT, REVIEW = VERIFY. The body is the prompt. Agent-local skills in `agents/<name>/skills/`. |
| `automations/<name>/automation.md` | `github`/`issue_assigned` trigger (filters `repos`, `assignees`, `labels`, combined with AND: a run starts when an issue that has the label is assigned to a listed login) and the instruction the foreman receives. |
| `runners/<name>.yaml` | Sandbox image, shape, setup commands and extra `egress` hosts (toolchain registries); each maps to an OpenSandbox sandbox spec. |
| `skills/<name>/SKILL.md` | Repo-wide skills for every agent. |
| `policies/` | Core sandbox egress allowlist (hosts every factory needs), redaction patterns, agent permissions. |
| `messages/<name>.md` | The comments the factory posts (deliverable, needs-info, plan-approval, PR opened, escalated, rejected) and the task text the foreman receives. `{{placeholders}}`; the names and their values are in `src/messages.ts`. |

Core:

| Path | Holds |
|---|---|
| `src/` | The TypeScript core (Node 22): state machine, step handlers, OpenSandbox and Claude Code runners, verifier checks (`tamper.ts`), git push broker, SuperPlane client and step-app template, run records, step API, CLI (`cli.ts`), definition validator (`validate.ts`). `src/adapters/`: intake (GitHub Issues) and notifier (Slack). `npm run build` compiles it to `dist/`. |
| `schemas/` | JSON Schemas for every definition file, the ticket, each step result and the run record. |
| `scripts/` | `validate.sh`, `check-core.sh`, `run-record.sh`, `sandbox-exec.sh`. |
| `deploy/` | `docker-compose.yml` and its init script and configs. `deploy/.env` holds secrets and is gitignored. |
| `test/` | Unit tests (vitest). |

## Commands

- Build: `npm run build` (typecheck only: `npm run typecheck`)
- Validate the definition: `scripts/validate.sh [DIR]` (runs `node dist/src/validate.js`; builds `dist/` when it is missing or stale)
- Check the core for organization values: `scripts/check-core.sh`
- Unit tests: `npm test` (with a throwaway Postgres for the database tests: `test/with-postgres.sh npm test`)
- Start: `docker compose -f deploy/docker-compose.yml up -d --build --wait`
- Logs: `docker compose -f deploy/docker-compose.yml logs -f factory`
- One acceptance check: `set -a; . deploy/.env; set +a; docs/agents/verification/scripts/acceptance.sh <check>`
