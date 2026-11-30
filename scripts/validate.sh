#!/usr/bin/env bash
# Schema-check every file of the factory definitions in DIR
# (default: $FACTORY_DEFINITIONS_DIR) against the core schemas.
# DIR is one definition when it holds factory.yaml; a DIR with a definitions/ subdirectory means that
# subdirectory; otherwise every subdirectory of DIR that holds factory.yaml is a definition.
# Exit 0 = valid; non-zero = invalid, with the reasons on stderr.
# Needs Node >= 22 and the dependencies (bun install). Builds apps/backend/dist/ when it is missing or older
# than the TypeScript sources.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
dir="${1:-${FACTORY_DEFINITIONS_DIR:-}}"
if [ -z "$dir" ]; then
  echo "usage: validate.sh DIR (or set FACTORY_DEFINITIONS_DIR)" >&2
  exit 2
fi
if [ ! -e "$dir/factory.yaml" ] && [ -d "$dir/definitions" ]; then dir="$dir/definitions"; fi
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 22 ]; then
  echo "validate.sh: needs Node >= 22" >&2
  exit 2
fi
core="$root/apps/backend"
bin="$core/dist/src/validate.js"
if [ ! -e "$bin" ] || [ -n "$(find "$core/src" "$core/package.json" "$core/tsconfig.json" "$root/bun.lock" -type f -newer "$bin" -print -quit)" ]; then
  if [ ! -d "$root/node_modules" ]; then
    echo "validate.sh: dependencies are missing; run bun install in $root" >&2
    exit 2
  fi
  # The build output goes to stderr: stdout stays the validator's own.
  (cd "$root" && bun run --silent --cwd apps/backend build) >&2 || { echo "validate.sh: bun run build failed" >&2; exit 2; }
fi
exec node "$bin" "$dir"
