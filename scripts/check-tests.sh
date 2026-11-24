#!/usr/bin/env bash
# Fail if any test file focuses tests with .only( or leaves an unapproved .skip(.
# To keep a deliberate .skip(, add `// allow-skip: <reason>` on the same line.
set -euo pipefail

cd "$(dirname "$0")/.."

files=$(find apps/backend/test apps/browser/e2e -type f \( -name '*.ts' -o -name '*.tsx' \) ! -name 'tamper.test.ts' | sort)
[ -n "$files" ] || exit 0

only_hits=$(grep -nE '^[[:space:]]*(test|it|describe)\.only[[:space:]]*\(' $files || true)
skip_hits=$(grep -nE '^[[:space:]]*(test|it|describe)\.skip[[:space:]]*\(' $files | grep -v 'allow-skip:' || true)

fail=0
if [ -n "$only_hits" ]; then
  echo "ERROR: focused test (.only) found:" >&2
  echo "$only_hits" >&2
  fail=1
fi
if [ -n "$skip_hits" ]; then
  echo "ERROR: unapproved skipped test (.skip) found (add '// allow-skip: <reason>' if intentional):" >&2
  echo "$skip_hits" >&2
  fail=1
fi

exit "$fail"
