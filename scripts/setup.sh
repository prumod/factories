#!/usr/bin/env bash
# Usage: scripts/setup.sh <doctor | github-app --key PATH | env | prepare>
# Gets this machine ready to run the factory; `doctor` says what to do next (docs/running.md).
# Needs Node >= 22 and the npm dependencies (npm ci). Builds dist/ when it is missing or older
# than the TypeScript sources.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 22 ]; then
  echo "setup.sh: needs Node >= 22" >&2
  exit 2
fi
bin="$root/dist/src/setup.js"
if [ ! -e "$bin" ] || [ -n "$(find "$root/src" "$root/package.json" "$root/package-lock.json" "$root/tsconfig.json" -type f -newer "$bin" -print -quit)" ]; then
  if [ ! -d "$root/node_modules" ]; then
    echo "setup.sh: dependencies are missing; run npm ci in $root" >&2
    exit 2
  fi
  (cd "$root" && npm run --silent build) >&2 || { echo "setup.sh: npm run build failed" >&2; exit 2; }
fi
# Node's fetch ignores HTTP(S)_PROXY unless asked; behind a proxy the GitHub calls need it.
export NODE_USE_ENV_PROXY=1
exec node "$bin" "$@"
