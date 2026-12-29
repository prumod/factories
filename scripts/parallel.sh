#!/usr/bin/env bash
# Run each argument as a shell command, all at once. Each command's output prints as one block when it ends,
# with its duration; the exit status is non-zero when any command failed.
#   scripts/parallel.sh "bun run typecheck:built" "bun run test"
set -u
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
i=0
pids=()
for cmd in "$@"; do
  i=$((i + 1))
  ( start=$SECONDS; bash -c "$cmd" >"$dir/$i.out" 2>&1; echo "$?" >"$dir/$i.rc"; echo "$((SECONDS - start))" >"$dir/$i.sec" ) &
  pids+=("$!")
done
status=0
for n in $(seq 1 "$i"); do
  # Wait for each command in turn; blocks are printed in argument order.
  wait "${pids[$((n - 1))]}" || true
  rc=$(cat "$dir/$n.rc")
  [ "$rc" = 0 ] || status=1
  cmd=${!n}
  echo "===== $cmd: $([ "$rc" = 0 ] && echo ok || echo "FAILED ($rc)") in $(cat "$dir/$n.sec")s ====="
  cat "$dir/$n.out"
done
exit "$status"
