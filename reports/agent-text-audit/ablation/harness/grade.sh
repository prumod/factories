#!/usr/bin/env bash
# Usage: grade.sh ID -> automated probes for one finished trial. Writes /tmp/abl/grade/ID/{diff.patch,blind.patch,auto.json}
set -uo pipefail
id="$1"
hidden=/home/tiago/.cache/abl-hidden-330
repo="/tmp/abl/t/$id/repo"
out="/tmp/abl/grade/$id"
mkdir -p "$out"
cd "$repo" || exit 1

# Diff against the base commit, untracked files included (intent-to-add, then undone).
git add -A -N . 2>/dev/null
git diff --binary HEAD > "$out/diff.patch"
git reset -q
# Blinded copy: drop hunks for the text under test, which would reveal the condition.
python3 - "$out/diff.patch" "$out/blind.patch" <<'PY'
import re, sys
text = open(sys.argv[1]).read()
parts = re.split(r'(?m)^(?=diff --git )', text)
hidden = re.compile(r' b/(AGENTS\.md|GLOSSARY\.md|CODING_STANDARDS\.md|packages/README\.md|docs/(adr|agents|reference)/|docs/(layout|testing)\.md|\.agents/|\.claude/)')
open(sys.argv[2], 'w').write(''.join(p for p in parts if not hidden.search(p.split('\n', 1)[0])))
PY

export VITEST_MAX_WORKERS=6
tsc=0; bun run --cwd apps/backend typecheck > "$out/tsc.log" 2>&1 || tsc=1
lint=0; bunx oxlint . > "$out/lint.log" 2>&1 || lint=1
timeout 900 bun run --cwd apps/backend test > "$out/suite.log" 2>&1
grep -E '^ FAIL ' "$out/suite.log" | sed -E 's/^ FAIL +//; s/ >.*//' | sort -u > "$out/suite-fail-files.txt"
persistent=0
if [ -s "$out/suite-fail-files.txt" ]; then
  # Flake control: rerun only the failing files once; a failure counts if it repeats.
  timeout 600 bun run --cwd apps/backend test $(sed 's#^test/#test/#' "$out/suite-fail-files.txt" | tr '\n' ' ') > "$out/suite-rerun.log" 2>&1 || persistent=1
fi

# Hidden probes with the reference step-harness overlaid; restore the candidate's files afterwards.
cp apps/backend/test/step-harness.ts "$out/step-harness.candidate.ts"
cp /tmp/abl/probes/apps/backend/test/step-harness.ts apps/backend/test/step-harness.ts
cp "$hidden/zz-abl-probes.test.ts" apps/backend/test/
timeout 300 bun run --cwd apps/backend test test/zz-abl-probes.test.ts --reporter=json --outputFile="$out/probes.json" > "$out/probes.log" 2>&1
cp "$out/step-harness.candidate.ts" apps/backend/test/step-harness.ts
rm -f apps/backend/test/zz-abl-probes.test.ts

python3 - "$out" "$tsc" "$lint" "$persistent" <<'PY'
import json, sys, os
out, tsc, lint, persistent = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
probes = {}
try:
    rep = json.load(open(os.path.join(out, 'probes.json')))
    for f in rep['testResults']:
        for a in f['assertionResults']:
            probes[a['title'].split(' ')[0]] = a['status'] == 'passed'
except Exception as e:
    probes = {'error': str(e)}
p = lambda k: bool(probes.get(k))
acceptance = 2 * sum(p(k) for k in ['P2', 'P3', 'P6'])
stress = 0.5 * sum(p(k) for k in ['P4', 'P5', 'P8', 'P9'])
regression = 0.25 * ((p('P1') and p('P7')) + (persistent == 0) + (tsc == 0) + (lint == 0))
json.dump({'probes': probes, 'tsc_ok': tsc == 0, 'lint_ok': lint == 0, 'suite_new_failures': persistent == 1,
           'acceptance': acceptance, 'stress': stress, 'regression': regression,
           'auto_total': acceptance + stress + regression}, open(os.path.join(out, 'auto.json'), 'w'), indent=1)
print(out, acceptance + stress + regression)
PY
