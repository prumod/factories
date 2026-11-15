#!/usr/bin/env bash
# Fail when the core holds a value that belongs to one organization's definition.
# Core: orchestrator/ (engine, runners, verifier, run record), adapters/, schemas/, scripts/.
# Definition (allowed to hold these values): factory.yaml, agents/, automations/,
# runners/*.yaml, skills/, policies/, AGENTS.md, CODING_STANDARDS.md.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

# Organization values: the org and target repo names, Claude model IDs, Docker image names.
pattern='prumod|factory-test|claude-(opus|sonnet|haiku)-[0-9]|factory-agent:|node:[0-9]|python:[0-9]|bookworm|ubuntu:'

# Allowed exceptions, each with its reason:
#   scripts/check-core.sh   - holds the pattern itself.
exceptions=(':!scripts/check-core.sh')

if hits="$(git grep -n -I -E "$pattern" -- orchestrator adapters schemas scripts "${exceptions[@]}")"; then
  echo "check-core: organization-specific values in core code (move them to the definition):" >&2
  printf '%s\n' "$hits" >&2
  exit 1
fi
echo "check-core: no organization-specific values in core code"
