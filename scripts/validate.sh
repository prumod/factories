#!/usr/bin/env bash
# Schema-check every file of the factory definition in DIR
# (default: $FACTORY_DEFINITION_DIR, else config/ in the repo) against the core schemas.
# DIR is the definition when it holds factory.yaml; otherwise its config/ subdirectory is.
# Exit 0 = valid; non-zero = invalid, with the reasons on stderr.
# Needs Node >= 22 and the npm dependencies (npm ci). Builds dist/ when it is missing or older
# than the TypeScript sources.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
dir="${1:-${FACTORY_DEFINITION_DIR:-$root/config}}"
if [ ! -e "$dir/factory.yaml" ] && [ -d "$dir/config" ]; then dir="$dir/config"; fi
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 22 ]; then
  echo "validate.sh: needs Node >= 22" >&2
  exit 2
fi
bin="$root/dist/src/validate.js"
if [ ! -e "$bin" ] || [ -n "$(find "$root/src" "$root/package.json" "$root/package-lock.json" "$root/tsconfig.json" -type f -newer "$bin" -print -quit)" ]; then
  if [ ! -d "$root/node_modules" ]; then
    echo "validate.sh: dependencies are missing; run npm ci in $root" >&2
    exit 2
  fi
  # The build output goes to stderr: stdout stays the validator's own.
  (cd "$root" && npm run --silent build) >&2 || { echo "validate.sh: npm run build failed" >&2; exit 2; }
fi
exec node "$bin" "$dir"
