#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=pinned-tool.sh
source scripts/pinned-tool.sh

GITLEAKS_VERSION=8.30.1
gitleaks="$(pinned_tool gitleaks "$GITLEAKS_VERSION" \
  "https://github.com/gitleaks/gitleaks/releases/download/v$GITLEAKS_VERSION/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz" \
  551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb)"

case "${1:-}" in
  staged) exec "$gitleaks" git --staged --redact --exit-code 1 ;;
  unpushed) exec "$gitleaks" git --log-opts="HEAD --not --remotes" --redact --exit-code 1 ;;
  range)
    [[ -n "${2:-}" ]] || { echo "usage: $0 range REVS" >&2; exit 2; }
    exec "$gitleaks" git --log-opts="$2" --redact --exit-code 1
    ;;
  *)
    echo "usage: $0 staged | unpushed | range REVS" >&2
    exit 2
    ;;
esac
