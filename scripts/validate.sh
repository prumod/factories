#!/usr/bin/env bash
# Schema-check every factory file under DIR (default: repo root).
# Exit 0 = valid; non-zero = invalid, with the reasons on stderr.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dir="${1:-$(cd "$here/.." && pwd)}"
if ! python3 -c 'import yaml, jsonschema' 2>/dev/null; then
  echo "validate.sh: needs python3 with PyYAML and jsonschema (pip install pyyaml jsonschema)" >&2
  exit 2
fi
exec python3 -I "$here/validate.py" "$dir"
