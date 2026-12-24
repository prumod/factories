#!/usr/bin/env bash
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
