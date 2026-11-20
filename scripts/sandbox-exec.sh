#!/usr/bin/env bash
# Usage: scripts/sandbox-exec.sh [--factory NAME] -- CMD [ARGS...]
# Runs CMD in a fresh OpenSandbox sandbox with the agent image, user and egress
# policy of factory NAME (default: the first definition), prints its output,
# exits with its exit code, and destroys the sandbox.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
factory=()
if [ "${1:-}" = "--factory" ]; then
  [ "$#" -ge 2 ] || { echo "usage: $0 [--factory NAME] -- CMD [ARGS...]" >&2; exit 2; }
  factory=(--factory "$2")
  shift 2
fi
[ "${1:-}" = "--" ] && shift
[ "$#" -gt 0 ] || { echo "usage: $0 [--factory NAME] -- CMD [ARGS...]" >&2; exit 2; }
exec docker compose -f "$ROOT/deploy/docker-compose.yml" exec -T factory \
  node apps/backend/dist/src/cli.js sandbox-exec "${factory[@]}" -- "$@"
