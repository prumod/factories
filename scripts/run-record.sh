#!/usr/bin/env bash
# Usage: scripts/run-record.sh --issue OWNER/REPO#N
# Prints the latest run record for the issue as JSON (apps/backend/schemas/run-record.schema.json).
# Exit 3 when no run exists. Transcript and evidence paths are rewritten from the
# container's data directory to the host directory that backs it.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE=(docker compose -f "$ROOT/deploy/docker-compose.yml")
[ "${1:-}" = "--issue" ] && [ -n "${2:-}" ] || { echo "usage: $0 --issue OWNER/REPO#N" >&2; exit 2; }

data_dir="${FACTORY_DATA_DIR:-./data}"
case "$data_dir" in /*) ;; *) data_dir="$ROOT/deploy/${data_dir#./}" ;; esac

set +e
out="$("${COMPOSE[@]}" exec -T factory node apps/backend/dist/src/cli.js run-record --issue "$2" </dev/null)"
rc=$?
set -e
[ "$rc" -eq 0 ] || exit "$rc"
printf '%s\n' "$out" | jq --arg host "$data_dir" '
  def host: if type == "string" and startswith("/var/lib/factory/") then $host + "/" + ltrimstr("/var/lib/factory/") else . end;
  .transcripts |= map(host) | .evidence |= map(host)'
