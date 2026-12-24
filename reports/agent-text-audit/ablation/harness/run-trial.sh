#!/usr/bin/env bash
# Usage: run-trial.sh COND REP  -> builds an isolated repo for condition COND and runs one trial agent in it.
set -euo pipefail
cond="$1"; rep="$2"
hidden=/home/tiago/.cache/abl-hidden-330
src=/mnt/nvme/.t3/worktrees/factory/t3-b79dc2aa-f34376f1b5819fe2
id="t$(head -c4 /dev/urandom | od -An -tx1 | tr -d ' \n')"
dir="/tmp/abl/t/$id/repo"
mkdir -p "$dir"
printf '%s\t%s\t%s\n' "$id" "$cond" "$rep" >> "$hidden/map.tsv"

git -C "$src" archive 1d4b6786 | tar -x -C "$dir"
cd "$dir"
case "$cond" in
  A) ;;
  B|C)
    rm -rf CODING_STANDARDS.md docs/testing.md docs/reference packages/README.md docs/agents/issue-tracker.md .agents .claude
    cp "/tmp/abl/cond/AGENTS.$cond.md" AGENTS.md
    if [ "$cond" = C ]; then rm -rf GLOSSARY.md docs/adr docs/agents docs/layout.md; fi
    ;;
  *) echo "bad condition" >&2; exit 2 ;;
esac
git init -q -b work
git add -A
GIT_AUTHOR_DATE=2026-12-11T18:46:25Z GIT_COMMITTER_DATE=2026-12-11T18:46:25Z \
  git -c user.name=eval -c user.email=eval@example.invalid commit -q -m base
bun install --frozen-lockfile >/dev/null 2>&1

start=$(date +%s)
env -i HOME="$HOME" USER="$USER" LANG=C.UTF-8 TERM=dumb SHELL=/bin/bash \
  PATH="/tmp/abl/shim:/home/tiago/.local/bin:/mnt/nvme/.bun/bin:/usr/local/bin:/usr/bin:/bin" \
  ANTHROPIC_AUTH_TOKEN="$ANTHROPIC_AUTH_TOKEN" ANTHROPIC_BASE_URL="$ANTHROPIC_BASE_URL" \
  VITEST_MAX_WORKERS=6 \
  timeout 3600 claude -p --model claude-sonnet-5-5 --setting-sources project --strict-mcp-config \
    --no-session-persistence --dangerously-skip-permissions \
    --disallowedTools "WebFetch WebSearch" --max-budget-usd 10 \
    --output-format stream-json --verbose \
    < /tmp/abl/prompt.md > "/tmp/abl/t/$id/transcript.jsonl" 2> "/tmp/abl/t/$id/stderr.log" || echo "claude exit $?" >> "/tmp/abl/t/$id/stderr.log"
echo "$(( $(date +%s) - start ))" > "/tmp/abl/t/$id/seconds"
echo "$id done"
if grep -q '"api_error_status":429\|"terminal_reason":"api_error"' "/tmp/abl/t/$id/transcript.jsonl"; then
  echo infra > "/tmp/abl/t/$id/void"; echo "$id VOID-429"; exit 75
fi
