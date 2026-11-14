# AGENTS.md

- Build spec: https://claude.ai/artifact/LbZyNoSqFewV899GNg9dpa. Work items: https://github.com/prumod/factory/issues.
- Verification: read `docs/agents/verification/README.md` before claiming any change works. `docs/agents/verification/scripts/acceptance.sh` is the acceptance check; do not weaken, skip or edit its checks to make them pass.
- Run and set up the factory: `docs/running.md`. Code rules: `CODING_STANDARDS.md`.

## Layout

| Path | Holds |
|---|---|
| `factory.yaml` | Target repo, protected paths, agent models and skills, limits, timeouts, sandbox, notifications. |
| `schemas/` | JSON Schemas for every factory file, the ticket, each step result and the run record. |
| `skills/<name>/SKILL.md` | Agent skills: triage, plan, implement, verify. |
| `workflows/` | SuperPlane canvases (one per step) and `lines.yaml`, which maps states to lines. |
| `policies/` | Sandbox egress allowlist, redaction patterns, agent permissions. |
| `orchestrator/` | State machine, step handlers, git push broker, SuperPlane client, run records, CLI. |
| `adapters/` | Intake (GitHub Issues) and notifier (Slack). |
| `runners/` | OpenSandbox client and headless Claude Code command. |
| `deploy/` | `docker-compose.yml` and its init script and configs. `deploy/.env` holds secrets and is gitignored. |
| `scripts/` | `validate.sh`, `run-record.sh`, `sandbox-exec.sh`. |
| `tests/` | Unit tests for pure logic. |

## Commands

- Validate factory files: `scripts/validate.sh`
- Unit tests: `python3 -m pytest -q tests`
- Start: `docker compose -f deploy/docker-compose.yml up -d --build --wait`
- Logs: `docker compose -f deploy/docker-compose.yml logs -f factory`
- One acceptance check: `set -a; . deploy/.env; set +a; docs/agents/verification/scripts/acceptance.sh <check>`
