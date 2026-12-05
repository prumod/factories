#!/usr/bin/env bash
# Runs the backend test suite with record-returns-plugin.cjs, then prints the measure under both rules.
# Usage: run.sh <repo root>     Output data: /home/tiago/measure/out/values.jsonl
# Adds a temporary vitest config to apps/backend and removes it on exit.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export MEASURE_ROOT=$(cd "$1" && pwd)
export VALUES_OUT="$here/out/values.jsonl"
mkdir -p "$here/out" && rm -f "$VALUES_OUT"
cfg="$MEASURE_ROOT/apps/backend/.tmp-measure.vitest.config.ts"
trap 'rm -f "$cfg"' EXIT
cat > "$cfg" <<EOF
import { mergeConfig } from "vitest/config";
import base from "./vitest.config.ts";
// @ts-ignore: measurement-only plugin outside the repo
import recordReturns from "$here/record-returns-plugin.cjs";
export default mergeConfig(base, { plugins: [recordReturns()] });
EOF
cd "$MEASURE_ROOT"
apps/backend/test/with-postgres.sh bun run --cwd apps/backend test --config .tmp-measure.vitest.config.ts > "$here/out/test.log" 2>&1 || echo "tests exited non-zero, see $here/out/test.log"
grep -E "Test Files|Tests " "$here/out/test.log" || true
for rule in kind msg; do node "$here/measure.cjs" "$VALUES_OUT" "$rule" > "$here/out/report-$rule.txt"; echo "== $rule"; head -5 "$here/out/report-$rule.txt"; done
