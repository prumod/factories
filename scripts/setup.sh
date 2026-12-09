#!/usr/bin/env bash
# Usage: scripts/setup.sh <doctor | github-app create | github-app --key PATH | env | prepare>
# Gets this machine ready to run the factory; `doctor` says what to do next (docs/running.md).
# Needs Bun and the dependencies (bun install). Builds apps/backend/dist/ when it is missing or older
# than the TypeScript sources.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if ! command -v bun >/dev/null 2>&1; then
  echo "setup.sh: needs Bun" >&2
  exit 2
fi
core="$root/apps/backend"
bin="$core/dist/src/setup.js"
if [ ! -e "$bin" ] || [ -n "$(find "$core/src" "$core/package.json" "$core/tsconfig.json" "$root/bun.lock" -type f -newer "$bin" -print -quit)" ]; then
  if [ ! -d "$root/node_modules" ]; then
    echo "setup.sh: dependencies are missing; run bun install in $root" >&2
    exit 2
  fi
  (cd "$root" && bun run --silent --cwd apps/backend build) >&2 || { echo "setup.sh: bun run build failed" >&2; exit 2; }
fi
# Bun's fetch honors HTTP(S)_PROXY (checked against a proxy), so behind a proxy the GitHub calls need no flag.
exec bun "$bin" "$@"
