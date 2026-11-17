#!/usr/bin/env bash
# Usage: scripts/sandbox-exec.sh -- CMD [ARGS...]
# Runs CMD in a fresh OpenSandbox sandbox with the agent image, user and egress
# policy, prints its output, exits with its exit code, and destroys the sandbox.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ "${1:-}" = "--" ] && shift
[ "$#" -gt 0 ] || { echo "usage: $0 -- CMD [ARGS...]" >&2; exit 2; }
exec docker compose -f "$ROOT/deploy/docker-compose.yml" exec -T factory \
  node apps/backend/dist/src/cli.js sandbox-exec -- "$@"
