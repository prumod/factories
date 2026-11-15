#!/usr/bin/env bash
# Schema-check every file of the factory definition in DIR
# (default: $FACTORY_DEFINITION_DIR, else the repo root) against the core schemas.
# Exit 0 = valid; non-zero = invalid, with the reasons on stderr.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dir="${1:-${FACTORY_DEFINITION_DIR:-$(cd "$here/.." && pwd)}}"
if ! python3 -c 'import yaml, jsonschema' 2>/dev/null; then
  echo "validate.sh: needs python3 with PyYAML and jsonschema (pip install pyyaml jsonschema)" >&2
  exit 2
fi
exec python3 -I "$here/validate.py" "$dir"
