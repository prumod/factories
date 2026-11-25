#!/usr/bin/env bash
# Fail if any handwritten .js/.cjs/.mjs file exists under apps/*/src or packages/*/src.
set -euo pipefail

cd "$(dirname "$0")/.."

dirs=()
for dir in apps/*/src packages/*/src; do
  [ -d "$dir" ] && dirs+=("$dir")
done
[ "${#dirs[@]}" -gt 0 ] || exit 0

hits="$(find "${dirs[@]}" -type f \( -name '*.js' -o -name '*.cjs' -o -name '*.mjs' \) 2>/dev/null | sort || true)"

if [ -n "$hits" ]; then
  echo "ERROR: handwritten JavaScript files found in TypeScript source directories:" >&2
  printf '%s\n' "$hits" >&2
  exit 1
fi
