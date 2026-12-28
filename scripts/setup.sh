#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 22 ]; then
  echo "setup.sh: needs Node >= 22" >&2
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
export NODE_USE_ENV_PROXY=1
exec node "$bin" "$@"
