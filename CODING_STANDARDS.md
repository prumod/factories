# Coding standards

These rules apply to the factory's own code (`orchestrator/`, `adapters/`, `runners/`, `scripts/`).
The target repo's agents follow that repo's own AGENTS.md and standards.

- Python 3.11+, standard library first. New dependencies go in `requirements.txt` with an exact version.
- Configuration lives in `factory.yaml` and `policies/`, never in code. Code reads it through `orchestrator/config.py`.
- Every definition file (`factory.yaml`, `agents/`, `automations/`, `runners/`, `skills/`, `policies/`) and every schema under `schemas/` must pass `scripts/validate.sh`. Core code (`orchestrator/`, `adapters/`, `schemas/`, `scripts/`) holds no organization-specific value and must pass `scripts/check-core.sh`. Add or change a schema together with the file it checks.
- Secrets:
  - Never log, print, store or post a token. Pass stored text through `orchestrator/redact.py` first.
  - The GitHub token stays in the `factory` service. Sandboxes never receive it.
  - Claude runs only on `CLAUDE_CODE_OAUTH_TOKEN`. Never set `ANTHROPIC_API_KEY`; never use `--bare`.
- Every external side effect (comment, PR, push, notification) is idempotent: record it in the `effects` table or find it by its marker before you repeat it.
- State changes go through `Engine.move` so each one lands in `run_states`.
- Tests: `python -m pytest -q tests` for pure logic; `docs/agents/verification/scripts/acceptance.sh` for behaviour. Never weaken either to make a change pass.
- Shell scripts start with `set -euo pipefail` and pass `bash -n`.
