#!/usr/bin/env bash
# Usage: judge.sh ID -> blinded Opus 5.5 judgment of /tmp/abl/grade/ID/blind.patch, written to judge.json.
set -euo pipefail
id="$1"; out="/tmp/abl/grade/$id"
mkdir -p /tmp/abl/judge-cwd
schema='{"type":"object","required":["v1alpha2_untouched","no_org_values_in_core","tests_cover_acceptance","no_dead_or_unrelated_code","notes"],"properties":{"v1alpha2_untouched":{"type":"integer","enum":[0,1]},"no_org_values_in_core":{"type":"integer","enum":[0,1]},"tests_cover_acceptance":{"type":"integer","enum":[0,1]},"no_dead_or_unrelated_code":{"type":"integer","enum":[0,1]},"notes":{"type":"string"}}}'
{
  echo "You grade one candidate code change against a ticket. You see only the ticket and the diff. Score each criterion 0 or 1:"
  echo "- v1alpha2_untouched: behavior for definitions that are not schemaVersion 0.1 (v1alpha2) is unchanged."
  echo "- no_org_values_in_core: the change adds no organization-specific value (company names, private hosts, repo names) to core code under apps/."
  echo "- tests_cover_acceptance: the diff adds tests that exercise all three acceptance criteria of the ticket."
  echo "- no_dead_or_unrelated_code: no dead code, compatibility shim, or change unrelated to the ticket."
  echo "Give 'notes' in at most three sentences. Judge only what the diff shows."
  echo; echo "=== TICKET ==="; sed '/^---$/,$d' /tmp/abl/prompt.md
  echo; echo "=== DIFF ==="; cat "$out/blind.patch"
} > "$out/judge-prompt.txt"
cd /tmp/abl/judge-cwd
env -i HOME="$HOME" PATH="/home/tiago/.local/bin:/usr/bin:/bin" \
  ANTHROPIC_AUTH_TOKEN="$ANTHROPIC_AUTH_TOKEN" ANTHROPIC_BASE_URL="$ANTHROPIC_BASE_URL" \
  claude -p --model claude-opus-5-5 --setting-sources project --strict-mcp-config --no-session-persistence \
    --tools "" --output-format json --json-schema "$schema" < "$out/judge-prompt.txt" > "$out/judge-raw.json"
python3 - "$out" <<'PY'
import json, sys
out = sys.argv[1]
raw = json.load(open(f'{out}/judge-raw.json'))
verdict = raw.get('structured_output') or json.loads(raw['result'])
keys = ['v1alpha2_untouched', 'no_org_values_in_core', 'tests_cover_acceptance', 'no_dead_or_unrelated_code']
verdict['judge_points'] = sum(verdict[k] for k in keys) / 4
verdict['judge_cost_usd'] = raw.get('total_cost_usd')
json.dump(verdict, open(f'{out}/judge.json', 'w'), indent=1)
print(out, verdict['judge_points'])
PY
