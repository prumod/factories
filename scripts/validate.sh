#!/usr/bin/env bash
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
  (cd "$root" && bun run --silent --cwd apps/backend build) >&2 || { echo "validate.sh: bun run build failed" >&2; exit 2; }
fi
exec node "$bin" "$dir"
