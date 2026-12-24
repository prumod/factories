#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=pinned-tool.sh
source scripts/pinned-tool.sh

ACTIONLINT_VERSION=1.7.12
actionlint="$(pinned_tool actionlint "$ACTIONLINT_VERSION" \
  "https://github.com/rhysd/actionlint/releases/download/v$ACTIONLINT_VERSION/actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz" \
  8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8)"

ZIZMOR_VERSION=1.32.0
zizmor="$(pinned_tool zizmor "$ZIZMOR_VERSION" \
  "https://github.com/zizmorcore/zizmor/releases/download/v$ZIZMOR_VERSION/zizmor-x86_64-unknown-linux-gnu.tar.gz" \
  bb110cc765eca9cd7efb2e284a956be5974c60027b0970f16397d86208a9957b)"

"$actionlint"
"$zizmor" .github/workflows
